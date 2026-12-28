// #802 (stage 3 PR5b): the #798 / #797 review findings on the Publisher.
// D-57-16 rewritten: a rollback whose bad versions {modified A, added B}
// commits the restore of A, holds only because of B (the Publisher never
// deletes), and is released by `retry_rollback` once a human PR removed B.
// Hardening: reverted_tip may not be a bad commit, the '*' hold names its
// rollback, a contradictory confirmation is 400, a failed reload poisons
// the object, and a standing '*' hold is re-announced.

import { isServedRepoPath, servedThemeSlug } from "@paperpilot/core/served-paths";
import { describe, expect, it } from "vitest";
import { PUBLISHER_LIMITS, type PublisherState } from "../../src/publisher/rules.js";
import {
  containerBuild,
  fakeTreeId,
  passedGate,
  sameTree,
  servedOf,
  themePath,
  World,
} from "./harness.js";

const HOUR = 3_600_000;

async function bootstrap(w: World) {
  await w.enqueueIngest();
  expect(await w.runJob()).toBe(
    w.channel === "shadow" ? "ingest:flipped" : "ingest:flipped-no-commit",
  );
}

/** Vp, then bad versions {modify beta (A), add gamma (B)}, then rollback(Vp). */
async function modifyAndAdd(w: World) {
  await bootstrap(w);
  const vp = w.pointer().version_id!;
  await w.enqueuePublish("modify", "beta", "beta-bad");
  expect(await w.runJob()).toBe("publish:flipped");
  await w.enqueuePublish("add", "gamma", "gamma-bad");
  expect(await w.runJob()).toBe("publish:flipped");
  const rb = await w.call("rollback", { channel: w.channel, to_version_id: vp });
  expect(rb.status).toBe(200);
  expect(rb.body.bad_version_ids).toHaveLength(2);
  return { vp, rollbackId: rb.body.rollback_id as string };
}

/** In-memory state of the live DO instance. */
const memory = (w: World) => (w.pub as unknown as { state: PublisherState }).state;

/**
 * The revert job of §7 step 2 as PR8's Workflow runs it with
 * `planRevert`: restore `restore` (Vp's bytes) on the tip, rebuild the
 * aggregates, commit through the usual ledger → manifest → ref order,
 * never flip, and report `held` with the slugs it could not restore.
 */
async function partialRevertJob(
  w: World,
  restore: Record<string, string>,
  heldSlugs: string[],
): Promise<{ status: number; body: Record<string, unknown>; commit: string | null }> {
  const c = await w.call("claim");
  const item = c.body.item as { kind: string };
  expect(item.kind).toBe("rollback");
  const lease = c.body.lease_id as string;
  const epoch = c.body.epoch as number;
  let commit: string | null = null;
  if (Object.keys(restore).length > 0) {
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
      gate: passedGate(T, "ingest", w.gateBinding(T, built.files)),
    });
    expect(reg.status).toBe(200);
    const tree = new Map([...w.git.tree(T)].filter(([p]) => !isServedRepoPath(p)));
    for (const [p, v] of built.files) tree.set(p, v);
    const parents = w.channel === "shadow" ? [w.git.tip("cf/shadow"), T] : [T];
    commit = w.git.commit(parents, tree, "publisher[bot]");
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
    const prep = await w.call("prepare_commit", {
      lease_id: lease,
      version_id: vid,
      manifest_key: key,
    });
    expect(prep.status).toBe(200);
    w.git.refs.set(w.channel === "shadow" ? "cf/shadow" : "develop", commit);
    expect((await w.call("ref_updated", { lease_id: lease, version_id: vid })).status).toBe(200);
  }
  const d = await w.call("done", { lease_id: lease, outcome: "held", held_slugs: heldSlugs });
  return { ...d, commit };
}

