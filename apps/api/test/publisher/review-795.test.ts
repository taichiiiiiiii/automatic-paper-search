// #795: the #793 re-review suggestions before the flag is switched on
// (recorded on #782): clear_rollback_hold names the rollback and carries an
// explicit confirmation; mark_rollback_stuck on a pending job needs force;
// prepare_commit / rollback refuse when the version changed during the R2
// read; a failed SQLite write reloads memory synchronously; alarm()
// re-arms first; retention keeps held stuck rollbacks and published
// requests' versions; field types are 400, never 500.

import { describe, expect, it } from "vitest";
import {
  emptyPublisherState,
  PUBLISHER_LIMITS,
  type PublisherState,
  prune,
  type VersionRow,
} from "../../src/publisher/rules.js";
import { themePath, World } from "./harness.js";

const DAY = 24 * 3_600_000;

async function bootstrap(w: World) {
  await w.enqueueIngest();
  expect(await w.runJob()).toBe("ingest:flipped-no-commit");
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

/** In-memory state of the live DO instance (to simulate an interleaved write). */
const memory = (w: World) => (w.pub as unknown as { state: PublisherState }).state;

describe("#795 clear_rollback_hold: rollback_id + explicit confirmation, recorded in the alert", () => {
  it("refuses without rollback_id or confirmation; the cleared alert names the rollback and the checked tip", async () => {
    const w = new World();
    const { rollbackId } = await rolledBack(w);
    expect(
      (await w.call("mark_rollback_stuck", { rollback_id: rollbackId, force: true })).status,
    ).toBe(200);
    const tip = w.git.tip("develop");
    const cases: [Record<string, unknown>, number, string][] = [
      [{ channel: "prod" }, 400, "rollback_id_required"],
      [
        { channel: "prod", rollback_id: 7, confirm_ref_reverted: true },
        400,
        "rollback_id_required",
      ],
      [{ channel: "prod", rollback_id: rollbackId }, 400, "confirmation_required"],
      [
        { channel: "prod", rollback_id: rollbackId, confirm_ref_reverted: false },
        400,
        "confirmation_required",
      ],
      [
        { channel: "prod", rollback_id: rollbackId, confirm_ref_reverted: "yes" },
        400,
        "bad_confirm_ref_reverted",
      ],
      [{ channel: "prod", rollback_id: rollbackId, reverted_tip: "abc" }, 400, "bad_reverted_tip"],
      [{ channel: "prod", rollback_id: "r-nope", reverted_tip: tip }, 404, "unknown_rollback"],
    ];
    for (const [body, status, error] of cases) {
      const r = await w.call("clear_rollback_hold", body);
      expect([r.status, r.body.error], JSON.stringify(body)).toEqual([status, error]);
    }
    expect(Object.keys(w.state().holds)).toEqual(["prod|*"]);
    // #802: the develop tip here IS the bad publish's commit — not a reverted tip.
    const bad = await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      reverted_tip: tip,
    });
    expect([bad.status, bad.body.error]).toEqual([409, "reverted_tip_is_bad_commit"]);
    const reverted = w.git.writeDevelop({ [themePath("beta")]: "beta-1" }, "human");
    const ok = await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      reverted_tip: reverted,
    });
    expect(ok.status).toBe(200);
    const s = w.state();
    expect(s.holds).toEqual({});
    const cleared = s.alerts.filter((a) => a.kind === "rollback_hold_cleared");
    expect(cleared).toHaveLength(1);
    expect(cleared[0]!.detail).toContain(rollbackId);
    expect(cleared[0]!.detail).toContain(`reverted_tip=${reverted}`);
  });

  it("#878 (a): confirm_ref_reverted: true alone no longer clears (a checked tip is required)", async () => {
    const w = new World();
    const { rollbackId } = await rolledBack(w);
    await w.call("mark_rollback_stuck", { rollback_id: rollbackId, force: true });
    const bare = await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      confirm_ref_reverted: true,
    });
    expect([bare.status, bare.body.error]).toEqual([409, "reverted_tip_required"]);
    expect(w.state().alerts.some((x) => x.kind === "rollback_hold_cleared")).toBe(false);
    // both together are accepted; the checked tip is what the alert records
    const tip = w.git.writeDevelop({}, "human");
    const ok = await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      reverted_tip: tip,
      confirm_ref_reverted: true,
    });
    expect(ok.status).toBe(200);
    const a = w.state().alerts.find((x) => x.kind === "rollback_hold_cleared")!;
    expect(a.detail).toContain(`${rollbackId} reverted_tip=${tip}`);
  });

  it("a rollback that is not the stuck owner of the hold is refused", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("a", "gamma", "g");
    expect(await w.runJob()).toBe("publish:flipped");
    const v1 = w.pointer().version_id!;
    await w.enqueuePublish("b", "delta", "d");
    expect(await w.runJob()).toBe("publish:flipped");
    const first = await w.call("rollback", { channel: "prod", to_version_id: v1 });
    const firstId = first.body.rollback_id as string;
    await w.call("mark_rollback_stuck", { rollback_id: firstId, force: true });
    // a second rollback (older target) takes over the hold
    const v0 = Object.values(w.state().versions).find(
      (v) => v.flip_seq !== null && v.request_id === null,
    )!.version_id;
    const second = await w.call("rollback", { channel: "prod", to_version_id: v0 });
    expect(second.status).toBe(200);
    const secondId = second.body.rollback_id as string;
    await w.call("mark_rollback_stuck", { rollback_id: secondId, force: true });
    const wrong = await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: firstId,
      reverted_tip: w.git.writeDevelop({}, "human"),
    });
    expect([wrong.status, wrong.body.error]).toEqual([409, "hold_of_another_rollback"]);
    const right = await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: secondId,
      reverted_tip: w.git.writeDevelop({}, "human"),
    });
    expect(right.status).toBe(200);
  });
});

