// #884 §4 and §3 (#878 (b)), design 57 §12 PR8c:
// §4  The DO matches the job kind to the gate verdict's form: publish and
//     rebuild jobs take only `gate.mode = "publish"`, ingest and
//     `retry_rollback` jobs only `"ingest"`, and these jobs always need one.
// §3  `clear_rollback_hold`'s `reverted_tip` is bound to the next build on
//     the channel: until a non-rollback version built from that tip flips
//     (or an `unchanged` at that tip), every non-rollback version built from
//     another tip is refused and alerted. When develop moved on, the operator
//     checks the new tip and calls `rebind_reverted_tip`.
import { describe, expect, it } from "vitest";
import { passedGate, servedOf, themePath, World } from "./harness.js";

type Json = Record<string, unknown>;

async function bootstrap(w: World) {
  await w.enqueueIngest();
  // prod: no diff → no commit; shadow commits every time (D-57-9 ★a)
  expect(await w.runJob()).toMatch(/^ingest:flipped/);
}

async function claimed(w: World): Promise<{ lease: string; kind: string; epoch: number }> {
  const c = await w.call("claim");
  const item = c.body.item as Json | null;
  expect(item, JSON.stringify(c.body)).not.toBeNull();
  return {
    lease: c.body.lease_id as string,
    kind: item!.kind as string,
    epoch: c.body.epoch as number,
  };
}

async function register(w: World, lease: string, gate: unknown, base = w.git.tip("develop")) {
  return w.call("register_version", {
    lease_id: lease,
    version_id: w.newVersionId(),
    base_tip: base,
    will_commit: true,
    themes: [],
    ...(gate === undefined ? {} : { gate }),
  });
}

describe("#884 §4: the DO takes only the gate form of the job kind", () => {
  it("a publish job refuses an ingest-form verdict (and takes the publish form)", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("r1", "gamma", "gamma-1");
    const { lease, kind } = await claimed(w);
    expect(kind).toBe("publish");
    const T = w.git.tip("develop");
    const bad = await register(w, lease, passedGate(T, "ingest"));
    expect([bad.status, bad.body.error]).toEqual([422, "gate_mode_must_be_publish"]);
    const good = await register(w, lease, passedGate(T, "publish"));
    expect(good.status).toBe(200);
  });

  it("a rebuild job refuses an ingest-form verdict", async () => {
    const w = new World();
    await bootstrap(w);
    await w.call("enqueue", { kind: "rebuild", channel: w.channel, payload: { slug: "alpha" } });
    const { lease, kind } = await claimed(w);
    expect(kind).toBe("rebuild");
    const bad = await register(w, lease, passedGate(w.git.tip("develop"), "ingest"));
    expect([bad.status, bad.body.error]).toEqual([422, "gate_mode_must_be_publish"]);
  });

  it("an ingest job refuses a publish-form verdict", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueueIngest();
    const { lease, kind } = await claimed(w);
    expect(kind).toBe("ingest");
    const bad = await register(w, lease, passedGate(w.git.tip("develop"), "publish"));
    expect([bad.status, bad.body.error]).toEqual([422, "gate_mode_must_be_ingest"]);
  });

  it("publish, rebuild and ingest jobs always need a verdict, and a passed one", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueueIngest();
    const { lease } = await claimed(w);
    const none = await register(w, lease, undefined);
    expect([none.status, none.body.error]).toEqual([400, "gate_required"]);
    const failed = await register(
      w,
      lease,
      passedGate(w.git.tip("develop"), "ingest", { verdict: "fail" }),
    );
    expect([failed.status, failed.body.error]).toEqual([422, "gate_not_passed"]);
  });

  it("a handback job needs an ingest-form verdict too (#887 review M2: its version serves T)", async () => {
    const w = new World({ channel: "shadow" });
    await bootstrap(w);
    w.git.writeDevelop({ [themePath("gamma")]: "gamma-ungated" }, "human");
    await w.call("enqueue", {
      kind: "handback",
      channel: w.channel,
      payload: { job: "collect", path: "data/state/seen_ids.json" },
    });
    const { lease, kind } = await claimed(w);
    expect(kind).toBe("handback");
    const none = await register(w, lease, undefined);
    expect([none.status, none.body.error]).toEqual([400, "gate_required"]);
    const T = w.git.tip("develop");
    const pub = await register(w, lease, passedGate(T, "publish"));
    expect([pub.status, pub.body.error]).toEqual([422, "gate_mode_must_be_ingest"]);
    expect((await register(w, lease, passedGate(T, "ingest"))).status).toBe(200);
  });

  it("a stored row without a verdict (registered before #884) never flips", async () => {
    const w = new World();
    await bootstrap(w);
    w.git.writeDevelop({ [themePath("alpha")]: "alpha-2" }, "human");
    await w.enqueueIngest();
    expect(await w.runJob({ crash: "before_flip" })).toBe("ingest:crash-before-flip");
    const s = w.state();
    const item = Object.values(s.queue).find((q) => q.state === "leased")!;
    const v = Object.values(s.versions).find((x) => x.queue_item_id === item.item_id)!;
    const row = { ...(w.storage.data.get(`version:${v.version_id}`) as Json) };
    delete row.gate;
    w.storage.data.set(`version:${v.version_id}`, row);
    w.restart();
    const f = await w.call("flip", {
      lease_id: item.lease_id,
      version_id: v.version_id,
      expected_epoch: w.pointer().epoch,
    });
    expect([f.status, f.body.error]).toEqual([409, "gate_required"]);
  });
});