// #1067 (D-57-40): a partial Vr exists only on shadow (a prod Vr serves a published version).
describe("#802 D-57-16: restore what does not delete, hold only the added themes", () => {
  it("bad versions {modify A, add B}: A is restored on develop now, B is held, readers stay on Vp", async () => {
    const w = new World({ channel: "shadow" });
    const { vp, rollbackId } = await modifyAndAdd(w);
    const vpFiles = w.versionFiles.get(vp)!;
    const d = await partialRevertJob(w, { [themePath("beta")]: "beta-1" }, ["gamma"]);
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ rollback: "held", held_slugs: ["gamma"] });
    // A restored on develop; B (added by the bad version) still there — never deleted.
    const tip = w.git.tree(w.git.tip(w.refName()));
    expect(tip.get(themePath("beta"))).toBe("beta-1");
    // (on shadow B lives on the shadow ref only until the next ingest rebuilds
    // it from develop; the hold is what keeps it from readers)
    // readers: Vp, which serves neither bad byte
    expect(w.pointer().version_id).toBe(vp);
    expect(sameTree(w.servedNow()!, vpFiles)).toBe(true);
    const s = w.state();
    const r = s.rollbacks[rollbackId]!;
    expect(r.state).toBe("held");
    expect(r.held_slugs).toEqual(["gamma"]);
    expect(r.partial_version_ids).toHaveLength(1);
    // the partial revert still serves gamma: superseded, never flipped or repaired
    const partial = s.versions[r.partial_version_ids![0]!]!;
    expect(partial.state).toBe("superseded");
    expect(partial.flipped_at).toBeNull();
    expect(s.holds[`${w.channel}|*`]?.rollback_id).toBe(rollbackId);
    expect(s.alerts.find((a) => a.kind === "rollback_held")?.detail).toContain("gamma");
    w.clock.advance(PUBLISHER_LIMITS.repairGraceMs + HOUR);
    await w.pub.alarm();
    expect(await w.pub.runRepair()).toEqual([]);
    expect(w.pointer().version_id).toBe(vp);
    // the hold stops ingest and publish; a blind clear is refused (use the retry)
    await w.enqueueIngest();
    expect((await w.call("claim")).body.reason).toBe("empty");
    const clear = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      confirm_ref_reverted: true,
    });
    expect([clear.status, clear.body.error]).toEqual([409, "rollback_held_use_retry"]);
    await w.assertInvariants();
  });
  // #1067 (D-57-40): a partial Vr exists only on shadow (a prod Vr serves a published version).

  it("retry_rollback before the human PR holds again; after it the job ends unchanged and ingest resumes", async () => {
    const w = new World({ channel: "shadow" });
    const { vp, rollbackId } = await modifyAndAdd(w);
    await partialRevertJob(w, { [themePath("beta")]: "beta-1" }, ["gamma"]);
    // the record is not done: there is no "next job" until the operator retries
    expect((await w.call("claim")).body.reason).toBe("empty");
    // retry too early: nothing left to restore, gamma still added → held again, no commit
    const early = await w.call("retry_rollback", { rollback_id: rollbackId });
    expect(early.status).toBe(200);
    expect(w.state().rollbacks[rollbackId]!.state).toBe("reverting");
    const again = await partialRevertJob(w, {}, ["gamma"]);
    expect([again.status, again.commit]).toEqual([200, null]);
    expect(w.state().rollbacks[rollbackId]!.state).toBe("held");
    // the human PR (full validation) removes gamma on develop
    const human = w.git.writeDevelop({ [themePath("gamma")]: null }, "human");
    expect((await w.call("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    const c = await w.call("claim");
    expect((c.body.item as { kind: string }).kind).toBe("rollback");
    // planRevert: the tip equals Vp on every path the bad versions changed
    const tipThemes = new Map(
      [...servedOf(w.git.tree(human))].filter(([p]) => servedThemeSlug(p) !== null),
    );
    const vpThemes = new Map(
      [...w.versionFiles.get(vp)!].filter(([p]) => servedThemeSlug(p) !== null),
    );
    expect(sameTree(tipThemes, vpThemes)).toBe(true);
    // #1013: prod `unchanged` only through the job's internal op (with the cursor proof).
    const u = await w.doneAsJob({ lease_id: c.body.lease_id, outcome: "unchanged", tip: human });
    expect(u.body.rollback).toBe("unchanged");
    const s = w.state();
    expect(s.rollbacks[rollbackId]!.state).toBe("done");
    expect(s.holds).toEqual({});
    await w.enqueueIngest();
    await w.drain();
    expect(w.servedNow()?.has(themePath("gamma"))).toBe(false);
    expect(w.servedNow()?.get(themePath("beta"))).toBe("beta-1");
    await w.assertInvariants();
  });

  it("the held outcome is the rollback job's only, with valid slugs", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("p", "gamma", "g");
    const c = await w.call("claim");
    const r = await w.call("done", {
      lease_id: c.body.lease_id,
      outcome: "held",
      held_slugs: ["x"],
    });
    expect([r.status, r.body.error]).toEqual([409, "held_is_for_rollback"]);
    await w.call("done", { lease_id: c.body.lease_id, outcome: "retry" });

    const w2 = new World();
    await modifyAndAdd(w2);
    const c2 = await w2.call("claim");
    for (const bad of [undefined, [], ["Bad Slug"], [7], "gamma"]) {
      const x = await w2.call("done", {
        lease_id: c2.body.lease_id,
        outcome: "held",
        held_slugs: bad,
      });
      expect([x.status, x.body.error], JSON.stringify(bad)).toEqual([400, "bad_held_slugs"]);
    }
  });
  // #1067 (D-57-40): a partial Vr exists only on shadow (a prod Vr serves a published version).

  it("retry_rollback: only a held/stuck record that still owns the '*' hold", async () => {
    const w = new World({ channel: "shadow" });
    const { rollbackId } = await modifyAndAdd(w);
    expect((await w.call("retry_rollback", { rollback_id: "r-nope" })).status).toBe(404);
    const running = await w.call("retry_rollback", { rollback_id: rollbackId });
    expect([running.status, running.body.error]).toEqual([409, "rollback_not_held_or_stuck"]);
    await partialRevertJob(w, { [themePath("beta")]: "beta-1" }, ["gamma"]);
    memory(w).holds[`${w.channel}|*`]!.rollback_id = "r-other";
    const other = await w.call("retry_rollback", { rollback_id: rollbackId });
    expect([other.status, other.body.error]).toEqual([409, "hold_of_another_rollback"]);
  });
});