describe("#795 mark_rollback_stuck: a pending job needs force", () => {
  it("pending → 409 force_required (record and job untouched); force: true marks it", async () => {
    const w = new World();
    const { rollbackId, itemId } = await rolledBack(w);
    for (const force of [undefined, false, "yes", 1]) {
      const r = await w.call("mark_rollback_stuck", { rollback_id: rollbackId, force });
      expect([r.status, r.body.error], String(force)).toEqual([409, "force_required"]);
    }
    let s = w.state();
    expect(s.rollbacks[rollbackId]!.state).toBe("reverting");
    expect(s.queue[itemId]!.state).toBe("pending");
    const m = await w.call("mark_rollback_stuck", { rollback_id: rollbackId, force: true });
    expect(m.status).toBe(200);
    s = w.state();
    expect(s.rollbacks[rollbackId]!.state).toBe("stuck");
    expect(s.queue[itemId]!.state).toBe("failed");
  });

  it("an expired (not running) lease counts as pending: force is required", async () => {
    const w = new World();
    const { rollbackId } = await rolledBack(w);
    await w.call("claim");
    w.clock.advance(PUBLISHER_LIMITS.leaseMs + 1);
    const r = await w.call("mark_rollback_stuck", { rollback_id: rollbackId });
    expect(r.body.error).toBe("force_required");
  });

  it("an orphaned record (job gone) needs no force", async () => {
    const w = new World();
    const { rollbackId, itemId } = await rolledBack(w);
    w.storage.data.delete(`queue:${itemId}`);
    w.restart();
    const m = await w.call("mark_rollback_stuck", { rollback_id: rollbackId });
    expect(m.status).toBe(200);
    expect(w.state().rollbacks[rollbackId]!.state).toBe("stuck");
  });
});

