// #793 counterexample review (FAIL L1 + hardening): a rollback never stays
// `reverting`, the DO's storage write is all-or-nothing and memory follows
// storage, inputs are bounded, every table is pruned, prepare_commit refuses
// early, an out-of-order ref update alerts, and a rolled-back version is not
// a rollback target. Same harness as simulation.test.ts (design 57 §11).

import { describe, expect, it } from "vitest";
import {
  emptyPublisherState,
  PUBLISHER_LIMITS,
  type PublisherState,
  prune,
  type RequestRow,
} from "../../src/publisher/rules.js";
import { GATE_TREE, passedGate, servedOf, themePath, World } from "./harness.js";

const MIN = 60_000;
const DAY = 24 * 3_600_000;

async function bootstrap(w: World) {
  await w.enqueueIngest();
  expect(await w.runJob()).toBe(
    w.channel === "shadow" ? "ingest:flipped" : "ingest:flipped-no-commit",
  );
}

/** Bootstrap, flip one bad publish, roll back to the first version. */
async function rolledBack(w: World) {
  await bootstrap(w);
  const vp = w.pointer().version_id!;
  await w.enqueuePublish("bad", "beta", "beta-bad");
  expect(await w.runJob()).toBe("publish:flipped");
  const rb = await w.call("rollback", { channel: w.channel, to_version_id: vp });
  expect(rb.status).toBe(200);
  return { vp, rollbackId: rb.body.rollback_id as string, itemId: rb.body.item_id as string };
}

