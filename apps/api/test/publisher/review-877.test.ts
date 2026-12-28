// #877 (Opus review of PR #877): a rollback plan can be BOTH stuck (S3
// refusals) and hold themes (a bad version's added files the tip still
// serves). `done(stuck)` must carry the held themes, so `clear_rollback_hold`
// keeps requiring a checked `reverted_tip` (#805) — a bare
// `confirm_ref_reverted` would let the next ingest serve the added files
// again (D-57-16). Plus: `done(unchanged)` after a hold alerts, and a short
// DO sequence property (rollback → done(*) → clear/retry → ingest never
// serves a path a bad version added while the tip still has it).

import {
  planRollbackRevert,
  type RevertDoneRequest,
  revertDoneRequest,
  revertOutcome,
} from "@paperpilot/core/rollback-plan";
import { isServedRepoPath, servedThemeSlug } from "@paperpilot/core/served-paths";
import { describe, expect, it } from "vitest";
import {
  containerBuild,
  fakeTreeId,
  passedGate,
  sameTree,
  servedOf,
  themePath,
  World,
} from "./harness.js";

const isAggregate = (p: string) => servedThemeSlug(p) === null;

async function bootstrap(w: World) {
  await w.enqueueIngest();
  expect(await w.runJob()).toBe(
    w.channel === "shadow" ? "ingest:flipped" : "ingest:flipped-no-commit",
  );
}

/** The bad set as the Workflow reads it: every version flipped after Vp, each with its parent. */
function planInputs(w: World, rollbackId: string) {
  const s = w.state();
  const r = s.rollbacks[rollbackId]!;
  const flipped = Object.values(s.versions)
    .filter((v) => v.channel === w.channel && v.flip_seq !== null)
    .sort((a, b) => a.flip_seq! - b.flip_seq!);
  const filesOf = (id: string) =>
    Object.fromEntries([...(w.versionFiles.get(id) ?? new Map())].filter(([p]) => !isAggregate(p)));
  const bad = r.bad_version_ids.map((id) => {
    const i = flipped.findIndex((v) => v.version_id === id);
    const parent = i > 0 ? flipped[i - 1]!.version_id : null;
    return {
      version_id: id,
      kind: s.versions[id]!.kind,
      files: filesOf(id),
      parent_files: parent ? filesOf(parent) : {},
    };
  });
  const T = w.git.tip("develop");
  const tip = Object.fromEntries(
    [...servedOf(w.git.tree(T))].filter(([p]) => !isAggregate(p)) as [string, string][],
  );
  return { r, T, target: filesOf(r.to_version_id), bad, tip };
}

/**
 * The rollback job as the Workflow runs it (design 57 §7): claim, the one
 * plan of `@paperpilot/core/rollback-plan`, then `done` by its outcome —
 * committing the restore first for `held` / `revert` (flipping Vr for
 * `revert`). Returns the outcome.
 */