/**
 * Vp = bootstrap ingest; a bad publish adds gamma; rollback(Vp); its job
 * dies before planning (done(failed)) → stuck with empty held_slugs; a human
 * PR removes gamma (tip H). Returns Vp's data commit (an OLD tip that is not
 * a bad commit) and H.
 */
async function stuckThenHumanRevert(w: World) {
  await bootstrap(w);
  const vp = w.pointer().version_id!;
  const old = w.state().versions[vp]!.data_commit;
  await w.enqueuePublish("add", "gamma", "gamma-bad");
  expect(await w.runJob()).toBe("publish:flipped");
  const rb = await w.call("rollback", { channel: w.channel, to_version_id: vp });
  const rollbackId = rb.body.rollback_id as string;
  const c = await w.call("claim");
  await w.call("done", {
    lease_id: c.body.lease_id,
    outcome: "failed",
    failure: { slug: null, gate: "revert", detail: "runner crashed before planning" },
  });
  expect(w.state().rollbacks[rollbackId]!.state).toBe("stuck");
  const human = w.git.writeDevelop({ [themePath("gamma")]: null }, "human");
  return { vp, old, human, rollbackId };
}

async function clear(w: World, rollbackId: string, tip: string) {
  return w.call("clear_rollback_hold", {
    channel: w.channel,
    rollback_id: rollbackId,
    reverted_tip: tip,
  });
}