describe("#793 L1: a rollback record never stays `reverting`", () => {
  it("CX1: a human already reverted on GitHub → the rollback job is `unchanged`: Vp stays, record done, hold cleared", async () => {
    const w = new World();
    const { vp, rollbackId } = await rolledBack(w);
    // A human reverts the bad publish on develop first: the tip's served bytes are Vp's again.
    const vpFiles = w.versionFiles.get(vp)!;
    const tipServed = servedOf(w.git.tree(w.git.tip("develop")));
    const revert: Record<string, string | null> = {};
    for (const p of tipServed.keys()) if (!vpFiles.has(p)) revert[p] = null;
    for (const [p, v] of vpFiles) revert[p] = v;
    w.git.writeDevelop(revert, "human");
    await w.enqueuePublish("later", "gamma", "g");
    expect(await w.runJob()).toBe("rollback:unchanged");
    const s = w.state();
    const r = s.rollbacks[rollbackId]!;
    expect(r.state).toBe("done");
    expect(r.revert_version_id).toBeNull();
    expect(w.pointer().version_id).toBe(vp);
    expect(Object.values(s.holds)).toEqual([]);
    expect(s.cursor.prod).toBe(w.git.tip("develop"));
    expect(s.alerts.some((a) => a.kind === "rollback_unchanged")).toBe(true);
    expect(s.alerts.some((a) => a.kind === "rollback_stuck")).toBe(false);
    // the queue moves again
    await w.drain();
    expect(w.state().requests.later!.status).toBe("published");
    await w.assertInvariants();
  });

  it("CX1′: `unchanged` is refused when the pointer is not on the rollback target", async () => {
    const w = new World();
    const { rollbackId } = await rolledBack(w);
    const c = await w.call("claim");
    expect((c.body.item as { kind: string }).kind).toBe("rollback");
    // simulate a pointer that moved off Vp (cannot happen under the hold; the rule still checks)
    const pub = w.pub as unknown as { state: PublisherState };
    const bad = w.state().rollbacks[rollbackId]!.bad_version_ids[0]!;
    pub.state.pointer.prod!.version_id = bad;
    // #1013: prod `unchanged` goes through the job's internal op (with the cursor proof).
    const d = await w.doneAsJob({
      lease_id: c.body.lease_id,
      outcome: "unchanged",
      tip: w.git.tip("develop"),
    });
    expect(d.status).toBe(409);
    expect(d.body.error).toBe("pointer_not_on_rollback_target");
  });

  for (const channel of ["prod", "shadow"] as const)
    it(`[${channel}] CX2: code drift longer than 30 min during a rollback → \`stuck\` + alert (Vp and the hold stay)`, async () => {
      const w = new World({ channel });
      const { vp, rollbackId } = await rolledBack(w);
      w.imageCovers = () => false;
      await w.enqueueIngest();
      const labels: string[] = [];
      for (let i = 0; i < 40; i += 1) {
        labels.push(await w.runJob());
        if (w.state().queue[w.state().rollbacks[rollbackId]!.queue_item_id]!.state === "failed")
          break;
        w.clock.advance(PUBLISHER_LIMITS.deferRetryMs + MIN);
      }
      expect(labels.every((l) => l === "rollback:deferred")).toBe(true);
      const s = w.state();
      expect(s.rollbacks[rollbackId]!.state).toBe("stuck");
      // #1067 (the #1069 review L5): prod tells the end of a rollback once.
      expect(s.alerts.filter((a) => a.kind === "code_drift_timeout")).toHaveLength(
        channel === "shadow" ? 1 : 0,
      );
      const stuck = s.alerts.filter((a) => a.kind === "rollback_stuck");
      expect(stuck).toHaveLength(1);
      expect(stuck[0]!.detail.includes("deferred too long: code_drift")).toBe(channel === "prod");
      expect(w.pointer().version_id).toBe(vp);
      expect((await w.call("claim")).body.reason).toBe("empty"); // the hold still stops the ingest
      const summary = await w.call("state");
      expect(summary.body.rollbacks).toEqual([
        { rollback_id: rollbackId, channel, state: "stuck", to_version_id: vp },
      ]);
      // the operator clears the hold once the image covers T again; the queue drains
      w.imageCovers = () => true;
      expect(
        (
          await w.call("clear_rollback_hold", {
            channel,
            rollback_id: rollbackId,
            reverted_tip: w.git.writeDevelop({}, "human"),
          })
        ).status,
      ).toBe(200);
      await w.drain();
      await w.assertInvariants();
    });

  it("(c) a `reverting` record whose queue item is gone becomes `stuck` on the next tick; it never blocks a new rollback", async () => {
    const w = new World();
    const { rollbackId, itemId } = await rolledBack(w);
    w.storage.data.delete(`queue:${itemId}`); // e.g. a path that finished the item without the record
    w.restart();
    await w.pub.alarm();
    const s = w.state();
    expect(s.rollbacks[rollbackId]!.state).toBe("stuck");
    expect(s.alerts.some((a) => a.kind === "rollback_stuck" && a.detail.includes("orphaned"))).toBe(
      true,
    );
  });

  it("(c) the operator marks a pending rollback stuck; a running one is refused; clear_rollback_hold waits for it", async () => {
    const w = new World();
    const { rollbackId, itemId } = await rolledBack(w);
    const clearBody = {
      channel: "prod",
      rollback_id: rollbackId,
      reverted_tip: w.git.writeDevelop({}, "human"),
    };
    const early = await w.call("clear_rollback_hold", clearBody);
    expect(early.status).toBe(409);
    expect(early.body.error).toBe("rollback_pending");
    const c = await w.call("claim");
    expect((await w.call("mark_rollback_stuck", { rollback_id: rollbackId })).body.error).toBe(
      "rollback_running",
    );
    await w.call("done", { lease_id: c.body.lease_id, outcome: "retry" }); // back to pending
    expect((await w.call("mark_rollback_stuck", { rollback_id: "r-nope" })).status).toBe(404);
    // #795: a pending job still runs, so failing it needs force
    expect((await w.call("mark_rollback_stuck", { rollback_id: rollbackId })).body.error).toBe(
      "force_required",
    );
    const m = await w.call("mark_rollback_stuck", { rollback_id: rollbackId, force: true });
    expect(m.status).toBe(200);
    let s = w.state();
    expect(s.rollbacks[rollbackId]!.state).toBe("stuck");
    expect(s.queue[itemId]!.state).toBe("failed");
    expect((await w.call("mark_rollback_stuck", { rollback_id: rollbackId })).status).toBe(409);
    expect((await w.call("clear_rollback_hold", clearBody)).status).toBe(200);
    s = w.state();
    expect(Object.values(s.holds)).toEqual([]);
  });

  it("a stuck rollback does not block the next rollback (rollback_in_progress only for a pending/leased job)", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("a", "gamma", "g");
    expect(await w.runJob()).toBe("publish:flipped");
    const v1 = w.pointer().version_id!;
    await w.enqueuePublish("b", "delta", "d");
    expect(await w.runJob()).toBe("publish:flipped");
    const rb = await w.call("rollback", { channel: "prod", to_version_id: v1 });
    expect(rb.status).toBe(200);
    const c = await w.call("claim");
    await w.call("done", { lease_id: c.body.lease_id, outcome: "failed" });
    expect(w.state().rollbacks[rb.body.rollback_id as string]!.state).toBe("stuck");
    // an older target is allowed again (not blocked by the stuck record)
    const first = Object.values(w.state().versions).find(
      (v) => v.flip_seq !== null && v.version_id !== v1 && v.request_id === null,
    )!;
    const again = await w.rollbackNamingAll(first.version_id);
    expect(again.status).toBe(200);
  });
});

