// #884 (design 57 §12 PR8c, #881 review, #878 (b)): the Publisher DO binds a
// version to the verdict that gated it and to the tip the operator checked.
//  - the job's gate form: publish / rebuild = `publish`, ingest and a
//    `retry_rollback` job = `ingest`; a passed verdict is required for every
//    gated job kind (handback moves a fixed file and has none);
//  - verdict ↔ output: `ledger_created` carries X's tree, which must be the
//    verdict's `tree`; `prepare_commit` compares the manifest's `files`
//    (digest computed by the DO) with the verdict's `files_sha256`;
//  - #878 (b): after `clear_rollback_hold`, the channel's next build must be
//    from exactly the checked `reverted_tip`; another tip is refused and
//    alerted, and the operator re-binds after checking the new tip.
import { describe, expect, it } from "vitest";
import { checkVersionManifest } from "../../src/publisher/manifest-check.js";
import { type QueueItem, requiredGateMode } from "../../src/publisher/rules.js";
import {
  containerBuild,
  fakeTreeId,
  filesDigestOf,
  passedGate,
  servedOf,
  themePath,
  World,
} from "./harness.js";

type Json = Record<string, unknown>;

/** Claims the next job by hand: lease, epoch, kind. */
async function claimJob(w: World) {
  const c = await w.call("claim");
  expect(c.status).toBe(200);
  const item = c.body.item as Json;
  return {
    lease: c.body.lease_id as string,
    epoch: c.body.epoch as number,
    kind: item.kind as string,
  };
}

/** A publish of `slug` built on the develop tip, as the harness Container builds it. */
function buildPublish(w: World, slug: string, body: string) {
  const T = w.git.tip("develop");
  const built = containerBuild({
    tip: w.git.tree(T),
    candidate: { slug, files: new Map([[themePath(slug), body]]) },
    held: new Map(),
    eventTime: w.clock.iso(),
  });
  return { T, files: built.files, binding: w.gateBinding(T, built.files) };
}

describe("#884: the verdict's form must be the job's", () => {
  it("requiredGateMode: publish/rebuild → publish, ingest/retried rollback → ingest, first rollback/handback → either", () => {
    const item = (kind: string, payload: Json = {}) => ({ kind, payload }) as unknown as QueueItem;
    expect(requiredGateMode(item("publish"))).toBe("publish");
    expect(requiredGateMode(item("rebuild"))).toBe("publish");
    expect(requiredGateMode(item("ingest"))).toBe("ingest");
    expect(requiredGateMode(item("rollback", { retry: true }))).toBe("ingest");
    expect(requiredGateMode(item("rollback"))).toBeNull();
    expect(requiredGateMode(item("handback"))).toBeNull();
  });

  it("a publish job refuses a missing, failed, unbound or ingest-form verdict; an ingest job a publish-form one", async () => {
    const w = new World();
    await w.enqueuePublish("p", "gamma", "gamma-1");
    const { lease } = await claimJob(w);
    const { T, binding } = buildPublish(w, "gamma", "gamma-1");
    const reg = (gate: unknown) =>
      w.call("register_version", {
        lease_id: lease,
        version_id: w.newVersionId(),
        base_tip: T,
        will_commit: true,
        themes: ["gamma"],
        ...(gate === undefined ? {} : { gate }),
      });
    const answer = async (gate: unknown) => {
      const r = await reg(gate);
      return [r.status, r.body.error];
    };
    expect(await answer(undefined)).toEqual([400, "gate_required"]);
    expect(await answer(passedGate(T, "publish", { ...binding, verdict: "fail" }))).toEqual([
      422,
      "gate_not_passed",
    ]);
    expect(await answer(passedGate(T, "publish", { ...binding, files_sha256: null }))).toEqual([
      422,
      "gate_not_passed",
    ]);
    expect(await answer(passedGate(T, "ingest", binding))).toEqual([
      422,
      "gate_mode_must_be_publish",
    ]);
    expect((await reg(passedGate(T, "publish", binding))).status).toBe(200);
    expect(Object.keys(w.state().versions)).toHaveLength(1);
    await w.call("done", { lease_id: lease, outcome: "retry" });
    // an ingest job
    const w2 = new World();
    await w2.enqueueIngest();
    const j = await claimJob(w2);
    const T2 = w2.git.tip("develop");
    const r2 = await w2.call("register_version", {
      lease_id: j.lease,
      version_id: w2.newVersionId(),
      base_tip: T2,
      will_commit: false,
      gate: passedGate(T2, "publish"),
    });
    expect([r2.status, r2.body.error]).toEqual([422, "gate_mode_must_be_ingest"]);
  });
});