describe("#884 §3 (#878 (b)): the reverted_tip is bound to the next build", () => {
  it("an OLD reverted_tip: the next ingest (built from the current tip) is refused and alerted", async () => {
    const w = new World();
    const { vp, old, rollbackId } = await stuckThenHumanRevert(w);
    // the bad version added gamma AFTER `old`; the develop tip now differs from it
    w.git.writeDevelop({ [themePath("alpha")]: "alpha-2" }, "human");
    expect((await clear(w, rollbackId, old)).status).toBe(200);
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:register-base_tip_not_reverted_tip");
    expect(w.pointer().version_id).toBe(vp);
    const a = w.state().alerts.filter((x) => x.kind === "reverted_tip_mismatch");
    expect(a.length).toBeGreaterThan(0);
    expect(a.at(-1)!.detail).toContain(old);
  });

  it("the claim hands the bound tip to non-rollback jobs", async () => {
    const w = new World();
    const { human, rollbackId } = await stuckThenHumanRevert(w);
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    await w.enqueueIngest();
    const c = await w.call("claim");
    expect(c.body.reverted_tip).toBe(human);
  });

  it("built from the reverted_tip: flips, and the binding is used up", async () => {
    const w = new World();
    const { human, rollbackId } = await stuckThenHumanRevert(w);
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    expect(w.state().reverted_tips[w.channel]?.tip).toBe(human);
    w.git.writeDevelop({ [themePath("alpha")]: "alpha-2" }, "human");
    // develop moved on: refused until the operator rebinds to the checked new tip
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:register-base_tip_not_reverted_tip");
    w.clock.advance(16 * 60_000); // the refused job's lease expires
    const tip = w.git.tip("develop");
    const rb = await w.call("rebind_reverted_tip", {
      channel: w.channel,
      rollback_id: rollbackId,
      reverted_tip: tip,
    });
    expect(rb.status, JSON.stringify(rb.body)).toBe(200);
    expect(w.state().alerts.some((x) => x.kind === "reverted_tip_rebound")).toBe(true);
    expect(await w.runJob()).toBe("ingest:flipped");
    expect(w.state().reverted_tips[w.channel]).toBeUndefined();
    expect(w.servedNow()?.has(themePath("gamma"))).toBe(false);
    // later ingests build from any tip again
    w.git.writeDevelop({ [themePath("beta")]: "beta-2" }, "human");
    await w.enqueueIngest();
    expect(await w.runJob()).toMatch(/^ingest:flipped/);
    await w.assertInvariants();
  });

  it("done(unchanged) at another tip is refused; at the reverted_tip it uses the binding up", async () => {
    const w = new World();
    const { human, rollbackId } = await stuckThenHumanRevert(w);
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    await w.enqueueIngest();
    const { lease } = await claimed(w);
    const other = w.state().versions[w.pointer().version_id!]!.data_commit;
    const no = await w.call("done", { lease_id: lease, outcome: "unchanged", tip: other });
    expect([no.status, no.body.error]).toEqual([409, "base_tip_not_reverted_tip"]);
    expect(w.state().cursor[w.channel]).not.toBe(other);
    const yes = await w.call("done", { lease_id: lease, outcome: "unchanged", tip: human });
    expect(yes.status).toBe(200);
    expect(w.state().reverted_tips[w.channel]).toBeUndefined();
  });

  it("a version registered from the bound tip is refused at prepare/flip after a rebind", async () => {
    const w = new World();
    const { human, rollbackId } = await stuckThenHumanRevert(w);
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    await w.enqueueIngest();
    w.between = async (step) => {
      if (step !== "before_flip") return;
      w.between = null;
      // the operator rebinds to a newer checked tip while the job is between steps
      const next = w.git.writeDevelop({ [themePath("beta")]: "beta-2" }, "human");
      const r = await w.call("rebind_reverted_tip", {
        channel: w.channel,
        rollback_id: rollbackId,
        reverted_tip: next,
      });
      expect(r.status).toBe(200);
    };
    expect(await w.runJob()).toBe("ingest:flip-base_tip_not_reverted_tip");
  });

  it("rebind refusals: no binding, another rollback, a bad commit, a bad sha", async () => {
    const w = new World();
    const { human, rollbackId } = await stuckThenHumanRevert(w);
    const none = await w.call("rebind_reverted_tip", {
      channel: w.channel,
      rollback_id: rollbackId,
      reverted_tip: human,
    });
    expect([none.status, none.body.error]).toEqual([409, "no_reverted_tip_binding"]);
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    const other = await w.call("rebind_reverted_tip", {
      channel: w.channel,
      rollback_id: "r-other",
      reverted_tip: human,
    });
    expect([other.status, other.body.error]).toEqual([409, "binding_of_another_rollback"]);
    const badVersion = w.state().rollbacks[rollbackId]!.bad_version_ids[0]!;
    const badCommit = w.state().versions[badVersion]!.data_commit;
    const bad = await w.call("rebind_reverted_tip", {
      channel: w.channel,
      rollback_id: rollbackId,
      reverted_tip: badCommit,
    });
    expect([bad.status, bad.body.error]).toEqual([409, "reverted_tip_is_bad_commit"]);
    const malformed = await w.call("rebind_reverted_tip", {
      channel: w.channel,
      rollback_id: rollbackId,
      reverted_tip: "nope",
    });
    expect([malformed.status, malformed.body.error]).toEqual([400, "bad_reverted_tip"]);
    expect(w.state().reverted_tips[w.channel]?.tip).toBe(human);
  });

  it("clear writes the hold removal and the binding in one transaction (a failed write keeps both)", async () => {
    const w = new World();
    const { human, rollbackId } = await stuckThenHumanRevert(w);
    w.storage.control.failWrites = 1;
    const c = await clear(w, rollbackId, human);
    expect(c.status).toBe(500);
    const s = w.state();
    expect(s.holds[`${w.channel}|*`]).toBeDefined();
    expect(s.reverted_tips[w.channel]).toBeUndefined();
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    w.restart();
    expect(w.state().reverted_tips[w.channel]?.tip).toBe(human);
    expect(w.state().holds[`${w.channel}|*`]).toBeUndefined();
  });

  it("the rollback record a binding names is not pruned", async () => {
    const w = new World();
    const { human, rollbackId } = await stuckThenHumanRevert(w);
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    w.clock.advance(40 * 24 * 3_600_000);
    await w.pub.alarm();
    expect(w.state().rollbacks[rollbackId]).toBeDefined();
  });
});