describe("#793 review: storage writes are atomic and memory follows storage (CX4)", () => {
  for (const sync of [true, false]) {
    it(`${sync ? "transactionSync/kv" : "async transaction"}: a failed write → 500, nothing stored, memory reloaded`, async () => {
      const w = new World({ syncStorage: sync });
      await bootstrap(w);
      const before = new Map(w.storage.data);
      w.storage.control.failWrites = 1;
      const r = await w.enqueuePublish("r1", "gamma", "g");
      expect(r.status).toBe(500);
      expect(r.body.error).toBe("storage_error");
      expect(new Map(w.storage.data)).toEqual(before);
      // memory did not keep the request: the same id is a fresh enqueue, not a merge
      const again = await w.enqueuePublish("r1", "gamma", "g");
      expect(again.status).toBe(200);
      expect(again.body.merged).toBe(false);
      expect(await w.runJob()).toBe("publish:flipped");
      await w.assertInvariants();
    });
  }

  it("a multi-row write (claim: queue + request + timing) is all or nothing", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("r1", "gamma", "g");
    const before = new Map(w.storage.data);
    w.storage.control.failWrites = 1;
    expect((await w.call("claim")).status).toBe(500);
    expect(new Map(w.storage.data)).toEqual(before);
    expect(w.state().requests.r1!.status).toBe("accepted");
    expect(await w.runJob()).toBe("publish:flipped");
  });
});

describe("#793 review: bounded inputs", () => {
  it("request ids are /^[A-Za-z0-9._-]{1,128}$/; payloads are capped; free text is clipped", async () => {
    const w = new World();
    await bootstrap(w);
    for (const id of ["a/b", "x".repeat(129), "white space", "ü"]) {
      const r = await w.enqueuePublish(id, "gamma", "g");
      expect(r.status, id).toBe(400);
      expect(r.body.error).toBe("bad_request_id");
    }
    expect((await w.enqueuePublish("ok-1.A_b", "gamma", "g")).status).toBe(200);
    const big = await w.enqueuePublish(
      "big",
      "gamma",
      "x".repeat(PUBLISHER_LIMITS.maxPayloadJsonChars),
    );
    expect(big.status).toBe(413);
    w.imageCovers = () => false;
    const c = await w.call("claim");
    await w.call("defer", { lease_id: c.body.lease_id, reason: "r".repeat(10_000) });
    const item = w.state().queue[(c.body.item as { item_id: string }).item_id]!;
    expect(item.outcome!.length).toBeLessThanOrEqual(PUBLISHER_LIMITS.maxTextChars + 20);
  });
});

describe("#793 review: retention", () => {
  it("finished requests/timings, old versions and past requeue days are pruned; the pointer version stays", async () => {
    const w = new World();
    await bootstrap(w);
    for (let i = 0; i < 3; i += 1) {
      await w.enqueuePublish(`r${i}`, "gamma", `g${i}`);
      expect(await w.runJob()).toBe("publish:flipped");
    }
    const pointer = w.pointer().version_id!;
    const s0 = w.state();
    expect(Object.keys(s0.requests)).toHaveLength(3);
    w.clock.advance(PUBLISHER_LIMITS.rowRetentionMs + DAY);
    await w.pub.alarm();
    const s = w.state();
    expect(s.requests).toEqual({});
    expect(s.timings).toEqual({});
    expect(s.versions[pointer]).toBeDefined(); // pointer (and the newest flipped) kept
    expect(Object.values(s.queue)).toEqual([]);
    // the next publish still works on the pruned state
    await w.enqueuePublish("after", "delta", "d");
    expect(await w.runJob()).toBe("publish:flipped");
    await w.assertInvariants();
  });

  it("caps: finished requests beyond the cap go oldest first; superseded versions beyond the kept flipped ones go", () => {
    const s: PublisherState = emptyPublisherState();
    const now = Date.UTC(2026, 11, 21);
    const n = PUBLISHER_LIMITS.maxFinishedRequests + 10;
    for (let i = 0; i < n; i += 1) {
      const id = `q${i}`;
      s.requests[id] = {
        request_id: id,
        status: "published",
        failed_at: null,
        published_at: now - (n - i) * 1000,
        published_version_id: null,
      } satisfies RequestRow;
      s.timings[id] = { request_id: id, accepted_at: now, flipped_at: now, attempts: 1 };
    }
    s.requeue[`prod|gamma|2026-11-01`] = 1;
    s.requeue[`prod|gamma|2026-12-21`] = 1;
    prune(s, now);
    expect(Object.keys(s.requests)).toHaveLength(PUBLISHER_LIMITS.maxFinishedRequests);
    expect(s.requests.q0).toBeUndefined();
    expect(s.requests[`q${n - 1}`]).toBeDefined();
    expect(Object.keys(s.timings)).toHaveLength(PUBLISHER_LIMITS.maxFinishedRequests);
    expect(Object.keys(s.requeue)).toEqual(["prod|gamma|2026-12-21"]);
  });
});