async function runRollbackJob(w: World): Promise<string> {
  const c = await w.call("claim");
  const item = c.body.item as { kind: string; payload: { rollback_id: string } } | null;
  expect(item?.kind).toBe("rollback");
  const lease = c.body.lease_id as string;
  const epoch = c.body.epoch as number;
  const { r, T, target, bad, tip } = planInputs(w, item!.payload.rollback_id);
  const plan = planRollbackRevert({ target, bad, tip, slug: r.slug, audited_slugs: [] });
  const outcome = revertOutcome(plan);
  // #1067 (D-57-40): on prod a Vr serves exactly Vp, so a held rollback ends
  // without a commit (the theme waits for the human PR); shadow commits the
  // partial revert as before.
  if (outcome === "revert" || (outcome === "held" && w.channel === "shadow")) {
    if (Object.keys(plan.restore).length > 0) {
      const tipTree = new Map(w.git.tree(T));
      for (const [p, v] of Object.entries(plan.restore)) tipTree.set(p, v);
      const built = containerBuild({ tip: tipTree, held: new Map(), eventTime: null });
      // #1067 (D-57-40): the prod job commits only a Vr serving exactly Vp
      // (Vp's own bytes); a difference outside the restore stops it.
      if (w.channel !== "shadow") {
        const after: Record<string, string> = { ...tip, ...plan.restore };
        const paths = new Set([...Object.keys(after), ...Object.keys(target)]);
        if ([...paths].some((p) => !isAggregate(p) && after[p] !== target[p])) {
          const d = await w.call("done", {
            lease_id: lease,
            outcome: "stuck",
            refused: [{ path: "*", reason: "prod rollback: develop differs from Vp" }],
            held_slugs: plan.held_slugs,
          });
          expect(d.status, JSON.stringify(d.body)).toBe(200);
          return "stuck";
        }
      }
      const files = w.channel !== "shadow" ? w.versionFiles.get(r.to_version_id)! : built.files;
      const vid = w.newVersionId();
      const reg = await w.registerAsJob({
        lease_id: lease,
        version_id: vid,
        base_tip: T,
        will_commit: true,
        themes: [...new Set(Object.keys(plan.restore).map((p) => servedThemeSlug(p)!))],
        gate: passedGate(T, "ingest", w.gateBinding(T, files)),
      });
      expect(reg.status, JSON.stringify(reg.body)).toBe(200);
      const tree = new Map([...w.git.tree(T)].filter(([p]) => !isServedRepoPath(p)));
      for (const [p, v] of files) tree.set(p, v);
      const parents = w.channel === "shadow" ? [w.git.tip("cf/shadow"), T] : [T];
      const commit = w.git.commit(parents, tree, "publisher[bot]");
      const led = await w.call("ledger_created", {
        lease_id: lease,
        version_id: vid,
        commit_sha: commit,
        parent_shas: parents,
        commit_tree: fakeTreeId(tree),
      });
      expect(led.status).toBe(200);
      const key = w.writeManifest(vid, commit, epoch, files);
      const prep = await w.call("prepare_commit", {
        lease_id: lease,
        version_id: vid,
        manifest_key: key,
      });
      expect(prep.status).toBe(200);
      w.git.refs.set(w.channel === "shadow" ? "cf/shadow" : "develop", commit);
      expect((await w.call("ref_updated", { lease_id: lease, version_id: vid })).status).toBe(200);
      if (outcome === "revert") {
        const f = await w.call("flip", { lease_id: lease, version_id: vid, expected_epoch: epoch });
        expect(f.status, JSON.stringify(f.body)).toBe(200);
        expect((await w.call("done", { lease_id: lease, outcome: "done" })).status).toBe(200);
        return outcome;
      }
    }
  }
  const body = revertDoneRequest(plan, T) as RevertDoneRequest;
  const d = await w.doneAsJob({ lease_id: lease, ...body }); // #1013: prod unchanged = internal op
  expect(d.status, JSON.stringify(d.body)).toBe(200);
  return outcome;
}

/** Vp {alpha, beta}, bad publishes {modify beta, add gamma}, rollback(Vp). */
async function modifyAndAdd(w: World) {
  await bootstrap(w);
  const vp = w.pointer().version_id!;
  await w.enqueuePublish("modify", "beta", "beta-bad");
  expect(await w.runJob()).toBe("publish:flipped");
  await w.enqueuePublish("add", "gamma", "gamma-bad");
  expect(await w.runJob()).toBe("publish:flipped");
  const rb = await w.rollbackNamingAll(vp);
  expect(rb.status).toBe(200);
  return { vp, rollbackId: rb.body.rollback_id as string };
}