describe("#795 prepare_commit / rollback: the version used before the await must be unchanged after it", () => {
  for (const field of ["data_commit", "build_epoch"] as const) {
    it(`prepare_commit: ${field} changed during the manifest read → 409 version_changed`, async () => {
      const w = new World();
      await bootstrap(w);
      await w.enqueuePublish("x", "gamma", "g");
      let fired = false;
      w.r2.onRead = async () => {
        if (fired) return;
        fired = true;
        const s = memory(w);
        const v = Object.values(s.versions).find((r) => r.state === "built")!;
        if (field === "data_commit") v.data_commit = "f".repeat(40);
        else {
          // keep the epoch check satisfied: only the CAS on the observed row can catch it
          v.build_epoch += 1;
          s.pointer.prod!.epoch += 1;
        }
      };
      expect(await w.runJob()).toBe("publish:prepare-version_changed");
      expect(fired).toBe(true);
      const built = Object.values(w.state().versions).filter((v) => v.request_id === "x");
      expect(built.every((v) => v.manifest_key === null)).toBe(true);
    });
  }

  it("rollback: the target's data_commit changed during the manifest read → 409 target_changed (pointer and holds untouched)", async () => {
    const w = new World();
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("bad", "beta", "beta-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    const before = w.pointer();
    w.r2.onRead = async () => {
      w.r2.onRead = null;
      memory(w).versions[vp]!.data_commit = "e".repeat(40);
    };
    const rb = await w.call("rollback", { channel: "prod", to_version_id: vp });
    expect([rb.status, rb.body.error]).toEqual([409, "target_changed"]);
    expect(w.pointer()).toEqual(before);
    expect(w.state().holds).toEqual({});
  });
});

describe("#795 persist(): a failed SQLite write reloads memory synchronously (kv.list)", () => {
  it("does not await storage.list(): memory equals storage before the 500 is returned", async () => {
    const w = new World({ syncStorage: true });
    await bootstrap(w);
    const storage = w.storage.state.storage as unknown as { list: () => Promise<unknown> };
    storage.list = async () => {
      throw new Error("the async list must not be used on SQLite");
    };
    w.storage.control.failWrites = 1;
    const r = await w.enqueuePublish("r1", "gamma", "g");
    expect([r.status, r.body.error]).toEqual([500, "storage_error"]);
    expect(memory(w).requests.r1).toBeUndefined();
    const again = await w.enqueuePublish("r1", "gamma", "g");
    expect(again.status).toBe(200);
    expect(again.body.merged).toBe(false);
  });
});

describe("#795 alarm(): the next alarm is set first", () => {
  it("a throwing persist inside alarm() still leaves the next alarm armed", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("r1", "gamma", "g");
    await w.call("claim");
    w.clock.advance(PUBLISHER_LIMITS.leaseMs + 1); // tick() will change the expired lease
    w.storage.control.failWrites = 1;
    await expect(w.pub.alarm()).rejects.toThrow("injected storage failure");
    expect(w.storage.alarmAt()).toBe(w.clock.now + PUBLISHER_LIMITS.repairIntervalMs);
  });
});