describe("#793 review: early refusals and alerts", () => {
  async function registeredWithLedger(w: World, req: string, slug: string) {
    await w.enqueuePublish(req, slug, `${slug}-x`);
    const c = await w.call("claim");
    const lease = c.body.lease_id as string;
    const vid = w.newVersionId();
    const base = w.git.tip("develop");
    expect(
      (
        await w.registerAsJob({
          lease_id: lease,
          version_id: vid,
          base_tip: base,
          will_commit: true,
          themes: [slug],
          gate: passedGate(base, "publish"),
        })
      ).status,
    ).toBe(200);
    const sha = "c".repeat(40);
    expect(
      (
        await w.call("ledger_created", {
          lease_id: lease,
          version_id: vid,
          commit_sha: sha,
          parent_shas: [base],
          commit_tree: GATE_TREE,
        })
      ).status,
    ).toBe(200);
    return { lease, vid, sha };
  }

  it("prepare_commit is refused (409) before any R2 read under a rollback hold, and after the epoch moved", async () => {
    const w = new World();
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("bad", "beta", "beta-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    const { lease, vid } = await registeredWithLedger(w, "x", "gamma");
    const rb = await w.call("rollback", { channel: "prod", to_version_id: vp });
    expect(rb.status).toBe(200);
    const key = `releases/prod/20261221T000000Z-${vid}.json`;
    const reads = w.r2.reads;
    const held = await w.call("prepare_commit", {
      lease_id: lease,
      version_id: vid,
      manifest_key: key,
    });
    expect(held.status).toBe(409);
    expect(held.body.error).toBe("rollback_hold");
    expect(w.r2.reads).toBe(reads);
    // hold gone (stuck + cleared): the epoch moved since the build → still refused
    await w.call("mark_rollback_stuck", { rollback_id: rb.body.rollback_id, force: true });
    await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rb.body.rollback_id,
      reverted_tip: w.git.writeDevelop({}, "human"),
    });
    const moved = await w.call("prepare_commit", {
      lease_id: lease,
      version_id: vid,
      manifest_key: key,
    });
    expect(moved.status).toBe(409);
    expect(moved.body.error).toBe("epoch_mismatch");
    expect(w.r2.reads).toBe(reads);
    expect(w.state().versions[vid]!.state).toBe("built");
  });

  it("a ledger commit found on the ref while its version is still `built` raises ref_before_manifest", async () => {
    const w = new World();
    await bootstrap(w);
    const { vid, sha } = await registeredWithLedger(w, "x", "gamma");
    w.clock.advance(PUBLISHER_LIMITS.leaseMs + 1);
    const c2 = await w.call("claim");
    expect(c2.status).toBe(200);
    const r = await w.call("ref_observed", {
      lease_id: c2.body.lease_id,
      channel: "prod",
      commits: { [sha]: true },
    });
    expect((r.body.commits as Record<string, string>)[sha]).toBe("out_of_order");
    const s = w.state();
    expect(s.versions[vid]!.state).toBe("built");
    expect(s.alerts.some((a) => a.kind === "ref_before_manifest")).toBe(true);
  });

  it("a version an earlier rollback condemned as bad is not a rollback target", async () => {
    const w = new World();
    await bootstrap(w);
    const v0 = w.pointer().version_id!;
    await w.enqueuePublish("a", "gamma", "g");
    expect(await w.runJob()).toBe("publish:flipped");
    const v1 = w.pointer().version_id!;
    await w.enqueuePublish("b", "delta", "d");
    expect(await w.runJob()).toBe("publish:flipped");
    const rb = await w.rollbackNamingAll(v0);
    expect(rb.body.bad_version_ids).toContain(v1);
    await w.call("mark_rollback_stuck", { rollback_id: rb.body.rollback_id, force: true });
    await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rb.body.rollback_id,
      reverted_tip: w.git.writeDevelop({}, "human"),
    });
    const back = await w.call("rollback", { channel: "prod", to_version_id: v1 });
    expect(back.status).toBe(422);
    expect(String(back.body.problems)).toContain("rolled back as bad");
    expect(w.servedNow()!.get(themePath("gamma"))).toBeUndefined();
  });
});