describe("#884: verdict ↔ output binding (tree at ledger_created, files at prepare_commit)", () => {
  it("ledger_created needs X's tree and it must be the verdict's tree", async () => {
    const w = new World();
    await w.enqueuePublish("p", "gamma", "gamma-1");
    const { lease, epoch } = await claimJob(w);
    const { T, files, binding } = buildPublish(w, "gamma", "gamma-1");
    const vid = w.newVersionId();
    expect(
      (
        await w.call("register_version", {
          lease_id: lease,
          version_id: vid,
          base_tip: T,
          will_commit: true,
          themes: ["gamma"],
          gate: passedGate(T, "publish", binding),
        })
      ).status,
    ).toBe(200);
    // X's real tree differs from what the gates ran on (a byte the gates never saw)
    const tree = new Map(w.git.tree(T));
    for (const [p, v] of files) tree.set(p, v);
    const sneaky = new Map(tree);
    sneaky.set(themePath("gamma"), "gamma-UNGATED");
    const x = w.git.commit([T], sneaky, "publisher[bot]");
    const led = (extra: Json) =>
      w.call("ledger_created", {
        lease_id: lease,
        version_id: vid,
        commit_sha: x,
        parent_shas: [T],
        ...extra,
      });
    expect([(await led({})).status, (await led({})).body.error]).toEqual([400, "bad_commit_tree"]);
    const bad = await led({ commit_tree: fakeTreeId(sneaky) });
    expect([bad.status, bad.body.error]).toEqual([409, "gate_tree_mismatch"]);
    expect(w.state().ledger[x]).toBeUndefined();
    const good = w.git.commit([T], tree, "publisher[bot]");
    const ok = await w.call("ledger_created", {
      lease_id: lease,
      version_id: vid,
      commit_sha: good,
      parent_shas: [T],
      commit_tree: fakeTreeId(tree),
    });
    expect(ok.status).toBe(200);
    // prepare_commit: a manifest that serves other bytes than the verdict's
    const wrong = new Map(files);
    wrong.set(themePath("gamma"), "gamma-UNGATED");
    const key = w.writeManifest(vid, good, epoch, wrong);
    const prep = await w.call("prepare_commit", {
      lease_id: lease,
      version_id: vid,
      manifest_key: key,
    });
    expect([prep.status, prep.body.error]).toEqual([409, "gate_files_mismatch"]);
    expect(w.state().versions[vid]!.manifest_key).toBeNull();
  });

  it("prepare_commit accepts the manifest whose files are the verdict's (the DO computes the digest)", async () => {
    const w = new World();
    await w.enqueuePublish("p", "gamma", "gamma-1");
    expect(await w.runJob()).toBe("publish:flipped");
    const v = w.state().versions[w.pointer().version_id!]!;
    const check = await checkVersionManifest(v, w.r2.reader());
    expect(check.ok).toBe(true);
    expect(check.files_sha256).toBe(filesDigestOf(w.versionFiles.get(v.version_id)!));
    expect(check.files_sha256).toBe(v.gate?.files_sha256);
    await w.assertInvariants();
  });

  it("a §5.4 re-apply onto T' (verdict for T, no gate rerun): the tree is not compared, the files still are", async () => {
    const w = new World();
    await w.enqueuePublish("p", "gamma", "gamma-1");
    const { lease, epoch } = await claimJob(w);
    const { T, files, binding } = buildPublish(w, "gamma", "gamma-1");
    const T2 = w.git.writeDevelop({ "apps/pipeline/src/x.ts": "code-2" }, "human");
    const vid = w.newVersionId();
    expect(
      (
        await w.call("register_version", {
          lease_id: lease,
          version_id: vid,
          base_tip: T2,
          will_commit: true,
          themes: ["gamma"],
          gate: passedGate(T, "publish", binding),
        })
      ).status,
    ).toBe(200);
    const tree = new Map(w.git.tree(T2));
    for (const [p, v] of files) tree.set(p, v);
    const x = w.git.commit([T2], tree, "publisher[bot]");
    expect(fakeTreeId(tree)).not.toBe(binding.tree);
    const led = await w.call("ledger_created", {
      lease_id: lease,
      version_id: vid,
      commit_sha: x,
      parent_shas: [T2],
      commit_tree: fakeTreeId(tree),
    });
    expect(led.status).toBe(200);
    const key = w.writeManifest(vid, x, epoch, files);
    expect(
      (await w.call("prepare_commit", { lease_id: lease, version_id: vid, manifest_key: key }))
        .status,
    ).toBe(200);
  });
});

async function stuckRollback(w: World) {
  await w.enqueueIngest();
  expect(await w.runJob()).toBe("ingest:flipped-no-commit");
  const vp = w.pointer().version_id!;
  const vpCommit = w.state().versions[vp]!.data_commit;
  await w.enqueuePublish("add", "gamma", "gamma-bad");
  expect(await w.runJob()).toBe("publish:flipped");
  const bad = w.pointer().version_id!;
  const rb = await w.call("rollback", { channel: w.channel, to_version_id: vp });
  const rollbackId = rb.body.rollback_id as string;
  expect((await w.call("mark_rollback_stuck", { rollback_id: rollbackId, force: true })).status).toBe(
    200,
  );
  return { vp, vpCommit, bad, rollbackId };
}

