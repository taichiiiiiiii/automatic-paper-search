// #876 (stage 3 PR8a, design 57 §12 "PR8 で扱うこと" (1)–(3)): the rollback
// revert's end states and gate verdicts on the Publisher DO.
//  (1) the Workflow and the DO share one revert plan (@paperpilot/core);
//      its S3 refusals end the job `done(stuck)` (no I6 block);
//  (2) a `retry_rollback` job commits/flips only with an ingest-form verdict;
//  (3) a partial revert (`held`) must carry a G1..G10-passed verdict.

import { isServedRepoPath, servedThemeSlug } from "@paperpilot/core/served-paths";
import { describe, expect, it } from "vitest";
import { planRollbackRevert, revertOutcome } from "../../src/publisher/plans.js";
import { GATE_IDS, type PublisherState, parseGateSummary } from "../../src/publisher/rules.js";
import { bindGate, containerBuild, fakeTreeId, passedGate, themePath, World } from "./harness.js";

const memory = (w: World) => (w.pub as unknown as { state: PublisherState }).state;

async function bootstrap(w: World) {
  await w.enqueueIngest();
  expect(await w.runJob()).toBe(
    w.channel === "shadow" ? "ingest:flipped" : "ingest:flipped-no-commit",
  );
}

/** Vp, then bad versions {modify beta, add gamma}, then rollback(Vp). */
async function modifyAndAdd(w: World) {
  await bootstrap(w);
  const vp = w.pointer().version_id!;
  await w.enqueuePublish("modify", "beta", "beta-bad");
  expect(await w.runJob()).toBe("publish:flipped");
  await w.enqueuePublish("add", "gamma", "gamma-bad");
  expect(await w.runJob()).toBe("publish:flipped");
  const rb = await w.call("rollback", { channel: w.channel, to_version_id: vp });
  expect(rb.status).toBe(200);
  return { vp, rollbackId: rb.body.rollback_id as string };
}

/** Claim the rollback job and commit a partial revert of `restore` (ledger → manifest → ref). */
async function commitPartialRevert(
  w: World,
  restore: Record<string, string>,
  gate: (tip: string) => unknown,
) {
  const c = await w.call("claim");
  expect((c.body.item as { kind: string }).kind).toBe("rollback");
  const lease = c.body.lease_id as string;
  const epoch = c.body.epoch as number;
  const T = w.git.tip("develop");
  const tip = new Map(w.git.tree(T));
  for (const [p, v] of Object.entries(restore)) tip.set(p, v);
  const built = containerBuild({ tip, held: new Map(), eventTime: null });
  const vid = w.newVersionId();
  const reg = await w.registerAsJob({
    lease_id: lease,
    version_id: vid,
    base_tip: T,
    will_commit: true,
    themes: [...new Set(Object.keys(restore).map((p) => servedThemeSlug(p)!))],
    gate: bindGate(gate(T), w.gateBinding(T, built.files)),
  });
  if (reg.status !== 200) return { lease, vid, reg, commit: null };
  const tree = new Map([...w.git.tree(T)].filter(([p]) => !isServedRepoPath(p)));
  for (const [p, v] of built.files) tree.set(p, v);
  const parents = w.channel === "shadow" ? [w.git.tip("cf/shadow"), T] : [T];
  const commit = w.git.commit(parents, tree, "publisher[bot]");
  expect(
    (
      await w.call("ledger_created", {
        lease_id: lease,
        version_id: vid,
        commit_sha: commit,
        parent_shas: parents,
        commit_tree: fakeTreeId(tree),
      })
    ).status,
  ).toBe(200);
  const key = w.writeManifest(vid, commit, epoch, built.files);
  expect(
    (await w.call("prepare_commit", { lease_id: lease, version_id: vid, manifest_key: key }))
      .status,
  ).toBe(200);
  w.git.refs.set(w.channel === "shadow" ? "cf/shadow" : "develop", commit);
  expect((await w.call("ref_updated", { lease_id: lease, version_id: vid })).status).toBe(200);
  return { lease, vid, reg, commit };
}