describe("#877 DEFECT: a stuck rollback keeps the themes it holds", () => {
  it("stuck + held, then a bare confirm_ref_reverted clear → 409 reverted_tip_required", async () => {
    const w = new World();
    const { vp, rollbackId } = await modifyAndAdd(w);
    // a human PR removed beta on develop after the bad version (S3 refusal);
    // gamma, which the bad version added, is still on the tip (held).
    w.git.writeDevelop({ [themePath("beta")]: null }, "human");
    expect(await runRollbackJob(w)).toBe("stuck");
    const r = w.state().rollbacks[rollbackId]!;
    expect(r.state).toBe("stuck");
    expect(r.held_slugs).toEqual(["gamma"]);
    expect(r.stuck_refusals?.map((x) => x.path)).toEqual([themePath("beta")]);
    expect(w.state().alerts.find((a) => a.kind === "rollback_stuck")?.detail).toContain(
      "held: gamma",
    );
    const bare = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      confirm_ref_reverted: true,
    });
    expect([bare.status, bare.body.error, bare.body.held_slugs]).toEqual([
      409,
      "reverted_tip_required",
      ["gamma"],
    ]);
    expect(w.state().holds[`${w.channel}|*`]?.rollback_id).toBe(rollbackId);
    // the next ingest stays stopped: gamma is never served
    await w.enqueueIngest();
    expect(await w.runJob()).toMatch(/^idle:/);
    expect(w.pointer().version_id).toBe(vp);
    expect(w.servedNow()?.has(themePath("gamma"))).toBe(false);
    await w.assertInvariants();
  });

  it("done(stuck) requires held_slugs (possibly empty) and validates it like done(held)", async () => {
    const w = new World();
    await modifyAndAdd(w);
    const c = await w.call("claim");
    const refused = [
      { path: themePath("beta"), reason: "removed on develop after the bad version" },
    ];
    for (const bad of [undefined, "gamma", ["Bad Slug"], [1], new Array(201).fill("a")]) {
      const x = await w.call("done", {
        lease_id: c.body.lease_id,
        outcome: "stuck",
        refused,
        held_slugs: bad,
      });
      expect([x.status, x.body.error], JSON.stringify(bad)?.slice(0, 40)).toEqual([
        400,
        "bad_held_slugs",
      ]);
    }
    const ok = await w.call("done", {
      lease_id: c.body.lease_id,
      outcome: "stuck",
      refused,
      held_slugs: ["gamma", "gamma"],
    });
    expect([ok.status, ok.body.held_slugs]).toEqual([200, ["gamma"]]);
  });

  it("held → human PR removes gamma but beta is refused → stuck keeps the earlier held themes", async () => {
    const w = new World();
    const { rollbackId } = await modifyAndAdd(w);
    expect(await runRollbackJob(w)).toBe("held");
    expect(w.state().rollbacks[rollbackId]!.held_slugs).toEqual(["gamma"]);
    w.git.writeDevelop({ [themePath("gamma")]: null, [themePath("beta")]: null }, "human");
    expect((await w.call("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    expect(await runRollbackJob(w)).toBe("stuck");
    const r = w.state().rollbacks[rollbackId]!;
    expect(r.held_slugs).toEqual(["gamma"]);
    const bare = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      confirm_ref_reverted: true,
    });
    expect([bare.status, bare.body.error]).toEqual([409, "reverted_tip_required"]);
    const checked = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      reverted_tip: w.git.tip("develop"),
    });
    expect(checked.status).toBe(200);
  });
});

