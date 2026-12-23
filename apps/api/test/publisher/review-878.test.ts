// #878 (from the #877 re-review): two pre-existing gaps in clearing a
// rollback's hold, fixed before PUBLISHER_ENABLED is ever turned on.
// (a) A rollback that ends stuck without ever planning (done(failed), lease
//     exhaustion, operator mark, orphan reconcile) has empty held_slugs, so a
//     bare `confirm_ref_reverted` cleared the hold and the next ingest served
//     the files the bad version added again. The clear now always needs a
//     checked `reverted_tip`.
// (c) A slug-scoped rollback must refuse `held_slugs` outside its slug.
// (b) — binding the clear to the next build's tip — is #884's (review-884.test.ts).
import { describe, expect, it } from "vitest";
import { themePath, World } from "./harness.js";

async function stuckWithoutPlan(w: World) {
  await w.enqueueIngest();
  expect(await w.runJob()).toBe("ingest:flipped-no-commit");
  const vp = w.pointer().version_id!;
  await w.enqueuePublish("add", "gamma", "gamma-bad");
  expect(await w.runJob()).toBe("publish:flipped");
  const rb = await w.call("rollback", { channel: w.channel, to_version_id: vp });
  const rollbackId = rb.body.rollback_id as string;
  return { vp, rollbackId };
}

describe("#878 (a) clear_rollback_hold always needs a checked tip", () => {
  it("done(failed) → stuck with empty held_slugs: confirm_ref_reverted alone is refused", async () => {
    const w = new World();
    const { rollbackId } = await stuckWithoutPlan(w);
    const c = await w.call("claim");
    const f = await w.call("done", {
      lease_id: c.body.lease_id,
      outcome: "failed",
      failure: { slug: null, gate: "revert", detail: "runner crashed before planning" },
    });
    expect(f.status).toBe(200);
    const r = w.state().rollbacks[rollbackId]!;
    expect(r.state).toBe("stuck");
    expect(r.held_slugs ?? []).toEqual([]);
    const bare = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      confirm_ref_reverted: true,
    });
    expect([bare.status, bare.body.error]).toEqual([409, "reverted_tip_required"]);
    expect(w.state().holds[`${w.channel}|*`]).toBeDefined();
    // the next ingest stays stopped: the bad file is not served again
    await w.enqueueIngest();
    expect((await w.call("claim")).body.reason).toBe("empty");
    // a human PR removes gamma; the operator names that checked tip
    const human = w.git.writeDevelop({ [themePath("gamma")]: null }, "human");
    const ok = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      reverted_tip: human,
    });
    expect(ok.status).toBe(200);
    expect(w.state().holds[`${w.channel}|*`]).toBeUndefined();
    await w.assertInvariants();
  });

  it("operator-marked stuck (no plan ever ran): confirm_ref_reverted alone is refused", async () => {
    const w = new World();
    const { rollbackId } = await stuckWithoutPlan(w);
    const st = await w.call("mark_rollback_stuck", { rollback_id: rollbackId, force: true });
    expect(st.status).toBe(200);
    const bare = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      confirm_ref_reverted: true,
    });
    expect([bare.status, bare.body.error]).toEqual([409, "reverted_tip_required"]);
    expect(w.state().holds[`${w.channel}|*`]).toBeDefined();
    await w.assertInvariants();
  });

  it("orphan reconcile → stuck: confirm_ref_reverted alone is refused, a checked tip clears", async () => {
    const w = new World();
    const { rollbackId } = await stuckWithoutPlan(w);
    const itemId = w.state().rollbacks[rollbackId]!.queue_item_id;
    w.storage.data.delete(`queue:${itemId}`); // the job vanished without settling the record
    w.restart();
    await w.pub.alarm();
    const r = w.state().rollbacks[rollbackId]!;
    expect(r.state).toBe("stuck");
    expect(r.held_slugs ?? []).toEqual([]);
    await expectTipRequiredThenClear(w, rollbackId);
  });

  it("lease exhaustion → stuck: confirm_ref_reverted alone is refused, a checked tip clears", async () => {
    const w = new World();
    const { rollbackId } = await stuckWithoutPlan(w);
    for (let i = 0; i < 3; i += 1) {
      const c = await w.call("claim");
      expect(c.body.lease_id).toBeTruthy();
      w.clock.advance(16 * 60_000); // past the 15-min lease
      await w.pub.alarm();
    }
    const s = w.state();
    const r = s.rollbacks[rollbackId]!;
    expect(r.state).toBe("stuck");
    expect(s.queue[r.queue_item_id]?.outcome).toMatch(/attempts exhausted/);
    expect(r.held_slugs ?? []).toEqual([]);
    await expectTipRequiredThenClear(w, rollbackId);
  });
});