describe("#795 retention", () => {
  it("a stuck rollback record is kept while its channel's '*' hold stands and its tip binding is unused (#878 (b)), pruned after", async () => {
    const w = new World();
    const { rollbackId } = await rolledBack(w);
    await w.call("mark_rollback_stuck", { rollback_id: rollbackId, force: true });
    w.clock.advance(PUBLISHER_LIMITS.rowRetentionMs + DAY);
    await w.pub.alarm();
    expect(w.state().rollbacks[rollbackId]?.state).toBe("stuck");
    // the operator can still name it
    const c = await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rollbackId,
      reverted_tip: w.git.writeDevelop({}, "human"),
    });
    expect(c.status).toBe(200);
    await w.pub.alarm();
    // #878 (b): kept until a build from the checked tip flipped (the binding names it)
    expect(w.state().reverted_tips.prod?.rollback_id).toBe(rollbackId);
    expect(w.state().rollbacks[rollbackId]?.state).toBe("stuck");
    await w.enqueueIngest();
    expect(await w.runJob()).toMatch(/^ingest:(flipped|unchanged)/);
    expect(w.state().reverted_tips.prod).toBeUndefined();
    await w.pub.alarm();
    expect(w.state().rollbacks[rollbackId]).toBeUndefined();
  });

  it("a version a kept published request points to is not pruned", () => {
    const s = emptyPublisherState();
    const now = Date.UTC(2026, 11, 21);
    const v: VersionRow = {
      version_id: "v-20261101T000000Z-000001",
      channel: "prod",
      kind: "publish",
      state: "superseded",
      base_tip: "a".repeat(40),
      data_commit: "a".repeat(40),
      publisher_commit: null,
      build_epoch: 1,
      queue_item_id: "q-gone",
      lease_id: "l-gone",
      request_id: "r1",
      manifest_key: null,
      themes: [],
      will_commit: false,
      created_at: now - PUBLISHER_LIMITS.rowRetentionMs - DAY,
      committed_at: null,
      flipped_at: null,
      flip_seq: null,
      built_seq: 1,
    };
    s.versions[v.version_id] = v;
    s.requests.r1 = {
      request_id: "r1",
      status: "published",
      failed_at: null,
      published_at: now - 1000,
      published_version_id: v.version_id,
    };
    prune(s, now);
    expect(s.requests.r1).toBeDefined();
    expect(s.versions[v.version_id]).toBeDefined();
    // once the request itself ages out, the version goes too
    prune(s, now + PUBLISHER_LIMITS.rowRetentionMs + DAY);
    expect(s.requests.r1).toBeUndefined();
    expect(s.versions[v.version_id]).toBeUndefined();
  });
});

describe("#795 field types: 400, never a 500", () => {
  it("rollback: slug, bad_version_ids, to_version_id, channel", async () => {
    const w = new World();
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("bad", "beta", "beta-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    const cases: [Record<string, unknown>, string][] = [
      [{ slug: 123 }, "bad_slug"],
      [{ slug: ["beta"] }, "bad_slug"],
      [{ bad_version_ids: "v-x" }, "bad_version_ids"],
      [{ bad_version_ids: { 0: "v" } }, "bad_version_ids"],
      [{ bad_version_ids: [1] }, "bad_version_ids"],
      [{ to_version_id: 5 }, "bad_to_version_id"],
      [{ channel: "nope" }, "channel_not_allowed"],
    ];
    for (const [extra, error] of cases) {
      const r = await w.call("rollback", { channel: "prod", to_version_id: vp, ...extra });
      expect([r.status, r.body.error], JSON.stringify(extra)).toEqual([400, error]);
    }
    const s = w.state();
    expect(Object.keys(s.pointer)).toEqual(["prod"]); // no row for the bad channel
    expect(s.rollbacks).toEqual({});
    expect(s.holds).toEqual({});
  });

  it("exclude_theme: version_id must be a known version id of the channel (or absent)", async () => {
    const w = new World();
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("x", "gamma", "g");
    const c = await w.call("claim");
    const lease = c.body.lease_id;
    const cases: [unknown, number, string][] = [
      [42, 400, "bad_version_id"],
      [{ id: vp }, 400, "bad_version_id"],
      ["not-a-version", 400, "bad_version_id"],
      ["v-20261221T000000Z-0000ff", 404, "unknown_version"],
    ];
    for (const [versionId, status, error] of cases) {
      const r = await w.call("exclude_theme", {
        lease_id: lease,
        slug: "beta",
        reason: "G1",
        version_id: versionId,
      });
      expect([r.status, r.body.error], JSON.stringify(versionId)).toEqual([status, error]);
    }
    expect(w.state().holds).toEqual({});
    const ok = await w.call("exclude_theme", {
      lease_id: lease,
      slug: "beta",
      reason: "G1",
      version_id: vp,
    });
    expect(ok.status).toBe(200);
    expect(w.state().holds["prod|beta"]!.version_id).toBe(vp);
  });
});