describe("#877 (a): done(unchanged) after a hold alerts", () => {
  it("a retried held rollback that ends unchanged raises rollback_unchanged_after_hold", async () => {
    const w = new World();
    const { rollbackId } = await modifyAndAdd(w);
    expect(await runRollbackJob(w)).toBe("held");
    // #1067: the held prod rollback committed nothing, so the human PR puts
    // beta back too (develop = Vp again).
    w.git.writeDevelop({ [themePath("gamma")]: null, [themePath("beta")]: "beta-1" }, "human");
    expect((await w.call("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    expect(await runRollbackJob(w)).toBe("unchanged");
    const s = w.state();
    expect(s.rollbacks[rollbackId]!.state).toBe("done");
    const a = s.alerts.find((x) => x.kind === "rollback_unchanged_after_hold");
    expect(a?.detail).toContain("gamma");
    expect(s.holds[`${w.channel}|*`]).toBeUndefined();
  });

  it("a rollback that never held ends unchanged without that alert", async () => {
    const w = new World();
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("modify", "beta", "beta-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    expect((await w.call("rollback", { channel: w.channel, to_version_id: vp })).status).toBe(200);
    // a human reverted on GitHub first: the tip serves Vp's bytes again
    w.git.writeDevelop({ [themePath("beta")]: "beta-1" }, "human");
    expect(await runRollbackJob(w)).toBe("unchanged");
    expect(w.state().alerts.some((x) => x.kind === "rollback_unchanged_after_hold")).toBe(false);
  });
});

/** A small deterministic generator (reproducible failures). */
function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x1_0000_0000;
  };
}

describe("#877 (b): DO sequence property — rollback → done(*) → clear/retry → ingest", () => {
  // #1067 (the #1069 review): both channels. On shadow GitHub publishes the
  // bad theme to develop first and the job commits partial reverts; a prod Vr
  // is Vp whole, so partial commits exist only there.
  for (const channel of ["prod", "shadow"] as const)
    it(`[${channel}] never serves a path a bad version added while the develop tip still has it`, async () => {
      const outcomes = new Map<string, number>();
      const clears = { bareRefused: 0, cleared: 0 };
      for (let seed = 1; seed <= 60; seed += 1) {
        const rand = rng(seed);
        const w = new World({ channel });
        await bootstrap(w);
        const vp = w.pointer().version_id!;
        const vpFiles = w.versionFiles.get(vp)!;
        // 1–3 bad publishes: modify alpha/beta or add a new theme
        const n = 1 + Math.floor(rand() * 3);
        for (let i = 0; i < n; i += 1) {
          const x = rand();
          const slug = x < 0.3 ? "alpha" : x < 0.55 ? "beta" : `new${i}`;
          if (channel === "shadow") w.git.writeDevelop({ [themePath(slug)]: `${slug}-bad${i}` });
          await w.enqueuePublish(`p${i}`, slug, `${slug}-bad${i}`);
          expect(await w.runJob()).toBe("publish:flipped");
        }
        const added = new Set<string>();
        for (const id of Object.keys(w.state().versions)) {
          for (const p of w.versionFiles.get(id)?.keys() ?? []) {
            if (!isAggregate(p) && !vpFiles.has(p)) added.add(p);
          }
        }
        const rb = await w.rollbackNamingAll(vp);
        expect(rb.status).toBe(200);
        const rollbackId = rb.body.rollback_id as string;
        // random human edits on develop before the job runs
        if (rand() < 0.4) w.git.writeDevelop({ [themePath("beta")]: null }, "human");
        if (rand() < 0.3 && added.size > 0) {
          w.git.writeDevelop({ [[...added][0]!]: null }, "human");
        }
        const check = () => {
          const served = w.servedNow();
          const tip = w.git.tree(w.git.tip("develop"));
          for (const p of added) {
            if (tip.has(p)) expect(served?.has(p), `seed ${seed} ${p}`).toBe(false);
          }
        };
        for (let step = 0; step < 6; step += 1) {
          const s = w.state();
          const r = s.rollbacks[rollbackId]!;
          const queued = Object.values(s.queue).some(
            (q) => q.kind === "rollback" && (q.state === "pending" || q.state === "leased"),
          );
          if (queued) {
            const o = await runRollbackJob(w);
            outcomes.set(o, (outcomes.get(o) ?? 0) + 1);
          } else if ((r.state === "held" || r.state === "stuck") && s.holds[`${w.channel}|*`]) {
            const x = rand();
            if (x < 0.35) {
              // the blind clear: allowed only when nothing was held
              const c = await w.call("clear_rollback_hold", {
                channel: w.channel,
                rollback_id: rollbackId,
                confirm_ref_reverted: true,
              });
              if ((r.held_slugs?.length ?? 0) > 0) {
                expect(c.status, `seed ${seed}`).toBe(409);
                clears.bareRefused += 1;
              } else if (c.status === 200) clears.cleared += 1;
            } else {
              // the human PR removes what the bad versions added, then retry
              const tip = w.git.tree(w.git.tip("develop"));
              const rm: Record<string, null> = {};
              for (const p of added) if (tip.has(p) && rand() < 0.8) rm[p] = null;
              if (Object.keys(rm).length > 0) w.git.writeDevelop(rm, "human");
              if (r.state === "stuck" && rand() < 0.5) {
                // the refusal's cause is fixed by restoring beta's Vp bytes
                const beta = vpFiles.get(themePath("beta"));
                if (beta !== undefined) w.git.writeDevelop({ [themePath("beta")]: beta }, "human");
              }
              expect((await w.call("retry_rollback", { rollback_id: rollbackId })).status).toBe(
                200,
              );
            }
          } else {
            await w.enqueueIngest();
            await w.runJob();
          }
          check();
          await w.assertInvariants();
        }
      }
      for (const o of ["stuck", "held", "unchanged", "revert"]) {
        expect(outcomes.get(o) ?? 0, o).toBeGreaterThan(0);
      }
      expect(clears.bareRefused).toBeGreaterThan(0);
    });
});
