// #886 re-review (Opus FAIL at dac11c75) M-new: a reverted_tip binding
// (`revtip:<channel>`) survived a later rollback R2 that succeeded. It then
// forced the next builds onto a tip R2 named bad (a1 = Vp's base_tip),
// refused HEAD builds, and a re-bind under R1 checked only R1's bad commits,
// so a1 was accepted. Fix: rollback() drops the channel's binding (alert
// `reverted_tip_dropped`); clear/re-bind check the bad commits of every kept
// rollback record on the channel (defence in depth for stored state).
import { describe, expect, it } from "vitest";
import { type Channel, clearRollbackHold, ROLLBACK_HOLD } from "../../src/publisher/rules.js";
import { themePath, World } from "./harness.js";

const rollbackHoldKey = (channel: Channel) => `${channel}|${ROLLBACK_HOLD}`;

/**
 * V0 (bootstrap) → V1 ingest of a beta change from tip a1 → bad publish of
 * gamma → R1 = rollback(V1) dies before planning (stuck) → the operator binds
 * a1 (V1's own tip, which serves Vp = V1's bytes).
 */
async function boundUnderR1(w: World) {
  await w.enqueueIngest();
  expect(await w.runJob()).toMatch(/^ingest:flipped/);
  const v0 = w.pointer().version_id!;
  const a1 = w.git.writeDevelop({ [themePath("beta")]: "beta-bad" }, "human");
  await w.enqueueIngest();
  expect(await w.runJob()).toMatch(/^ingest:flipped/);
  const v1 = w.pointer().version_id!;
  expect(w.state().versions[v1]!.base_tip).toBe(a1);
  await w.enqueuePublish("add", "gamma", "gamma-bad");
  expect(await w.runJob()).toBe("publish:flipped");
  const rb = await w.call("rollback", { channel: w.channel, to_version_id: v1 });
  const r1 = rb.body.rollback_id as string;
  const c = await w.call("claim");
  await w.call("done", {
    lease_id: c.body.lease_id,
    outcome: "failed",
    failure: { slug: null, gate: "revert" },
  });
  expect(w.state().rollbacks[r1]!.state).toBe("stuck");
  const cl = await w.call("clear_rollback_hold", {
    channel: w.channel,
    rollback_id: r1,
    reverted_tip: a1,
  });
  expect(cl.status, JSON.stringify(cl.body)).toBe(200);
  expect(w.state().reverted_tips[w.channel]?.tip).toBe(a1);
  return { v0, v1, a1, r1 };
}

describe("#886 re-review M-new: a binding never survives a later rollback", () => {
  for (const channel of ["prod", "shadow"] as const) {
    it(`[${channel}] rollback() drops the standing binding with an alert; R2's success leaves none`, async () => {
      const w = new World({ channel });
      const { v0, a1, r1 } = await boundUnderR1(w);
      // V1 is found bad too: roll back to V0 (R2 names V1, so a1 is bad).
      const rb2 = await w.call("rollback", { channel: w.channel, to_version_id: v0 });
      expect(rb2.status, JSON.stringify(rb2.body)).toBe(200);
      const r2 = rb2.body.rollback_id as string;
      let s = w.state();
      expect(s.reverted_tips[w.channel]).toBeUndefined();
      const dropped = s.alerts.filter((a) => a.kind === "reverted_tip_dropped");
      expect(dropped).toHaveLength(1);
      expect(dropped[0]!.detail).toContain(r1);
      expect(dropped[0]!.detail).toContain(r2);
      // the new hold takes over
      expect(s.holds[rollbackHoldKey(w.channel)]?.rollback_id).toBe(r2);
      for (let i = 0; i < 4; i += 1) await w.runJob();
      s = w.state();
      expect(s.rollbacks[r2]!.state).toBe("done");
      expect(s.reverted_tips[w.channel]).toBeUndefined();
      // a re-bind under R1 has nothing to re-bind (and a1 is R2-bad anyway)
      const rebind = await w.call("clear_rollback_hold", {
        channel: w.channel,
        rollback_id: r1,
        reverted_tip: a1,
      });
      expect(rebind.status).toBe(409);
      expect(w.state().reverted_tips[w.channel]).toBeUndefined();
      // the next build is not forced onto a1: the claim hands no tip and an
      // ingest from HEAD is not refused as tip_not_reverted_tip
      w.git.writeDevelop({ [themePath("alpha")]: "alpha-later" }, "human");
      w.clock.advance(60 * 60_000);
      await w.enqueueIngest();
      const c = await w.call("claim");
      expect(c.body.item).not.toBeNull();
      expect(c.body.reverted_tip).toBeNull();
      await w.call("done", { lease_id: c.body.lease_id, outcome: "retry" });
      w.clock.advance(60 * 60_000);
      const out = await w.drain();
      expect(out.some((x) => x.endsWith("tip_not_reverted_tip"))).toBe(false);
      expect(w.state().versions[w.pointer().version_id!]!.base_tip).not.toBe(a1);
      await w.assertInvariants();
    });
  }

  it("a refused rollback request keeps the binding (only a started rollback drops it)", async () => {
    const w = new World();
    const { a1 } = await boundUnderR1(w);
    const bad = await w.call("rollback", { channel: w.channel, to_version_id: "v-missing" });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(w.state().reverted_tips[w.channel]?.tip).toBe(a1);
    expect(w.state().alerts.some((a) => a.kind === "reverted_tip_dropped")).toBe(false);
  });
});

describe("#886 re-review: clear/re-bind check every kept rollback record of the channel", () => {
  /** The state after R2 ran, as a pre-fix DO would have stored it (binding under R1 at a1). */
  async function storedPreFix() {
    const w = new World();
    const { v0, a1, r1 } = await boundUnderR1(w);
    const rb2 = await w.call("rollback", { channel: w.channel, to_version_id: v0 });
    const r2 = rb2.body.rollback_id as string;
    for (let i = 0; i < 4; i += 1) await w.runJob();
    const s = w.state();
    expect(s.rollbacks[r2]!.state).toBe("done");
    const ctx = { now: w.clock.now, newId: () => "x1", channels: [w.channel] as const };
    return { w, s, ctx, a1, r1, r2 };
  }

  it("re-bind under R1 refuses a tip only R2 named bad", async () => {
    const { w, s, ctx, a1, r1 } = await storedPreFix();
    s.reverted_tips[w.channel] = { rollback_id: r1, tip: "f".repeat(40), since: ctx.now };
    const res = clearRollbackHold(s, ctx, {
      channel: w.channel,
      rollback_id: r1,
      reverted_tip: a1,
    });
    expect(res.status).toBe(409);
    expect((res.body as { error?: string }).error).toBe("reverted_tip_is_bad_commit");
    expect(s.reverted_tips[w.channel]!.tip).toBe("f".repeat(40));
  });

  it("clear of R1's hold refuses a tip only another kept record (R2) named bad", async () => {
    const { w, s, ctx, a1, r1 } = await storedPreFix();
    s.holds[rollbackHoldKey(w.channel)] = {
      channel: w.channel,
      slug: ROLLBACK_HOLD,
      reason: "rollback",
      version_id: s.rollbacks[r1]!.to_version_id,
      created_at: ctx.now,
      rollback_id: r1,
      alerted_at: null,
    };
    const res = clearRollbackHold(s, ctx, {
      channel: w.channel,
      rollback_id: r1,
      reverted_tip: a1,
    });
    expect(res.status).toBe(409);
    expect((res.body as { error?: string }).error).toBe("reverted_tip_is_bad_commit");
    expect(s.holds[rollbackHoldKey(w.channel)]).toBeDefined();
  });
});