async function expectTipRequiredThenClear(w: World, rollbackId: string) {
  const bare = await w.call("clear_rollback_hold", {
    channel: w.channel,
    rollback_id: rollbackId,
    confirm_ref_reverted: true,
  });
  expect([bare.status, bare.body.error]).toEqual([409, "reverted_tip_required"]);
  expect(w.state().holds[`${w.channel}|*`]).toBeDefined();
  const human = w.git.writeDevelop({ [themePath("gamma")]: null }, "human");
  const ok = await w.call("clear_rollback_hold", {
    channel: w.channel,
    rollback_id: rollbackId,
    reverted_tip: human,
    confirm_ref_reverted: true,
  });
  expect(ok.status).toBe(200);
  expect(w.state().holds[`${w.channel}|*`]).toBeUndefined();
  await w.assertInvariants();
}

describe("#878 (c) a slug-scoped rollback holds only its own slug", () => {
  it("done(held) naming another theme is refused; its own slug is accepted", async () => {
    const w = new World();
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:flipped-no-commit");
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("add", "gamma", "gamma-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    const rb = await w.call("rollback", { channel: w.channel, to_version_id: vp, slug: "gamma" });
    expect(rb.status).toBe(200);
    const rollbackId = rb.body.rollback_id as string;
    const c = await w.call("claim");
    for (const bad of [["alpha"], ["alpha", "gamma"]]) {
      const x = await w.call("done", {
        lease_id: c.body.lease_id,
        outcome: "held",
        held_slugs: bad,
      });
      expect([x.status, x.body.error], JSON.stringify(bad)).toEqual([
        409,
        "held_slug_outside_rollback",
      ]);
      expect(w.state().rollbacks[rollbackId]!.state).toBe("reverting");
    }
    const d = await w.call("done", {
      lease_id: c.body.lease_id,
      outcome: "held",
      held_slugs: ["gamma"],
    });
    expect(d.body).toMatchObject({ rollback: "held", held_slugs: ["gamma"] });
    await w.assertInvariants();
  });

  it("done(stuck) naming another theme in held_slugs is refused too", async () => {
    const w = new World();
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:flipped-no-commit");
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("add", "gamma", "gamma-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    const rb = await w.call("rollback", { channel: w.channel, to_version_id: vp, slug: "gamma" });
    const rollbackId = rb.body.rollback_id as string;
    const c = await w.call("claim");
    const refused = [
      { path: themePath("gamma"), reason: "audited theme changed since the target" },
    ];
    const x = await w.call("done", {
      lease_id: c.body.lease_id,
      outcome: "stuck",
      refused,
      held_slugs: ["alpha"],
    });
    expect([x.status, x.body.error]).toEqual([409, "held_slug_outside_rollback"]);
    expect(w.state().rollbacks[rollbackId]!.state).toBe("reverting");
    const y = await w.call("done", {
      lease_id: c.body.lease_id,
      outcome: "stuck",
      refused,
      held_slugs: ["gamma"],
    });
    expect(y.status).toBe(200);
    expect(w.state().rollbacks[rollbackId]).toMatchObject({
      state: "stuck",
      held_slugs: ["gamma"],
    });
    await w.assertInvariants();
  });
});
