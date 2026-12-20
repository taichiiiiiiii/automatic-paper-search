// #805 (from the #804 review): a stuck rollback that once held themes is
// cleared only with a checked `reverted_tip`, never a bare confirmation.
import { describe, expect, it } from "vitest";
import { themePath, World } from "./harness.js";

describe("#805 clear_rollback_hold after a held rollback", () => {
  it("held → retried → stuck: confirm_ref_reverted alone is refused; a checked tip clears", async () => {
    const w = new World();
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:flipped-no-commit");
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("add", "gamma", "gamma-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    const rb = await w.call("rollback", { channel: w.channel, to_version_id: vp });
    const rollbackId = rb.body.rollback_id as string;
    // the revert job can restore nothing (gamma was added): held
    const c = await w.call("claim");
    const d = await w.call("done", {
      lease_id: c.body.lease_id,
      outcome: "held",
      held_slugs: ["gamma"],
    });
    expect(d.body).toMatchObject({ rollback: "held", held_slugs: ["gamma"] });
    // the operator retries, then gives up on the retry job: stuck, held_slugs kept
    expect((await w.call("retry_rollback", { rollback_id: rollbackId })).status).toBe(200);
    const st = await w.call("mark_rollback_stuck", { rollback_id: rollbackId, force: true });
    expect(st.status).toBe(200);
    expect(w.state().rollbacks[rollbackId]).toMatchObject({
      state: "stuck",
      held_slugs: ["gamma"],
    });
    const bare = await w.call("clear_rollback_hold", {
      channel: w.channel,
      rollback_id: rollbackId,
      confirm_ref_reverted: true,
    });
    expect([bare.status, bare.body.error]).toEqual([409, "reverted_tip_required"]);
    expect(w.state().holds[`${w.channel}|*`]).toBeDefined();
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
});