describe("#802 clear_rollback_hold hardening (#797 review)", () => {
  async function stuck(w: World) {
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("bad", "beta", "beta-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    const bad = w.state().versions[w.pointer().version_id!]!;
    const rb = await w.call("rollback", { channel: "prod", to_version_id: vp });
    const rollbackId = rb.body.rollback_id as string;
    await w.call("mark_rollback_stuck", { rollback_id: rollbackId, force: true });
    return { vp, rollbackId, badCommit: bad.publisher_commit! };
  }

  it("reverted_tip may not be a commit of a bad version (it still serves the bad bytes)", async () => {
    const w = new World();
    const { rollbackId, badCommit } = await stuck(w);
    const r = await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      reverted_tip: badCommit,
    });
    expect([r.status, r.body.error]).toEqual([409, "reverted_tip_is_bad_commit"]);
    expect(Object.keys(w.state().holds)).toEqual(["prod|*"]);
  });

  it("reverted_tip together with confirm_ref_reverted: false is a contradiction (400)", async () => {
    const w = new World();
    const { rollbackId } = await stuck(w);
    const reverted = w.git.writeDevelop({ [themePath("beta")]: "beta-1" }, "human");
    const r = await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      reverted_tip: reverted,
      confirm_ref_reverted: false,
    });
    expect([r.status, r.body.error]).toEqual([400, "contradictory_confirmation"]);
  });

  it("the '*' hold names its rollback; a record that does not own it cannot clear it", async () => {
    const w = new World();
    const { rollbackId } = await stuck(w);
    expect(w.state().holds["prod|*"]?.rollback_id).toBe(rollbackId);
    // same target version, different rollback: the version alone no longer matches
    memory(w).holds["prod|*"]!.rollback_id = "r-other";
    const r = await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      reverted_tip: w.git.writeDevelop({}, "human"),
    });
    expect([r.status, r.body.error]).toEqual([409, "hold_of_another_rollback"]);
    expect(r.body.hold_rollback_id).toBe("r-other");
  });
});

describe("#802 a standing '*' hold is re-announced every rollbackHoldAlertMs", () => {
  it("alerts once per period while the hold stands", async () => {
    const w = new World();
    const { rollbackId } = await modifyAndAdd(w);
    const standing = () => w.state().alerts.filter((a) => a.kind === "rollback_hold_standing");
    w.clock.advance(PUBLISHER_LIMITS.rollbackHoldAlertMs - 1);
    await w.pub.alarm();
    expect(standing()).toHaveLength(0);
    w.clock.advance(1);
    await w.pub.alarm();
    expect(standing()).toHaveLength(1);
    expect(standing()[0]!.detail).toContain(rollbackId);
    w.clock.advance(HOUR);
    await w.pub.alarm();
    expect(standing()).toHaveLength(1);
    w.clock.advance(PUBLISHER_LIMITS.rollbackHoldAlertMs);
    await w.pub.alarm();
    expect(standing()).toHaveLength(2);
  });
});

describe("#802 persist(): a failed write AND a failed reload poison the object", () => {
  it("returns 500, calls ctx.abort(), then refuses every request (503) and skips the alarm", async () => {
    const w = new World({ syncStorage: true });
    await bootstrap(w);
    const aborted: unknown[] = [];
    const state = w.storage.state as unknown as {
      abort?: (reason?: string) => void;
      storage: { kv: { list: () => unknown } };
    };
    state.abort = (reason) => aborted.push(reason);
    state.storage.kv.list = () => {
      throw new Error("kv.list failed");
    };
    w.storage.control.failWrites = 1;
    const r = await w.enqueuePublish("r1", "gamma", "g");
    expect([r.status, r.body.error]).toEqual([500, "storage_error"]);
    expect(aborted).toHaveLength(1);
    expect(String(aborted[0])).toContain("kv.list failed");
    const next = await w.call("state");
    expect([next.status, next.body.error]).toEqual([503, "storage_poisoned"]);
    const claim = await w.call("claim");
    expect(claim.status).toBe(503);
    const alarmBefore = w.storage.alarmAt();
    await w.pub.alarm();
    expect(w.storage.alarmAt()).toBe(alarmBefore);
    // a fresh instance (what the runtime does after abort) loads from storage
    state.storage.kv.list = () => new Map(w.storage.data);
    w.restart();
    expect((await w.call("state")).status).toBe(200);
    expect(w.state().requests.r1).toBeUndefined();
  });
});