/** Ends the leased job (if any) with `retry`, as the Workflow does after a refusal. */
async function retryLeased(w: World) {
  const leased = Object.values(w.state().queue).find((q) => q.state === "leased");
  if (leased) await w.call("done", { lease_id: leased.lease_id, outcome: "retry" });
}

describe("#878 (b): clear_rollback_hold's reverted_tip binds the next build", () => {
  it("a stale reverted_tip (Vp's own data commit) is refused at the next ingest; the operator re-binds to the checked current tip", async () => {
    const w = new World();
    const { vpCommit, rollbackId } = await stuckRollback(w);
    // the #878 (b) example: Vp's data commit is not a bad commit, so the clear passes...
    const clear = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      reverted_tip: vpCommit,
    });
    expect(clear.status).toBe(200);
    expect(w.state().rollbacks[rollbackId]!.tip_binding).toMatchObject({
      reverted_tip: vpCommit,
      bound_at: null,
    });
    // ...but the next ingest builds from the develop tip, which still adds gamma-bad
    expect(w.git.tree(w.git.tip("develop")).get(themePath("gamma"))).toBe("gamma-bad");
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:register-tip_not_reverted_tip");
    let s = w.state();
    expect(s.alerts.filter((a) => a.kind === "reverted_tip_unbound")).toHaveLength(1);
    expect(w.servedNow()?.has(themePath("gamma"))).toBe(false);
    await retryLeased(w);
    // the same tip again: refused, but alerted only once per tip
    expect(await w.runJob()).toBe("ingest:register-tip_not_reverted_tip");
    expect(w.state().alerts.filter((a) => a.kind === "reverted_tip_unbound")).toHaveLength(1);
    await retryLeased(w);
    // a human PR removes the added file; the operator checks that tip and re-binds
    const human = w.git.writeDevelop({ [themePath("gamma")]: null }, "human");
    const rebind = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      reverted_tip: human,
    });
    expect([rebind.status, rebind.body.rebound]).toEqual([200, true]);
    s = w.state();
    expect(s.alerts.some((a) => a.kind === "reverted_tip_rebound")).toBe(true);
    const out = await w.runJob();
    expect(out).toMatch(/^ingest:(flipped|flipped-no-commit|unchanged)$/);
    s = w.state();
    expect(s.rollbacks[rollbackId]!.tip_binding?.bound_at).not.toBeNull();
    expect(s.alerts.some((a) => a.kind === "reverted_tip_bound")).toBe(true);
    expect(w.servedNow()?.has(themePath("gamma"))).toBe(false);
    // used up: later builds from later tips run normally
    w.git.writeDevelop({ [themePath("alpha")]: "alpha-2" }, "github-actions");
    await w.enqueueIngest();
    expect(await w.runJob()).toMatch(/^ingest:flipped/);
    await w.assertInvariants();
  });

  it("re-binding refuses a bad commit, another rollback, a missing tip; done(unchanged) at another tip is refused too", async () => {
    const w = new World();
    const { bad, rollbackId, vpCommit } = await stuckRollback(w);
    expect(
      (
        await w.call("clear_rollback_hold", {
          channel: w.channel,
          rollback_id: rollbackId,
          reverted_tip: vpCommit,
        })
      ).status,
    ).toBe(200);
    const badCommit = w.state().versions[bad]!.data_commit;
    const r1 = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      reverted_tip: badCommit,
    });
    expect([r1.status, r1.body.error]).toEqual([409, "reverted_tip_is_bad_commit"]);
    const r2 = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: "rb-other",
      reverted_tip: vpCommit,
    });
    expect([r2.status, r2.body.error]).toEqual([409, "no_rollback_hold"]);
    const r3 = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      confirm_ref_reverted: true,
    });
    expect([r3.status, r3.body.error]).toEqual([409, "reverted_tip_required"]);
    // an ingest that claims "unchanged" at the (unchecked) develop tip
    await w.enqueueIngest();
    const j = await claimJob(w);
    const u = await w.call("done", {
      lease_id: j.lease,
      outcome: "unchanged",
      tip: w.git.tip("develop"),
    });
    expect([u.status, u.body.error]).toEqual([409, "tip_not_reverted_tip"]);
    // the job is not finished by the refused claim (it stays leased; the Workflow retries)
    expect(Object.values(w.state().queue).some((q) => q.state === "leased")).toBe(true);
  });

  it("develop moving on after the checked tip: the next build is refused at register (the bad bytes are not served)", async () => {
    const w = new World();
    const { rollbackId } = await stuckRollback(w);
    const human = w.git.writeDevelop({ [themePath("gamma")]: null }, "human");
    expect(
      (
        await w.call("clear_rollback_hold", {
          channel: w.channel,
          rollback_id: rollbackId,
          reverted_tip: human,
        })
      ).status,
    ).toBe(200);
    // develop moves on before the build: refused at register
    w.git.writeDevelop({ [themePath("gamma")]: "gamma-bad-again" }, "github-actions");
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:register-tip_not_reverted_tip");
    expect(servedOf(w.servedNow() ?? new Map()).has(themePath("gamma"))).toBe(false);
  });
});