describe("#876 (1): one revert plan, the same end state on both sides", () => {
  it("a path the bad version added that a human PR removed does not make the retry stuck", () => {
    // Before #876 the DO's plan refused it ("removed on develop after the bad
    // version"), so D-57-16's retry after the human PR could never finish.
    const plan = planRollbackRevert({
      target: { [themePath("beta")]: "beta-1" },
      bad: [
        {
          version_id: "vb",
          kind: "publish",
          parent_files: { [themePath("beta")]: "beta-1" },
          files: { [themePath("beta")]: "beta-1", [themePath("gamma")]: "gamma-bad" },
        },
      ],
      tip: { [themePath("beta")]: "beta-1" },
    });
    expect(plan.refuse).toEqual([]);
    expect(revertOutcome(plan)).toBe("unchanged");
  });

  it("done(stuck): the record is stuck with the refused paths, the hold stays, no I6 block", async () => {
    const w = new World();
    const { vp, rollbackId } = await modifyAndAdd(w);
    const c = await w.call("claim");
    const refused = [
      { path: themePath("beta"), reason: "removed on develop after the bad version" },
    ];
    const d = await w.call("done", {
      lease_id: c.body.lease_id,
      outcome: "stuck",
      refused,
      held_slugs: [],
    });
    expect([d.status, d.body.rollback]).toEqual([200, "stuck"]);
    const s = w.state();
    const r = s.rollbacks[rollbackId]!;
    expect(r.state).toBe("stuck");
    expect(r.stuck_refusals).toEqual(refused);
    expect(s.unattributable[w.channel] ?? null).toBeNull();
    expect(s.holds[`${w.channel}|*`]?.rollback_id).toBe(rollbackId);
    expect(w.pointer().version_id).toBe(vp);
    expect(s.alerts.find((a) => a.kind === "rollback_stuck")?.detail).toContain(themePath("beta"));
    // the operator can retry it (after fixing the cause)
    expect((await w.call("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    expect(w.state().rollbacks[rollbackId]!.retries).toBe(1);
    await w.assertInvariants();
  });

  it("done(stuck) is the rollback job's only, needs refusals, and never follows a commit", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("p", "gamma", "g");
    const c = await w.call("claim");
    const r = await w.call("done", {
      lease_id: c.body.lease_id,
      outcome: "stuck",
      refused: [{ path: "x", reason: "y" }],
      held_slugs: [],
    });
    expect([r.status, r.body.error]).toEqual([409, "stuck_is_for_rollback"]);
    await w.call("done", { lease_id: c.body.lease_id, outcome: "retry" });

    const w2 = new World();
    await modifyAndAdd(w2);
    const c2 = await w2.call("claim");
    for (const bad of [undefined, [], [{ path: 1, reason: "r" }], "x"]) {
      const x = await w2.call("done", {
        lease_id: c2.body.lease_id,
        outcome: "stuck",
        refused: bad,
        held_slugs: [],
      });
      expect([x.status, x.body.error], JSON.stringify(bad)).toEqual([400, "bad_refused"]);
    }
    await w2.call("done", { lease_id: c2.body.lease_id, outcome: "retry" });

    // #1067 (D-57-40): a committed partial Vr exists only on shadow.
    const w3 = new World({ channel: "shadow" });
    await modifyAndAdd(w3);
    const { lease } = await commitPartialRevert(w3, { [themePath("beta")]: "beta-1" }, (t) =>
      passedGate(t, "ingest"),
    );
    const x = await w3.call("done", {
      lease_id: lease,
      outcome: "stuck",
      refused: [{ path: themePath("beta"), reason: "r" }],
      held_slugs: [],
    });
    expect([x.status, x.body.error]).toEqual([409, "stuck_after_commit"]);
  });
});

// #1067 (D-57-40): on prod a Vr serves exactly a published version (its
// evidence, no Container verdict), so a partial or gate-bound Vr exists only
// on shadow. The shared rules below keep their meaning there.
describe("#876 (2)(3): a rollback job's version needs a passed gate verdict", () => {
  it("register_version of a rollback job refuses a missing, failed or other-tip verdict", async () => {
    const cases: Array<[(t: string) => unknown, number, string]> = [
      [() => undefined, 400, "gate_required"],
      [(t) => passedGate(t, "ingest", { verdict: "fail" }), 422, "gate_not_passed"],
      [
        (t) =>
          passedGate(t, "ingest", {
            gates: GATE_IDS.map((id) => ({ id, status: id === "G8" ? "not_run" : "passed" })),
          }),
        422,
        "gate_not_passed",
      ],
      [() => passedGate("f".repeat(40), "ingest"), 422, "gate_tip_mismatch"],
      [(t) => ({ ...passedGate(t, "ingest"), schema: "other" }), 400, "bad_gate"],
    ];
    for (const [gate, status, error] of cases) {
      const w = new World({ channel: "shadow" });
      await modifyAndAdd(w);
      const { reg } = await commitPartialRevert(w, { [themePath("beta")]: "beta-1" }, gate);
      expect([reg.status, reg.body.error], error).toEqual([status, error]);
    }
  });

  it("retry_rollback's job must gate in the ingest form (the first run may use either)", async () => {
    const w = new World({ channel: "shadow" });
    const { rollbackId } = await modifyAndAdd(w);
    // first run: a publish-form verdict (T + the restore overlay) is accepted
    const first = await commitPartialRevert(w, { [themePath("beta")]: "beta-1" }, (t) =>
      passedGate(t, "publish"),
    );
    expect(first.reg.status).toBe(200);
    expect(
      (await w.call("done", { lease_id: first.lease, outcome: "held", held_slugs: ["gamma"] }))
        .status,
    ).toBe(200);
    // a later ingest changed beta again; the operator retries
    w.git.writeDevelop({ [themePath("beta")]: "beta-gh" }, "github-actions[bot]");
    expect((await w.call("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    const pub = await commitPartialRevert(w, { [themePath("beta")]: "beta-1" }, (t) =>
      passedGate(t, "publish"),
    );
    expect([pub.reg.status, pub.reg.body.error]).toEqual([422, "gate_mode_must_be_ingest"]);
    await w.call("done", { lease_id: pub.lease, outcome: "retry" });
    const ing = await commitPartialRevert(w, { [themePath("beta")]: "beta-1" }, (t) =>
      passedGate(t, "ingest"),
    );
    expect(ing.reg.status).toBe(200);
    expect(ing.commit).not.toBeNull();
  });

  it("done(held) refuses a committed partial revert without a G1..G10-passed verdict", async () => {
    const w = new World({ channel: "shadow" });
    const { rollbackId } = await modifyAndAdd(w);
    const { lease, vid } = await commitPartialRevert(w, { [themePath("beta")]: "beta-1" }, (t) =>
      passedGate(t, "ingest"),
    );
    // a row stored before #876 (or a bypass): the committed version has no verdict
    delete memory(w).versions[vid]!.gate;
    const d = await w.call("done", { lease_id: lease, outcome: "held", held_slugs: ["gamma"] });
    expect([d.status, d.body.error, d.body.problem]).toEqual([
      409,
      "partial_revert_ungated",
      "gate_required",
    ]);
    expect(w.state().rollbacks[rollbackId]!.state).toBe("reverting");
  });

  it("flip of a rollback job's version re-checks the verdict", async () => {
    const w = new World({ channel: "shadow" });
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("modify", "beta", "beta-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    expect((await w.call("rollback", { channel: w.channel, to_version_id: vp })).status).toBe(200);
    const { lease, vid } = await commitPartialRevert(w, { [themePath("beta")]: "beta-1" }, (t) =>
      passedGate(t, "ingest"),
    );
    memory(w).versions[vid]!.gate = {
      mode: "ingest",
      passed: false,
      tip: "a".repeat(40),
      tree: null,
    };
    const f = await w.call("flip", {
      lease_id: lease,
      version_id: vid,
      expected_epoch: w.pointer().epoch,
    });
    expect([f.status, f.body.error]).toEqual([409, "gate_not_passed"]);
  });
});

describe("#876 parseGateSummary", () => {
  it("passed only with verdict pass, a tree and every one of G1..G10 passed", () => {
    const t = "a".repeat(40);
    expect(parseGateSummary(passedGate(t, "ingest"))).toEqual({
      mode: "ingest",
      passed: true,
      tip: t,
      tree: "e".repeat(40),
      files_sha256: "f".repeat(64),
    });
    expect(parseGateSummary(passedGate(t, "ingest", { tree: null }))?.passed).toBe(false);
    // #884: a verdict without its files digest binds nothing
    expect(parseGateSummary(passedGate(t, "ingest", { files_sha256: null }))?.passed).toBe(false);
    expect(parseGateSummary(passedGate(t, "ingest", { files_sha256: "F".repeat(64) }))).toBeNull();
    expect(
      parseGateSummary(
        passedGate(t, "ingest", {
          gates: GATE_IDS.slice(0, 9).map((id) => ({ id, status: "passed" })),
        }),
      )?.passed,
    ).toBe(false);
    expect(
      parseGateSummary(
        passedGate(t, "ingest", {
          gates: [...GATE_IDS, "G11"].map((id) => ({ id, status: "passed" })),
        }),
      )?.passed,
    ).toBe(false);
    for (const bad of [
      null,
      [],
      { ...passedGate(t, "ingest"), mode: "rebuild" },
      { ...passedGate(t, "ingest"), tip: "x" },
      {
        ...passedGate(t, "ingest"),
        gates: [
          { id: "G1", status: "passed" },
          { id: "G1", status: "passed" },
        ],
      },
    ]) {
      expect(parseGateSummary(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});