describe("#887 review: counterexamples found by the Opus review", () => {
  it("H1: a rollback's partial revert resolved on the ref after the clear is never flipped by repair", async () => {
    const w = new World();
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("add", "gamma", "gamma-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    const rb = await w.call("rollback", { channel: w.channel, to_version_id: vp });
    const rid = rb.body.rollback_id as string;
    const c = await w.call("claim");
    const lease = c.body.lease_id as string;
    const epoch = c.body.epoch as number;
    const tc = w.git.tip("develop");
    const vid = w.newVersionId();
    // a partial revert that keeps gamma (held) but restores something else
    const tree = new Map(w.git.tree(tc));
    tree.set(themePath("alpha"), "alpha-partial");
    expect(
      (
        await w.call("register_version", {
          lease_id: lease,
          version_id: vid,
          base_tip: tc,
          will_commit: true,
          themes: ["alpha"],
          gate: passedGate(tc, "ingest"),
        })
      ).status,
    ).toBe(200);
    const xr = w.git.commit([tc], tree, "publisher[bot]");
    await w.call("ledger_created", {
      lease_id: lease,
      version_id: vid,
      commit_sha: xr,
      parent_shas: [tc],
    });
    const key = w.writeManifest(vid, xr, epoch, servedOf(tree));
    expect(
      (await w.call("prepare_commit", { lease_id: lease, version_id: vid, manifest_key: key }))
        .status,
    ).toBe(200);
    w.git.refs.set("develop", xr); // the ref update lands, the answer is lost, the job dies
    w.clock.advance(16 * 60_000);
    expect((await w.call("mark_rollback_stuck", { rollback_id: rid, force: true })).status).toBe(
      200,
    );
    const h = w.git.writeDevelop({ [themePath("gamma")]: null }, "human");
    expect((await clear(w, rid, h)).status).toBe(200);
    await w.enqueueIngest();
    const c2 = await w.call("claim");
    await w.call("ref_observed", {
      lease_id: c2.body.lease_id,
      channel: w.channel,
      commits: { [xr]: true },
    });
    expect(w.state().versions[vid]!.state).toBe("committed");
    w.clock.advance(6 * 60_000); // the ingest build is slow; the repair alarm runs meanwhile
    await w.pub.alarm();
    const s = w.state();
    expect(s.pointer.prod?.version_id).toBe(vp);
    expect(s.versions[vid]!.state).toBe("superseded");
    expect(w.servedNow()?.has(themePath("gamma"))).toBe(false);
    expect(s.reverted_tips.prod?.tip).toBe(h);
  });

  for (const channel of ["shadow", "prod"] as const) {
    it(`M1 ${channel}: the tip a bad INGEST was built from is a bad commit for clear and rebind`, async () => {
      const w = new World({ channel });
      await bootstrap(w);
      const vp = w.pointer().version_id!;
      const tb = w.git.writeDevelop({ [themePath("gamma")]: "gamma-bad" }, "human");
      await w.enqueueIngest();
      expect(await w.runJob()).toMatch(/^ingest:flipped/);
      const rb = await w.call("rollback", { channel: w.channel, to_version_id: vp });
      const rid = rb.body.rollback_id as string;
      const c = await w.call("claim");
      await w.call("done", {
        lease_id: c.body.lease_id,
        outcome: "failed",
        failure: { slug: null, gate: "revert" },
      });
      const cl = await clear(w, rid, tb);
      expect([cl.status, cl.body.error]).toEqual([409, "reverted_tip_is_bad_commit"]);
      const h = w.git.writeDevelop({ [themePath("gamma")]: null }, "human");
      expect((await clear(w, rid, h)).status).toBe(200);
      const re = await w.call("rebind_reverted_tip", {
        channel: w.channel,
        rollback_id: rid,
        reverted_tip: tb,
      });
      expect([re.status, re.body.error]).toEqual([409, "reverted_tip_is_bad_commit"]);
    });
  }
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

describe("#884 §3: DO sequence property — stuck → clear(old or current tip) → develop moves → rebind → ingest", () => {
  it("after a clear, no non-rollback version flips unless built from the tip bound at that moment", async () => {
    const counts = { staleRefused: 0, rebinds: 0, boundFlips: 0, unchanged: 0 };
    for (let seed = 1; seed <= 60; seed += 1) {
      const rand = rng(seed);
      const w = new World();
      const { old, human, rollbackId } = await stuckThenHumanRevert(w);
      const extra = Math.floor(rand() * 3);
      for (let i = 0; i < extra; i += 1) {
        w.git.writeDevelop({ [themePath("alpha")]: `alpha-h${i}` }, "human");
      }
      const candidates = [old, human, w.git.tip("develop")];
      const pick = candidates[Math.floor(rand() * candidates.length)]!;
      expect((await clear(w, rollbackId, pick)).status, `seed ${seed}`).toBe(200);
      let bound: string | null = pick;
      const flippedBefore = new Set(
        Object.values(w.state().versions)
          .filter((v) => v.flipped_at !== null)
          .map((v) => v.version_id),
      );
      for (let step = 0; step < 8; step += 1) {
        const x = rand();
        if (x < 0.25) {
          w.git.writeDevelop({ [themePath("beta")]: `beta-s${seed}-${step}` }, "human");
        } else if (x < 0.45 && bound !== null) {
          const tip = w.git.tip("develop");
          const r = await w.call("rebind_reverted_tip", {
            channel: w.channel,
            rollback_id: rollbackId,
            reverted_tip: tip,
          });
          expect(r.status, `seed ${seed}`).toBe(200);
          bound = tip;
          counts.rebinds += 1;
        } else {
          await w.enqueueIngest();
          const out = await w.runJob();
          if (out.endsWith("base_tip_not_reverted_tip")) counts.staleRefused += 1;
          if (out === "ingest:unchanged") counts.unchanged += 1;
          w.clock.advance(16 * 60_000);
        }
        const s = w.state();
        // every non-rollback version that flipped since the clear …
        const newly = Object.values(s.versions).filter(
          (v) => v.flipped_at !== null && !flippedBefore.has(v.version_id) && v.kind !== "rollback",
        );
        for (const v of newly) {
          if (bound !== null) {
            // … while a binding stood, was built from exactly the bound tip
            expect(v.base_tip, `seed ${seed} ${v.version_id}`).toBe(bound);
            counts.boundFlips += 1;
          }
          flippedBefore.add(v.version_id);
        }
        if (s.reverted_tips[w.channel] === undefined) bound = null;
        else expect(s.reverted_tips[w.channel]!.tip).toBe(bound);
        // the file the bad version added is never served again
        expect(w.servedNow()?.has(themePath("gamma")), `seed ${seed}`).toBe(false);
        await w.assertInvariants();
      }
      // served bytes always come from the pointer's data commit
      const p = w.state().versions[w.pointer().version_id!]!;
      expect(servedOf(w.git.tree(p.data_commit)).has(themePath("gamma"))).toBe(false);
    }
    expect(counts.staleRefused).toBeGreaterThan(0);
    expect(counts.rebinds).toBeGreaterThan(0);
    expect(counts.boundFlips).toBeGreaterThan(0);
  });
});
