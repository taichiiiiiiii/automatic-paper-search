// #886 review (Opus FAIL at 7f48b5a6), fixes ported from #887:
//  H1  repair never flips a rollback version, nor a version not built from
//      the channel's bound `reverted_tip`, nor one without a passed verdict
//      of its job's form (a committed partial revert resolved on the ref after
//      the clear would otherwise serve a held theme again);
//  M1  the tip a bad ingest/rebuild was built from is a bad commit (both
//      channels: on shadow T is a develop commit, not the data commit);
//  L1  the binding is used up inside applyFlip, so a repair flip uses it up;
//  L2  the binding is checked at ledger_created and prepare_commit as well;
//  one binding per channel (`revtip` row) that a new clear overwrites; the
//  claim hands it to non-rollback jobs.
import { describe, expect, it } from "vitest";
import { fakeTreeId, passedGate, servedOf, themePath, World } from "./harness.js";

type Json = Record<string, unknown>;

async function bootstrap(w: World) {
  await w.enqueueIngest();
  expect(await w.runJob()).toMatch(/^ingest:flipped/);
}

async function clear(w: World, rollbackId: string, tip: string) {
  return w.call("clear_rollback_hold", {
    channel: w.channel,
    rollback_id: rollbackId,
    reverted_tip: tip,
  });
}

/**
 * Vp = bootstrap ingest; a bad publish adds gamma; rollback(Vp); its job dies
 * before planning (done(failed)) → stuck with empty held_slugs; a human PR
 * removes gamma (tip `human`). `old` = Vp's data commit (not a bad commit).
 */
async function stuckThenHumanRevert(w: World, opts: { earlier?: boolean } = {}) {
  await bootstrap(w);
  if (opts.earlier) {
    // a good version before Vp, so a later rollback has a target (V0 < Vp)
    w.git.writeDevelop({ [themePath("alpha")]: "alpha-pre" }, "human");
    await w.enqueueIngest();
    expect(await w.runJob()).toMatch(/^ingest:flipped/);
  }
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

/** An ingest version registered by hand from `base` (bound verdict), with its lease. */
async function registerIngest(w: World, base: string) {
  await w.enqueueIngest();
  const c = await w.call("claim");
  expect(c.body.item, JSON.stringify(c.body)).not.toBeNull();
  const lease = c.body.lease_id as string;
  const epoch = c.body.epoch as number;
  const tree = new Map(w.git.tree(base));
  const files = servedOf(tree);
  const vid = w.newVersionId();
  const reg = await w.registerAsJob({
    lease_id: lease,
    version_id: vid,
    base_tip: base,
    will_commit: true,
    themes: [],
    gate: passedGate(base, "ingest", w.gateBinding(base, files)),
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(200);
  return { lease, epoch, vid, tree, files };
}

describe("#886 review H1: repair never flips what the lease would refuse", () => {
  it("H1: a rollback's partial revert resolved on the ref after the clear is never flipped by repair", async () => {
    // #1067 (D-57-40): a partial Vr exists only on shadow (a prod Vr serves a published version).
    const w = new World({ channel: "shadow" });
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
    const binding = w.gateBinding(tc, servedOf(tree));
    const reg = await w.registerAsJob({
      lease_id: lease,
      version_id: vid,
      base_tip: tc,
      will_commit: true,
      themes: ["alpha"],
      gate: passedGate(tc, "ingest", binding),
    });
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    const parents = [w.git.tip("cf/shadow"), tc];
    const xr = w.git.commit(parents, tree, "publisher[bot]");
    const led = await w.call("ledger_created", {
      lease_id: lease,
      version_id: vid,
      commit_sha: xr,
      parent_shas: parents,
      commit_tree: fakeTreeId(tree),
    });
    expect(led.status, JSON.stringify(led.body)).toBe(200);
    const key = w.writeManifest(vid, xr, epoch, servedOf(tree));
    const prep = await w.call("prepare_commit", {
      lease_id: lease,
      version_id: vid,
      manifest_key: key,
    });
    expect(prep.status, JSON.stringify(prep.body)).toBe(200);
    w.git.refs.set("cf/shadow", xr); // the ref update lands, the answer is lost, the job dies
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
    expect(s.pointer[w.channel]?.version_id).toBe(vp);
    expect(s.versions[vid]!.state).toBe("superseded");
    expect(w.servedNow()?.has(themePath("gamma"))).toBe(false);
    expect(s.reverted_tips[w.channel]?.tip).toBe(h);
  });

  it("repair refuses a committed version not built from the bound tip (bound after it committed)", async () => {
    // shadow commits every build (D-57-9 ★a), so an ingest leaves a committed version
    const w = new World({ channel: "shadow" });
    const { vp, rollbackId } = await stuckThenHumanRevert(w);
    // the checked tip also changes beta (so the ingest builds a new version)
    const human = w.git.writeDevelop({ [themePath("beta")]: "beta-checked" }, "human");
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    // an ingest from the bound tip commits, then the operator rebinds to a newer tip
    await w.enqueueIngest();
    expect(await w.runJob({ crash: "before_flip" })).toBe("ingest:crash-before-flip");
    const next = w.git.writeDevelop({ [themePath("beta")]: "beta-2" }, "human");
    const rebind = await clear(w, rollbackId, next);
    expect(rebind.status, JSON.stringify(rebind.body)).toBe(200);
    w.clock.advance(16 * 60_000);
    await w.pub.alarm();
    const s = w.state();
    expect(w.pointer().version_id).toBe(vp);
    expect(s.reverted_tips.shadow?.tip).toBe(next);
    const built = Object.values(s.versions).filter((v) => v.base_tip === human);
    expect(built.map((v) => v.state)).toEqual(["superseded"]);
  });
});

describe("#886 review M1: a bad ingest's tip is a bad commit", () => {
  for (const channel of ["shadow", "prod"] as const) {
    it(`M1 ${channel}: the tip a bad INGEST was built from is refused by clear and by re-binding`, async () => {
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
      const re = await clear(w, rid, tb);
      expect([re.status, re.body.error]).toEqual([409, "reverted_tip_is_bad_commit"]);
      expect(w.state().reverted_tips[channel]?.tip).toBe(h);
    });
  }
});

describe("#886 review L1/L2 and the per-channel binding", () => {
  it("the claim hands the bound tip to non-rollback jobs", async () => {
    const w = new World();
    const { human, rollbackId } = await stuckThenHumanRevert(w);
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    await w.enqueueIngest();
    const c = await w.call("claim");
    expect(c.body.reverted_tip).toBe(human);
  });

  it("L1: a repair flip of a version from the bound tip uses the binding up", async () => {
    const w = new World({ channel: "shadow" });
    const { rollbackId } = await stuckThenHumanRevert(w);
    const human = w.git.writeDevelop({ [themePath("beta")]: "beta-checked" }, "human");
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    await w.enqueueIngest();
    expect(await w.runJob({ crash: "before_flip" })).toBe("ingest:crash-before-flip");
    w.clock.advance(16 * 60_000);
    await w.pub.alarm(); // repair flips the committed version built from `human`
    const s = w.state();
    const p = s.versions[w.pointer().version_id!]!;
    expect([p.kind, p.base_tip]).toEqual(["ingest", human]);
    expect(s.reverted_tips.shadow).toBeUndefined();
    // later ingests build from any tip again
    w.git.writeDevelop({ [themePath("beta")]: "beta-2" }, "human");
    await w.enqueueIngest();
    expect(await w.runJob()).toMatch(/^ingest:flipped/);
    await w.assertInvariants();
  });

  it("L2: a version registered from the bound tip is refused at ledger_created after a rebind", async () => {
    const w = new World();
    const { human, rollbackId } = await stuckThenHumanRevert(w);
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    const { lease, vid, tree } = await registerIngest(w, human);
    const next = w.git.writeDevelop({ [themePath("beta")]: "beta-2" }, "human");
    expect((await clear(w, rollbackId, next)).status).toBe(200);
    const x = w.git.commit([human], tree, "publisher[bot]");
    const led = await w.call("ledger_created", {
      lease_id: lease,
      version_id: vid,
      commit_sha: x,
      parent_shas: [human],
      commit_tree: fakeTreeId(tree),
    });
    expect([led.status, led.body.error]).toEqual([409, "tip_not_reverted_tip"]);
  });

  it("L2: … and at prepare_commit, and at flip", async () => {
    const w = new World();
    const { vp, human, rollbackId } = await stuckThenHumanRevert(w);
    expect((await clear(w, rollbackId, human)).status).toBe(200);
    const { lease, epoch, vid, tree, files } = await registerIngest(w, human);
    const x = w.git.commit([human], tree, "publisher[bot]");
    const led = await w.call("ledger_created", {
      lease_id: lease,
      version_id: vid,
      commit_sha: x,
      parent_shas: [human],
      commit_tree: fakeTreeId(tree),
    });
    expect(led.status, JSON.stringify(led.body)).toBe(200);
    const next = w.git.writeDevelop({ [themePath("beta")]: "beta-2" }, "human");
    expect((await clear(w, rollbackId, next)).status).toBe(200);
    const key = w.writeManifest(vid, x, epoch, files);
    const prep = await w.call("prepare_commit", {
      lease_id: lease,
      version_id: vid,
      manifest_key: key,
    });
    expect([prep.status, prep.body.error]).toEqual([409, "tip_not_reverted_tip"]);
    // a whole job: rebinding between ref update and flip refuses the flip
    w.clock.advance(16 * 60_000);
    await w.pub.alarm();
    w.git.refs.set("develop", next);
    w.between = async (step) => {
      if (step !== "before_flip") return;
      w.between = null;
      const newer = w.git.writeDevelop({ [themePath("beta")]: "beta-3" }, "human");
      expect((await clear(w, rollbackId, newer)).status).toBe(200);
    };
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:flip-tip_not_reverted_tip");
    expect(w.pointer().version_id).toBe(vp);
  });

  it("one binding per channel: a later rollback's clear overwrites the earlier binding", async () => {
    const w = new World();
    await bootstrap(w);
    const v0 = w.pointer().version_id!;
    w.git.writeDevelop({ [themePath("alpha")]: "alpha-0" }, "human");
    const { old, rollbackId } = await stuckThenHumanRevert(w);
    // a stale tip: every build is refused, so the binding stands …
    expect((await clear(w, rollbackId, old)).status).toBe(200);
    // … when a second rollback (to an earlier version) goes stuck on the channel
    const rb2 = await w.call("rollback", { channel: w.channel, to_version_id: v0 });
    expect(rb2.status, JSON.stringify(rb2.body)).toBe(200);
    const r2 = rb2.body.rollback_id as string;
    const c = await w.call("claim");
    expect((c.body.item as Json).kind).toBe("rollback");
    await w.call("done", {
      lease_id: c.body.lease_id,
      outcome: "failed",
      failure: { slug: null, gate: "revert" },
    });
    const t2 = w.git.writeDevelop({ [themePath("beta")]: "beta-2" }, "human");
    expect((await clear(w, r2, t2)).status).toBe(200);
    const b = w.state().reverted_tips.prod!;
    expect([b.rollback_id, b.tip]).toEqual([r2, t2]);
    expect([...w.storage.data.keys()].filter((k) => k.startsWith("revtip:"))).toEqual([
      "revtip:prod",
    ]);
    // the earlier rollback no longer re-binds
    const first = await clear(w, rollbackId, t2);
    expect([first.status, first.body.error]).toEqual([409, "no_rollback_hold"]);
    await w.enqueueIngest();
    expect(await w.runJob()).toMatch(/^ingest:flipped/);
    expect(w.state().reverted_tips.prod).toBeUndefined();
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

describe("#886 review: a stored row without a verdict (registered before #884) never flips", () => {
  async function committedIngest(w: World) {
    await bootstrap(w);
    w.git.writeDevelop({ [themePath("alpha")]: "alpha-2" }, "human");
    await w.enqueueIngest();
    expect(await w.runJob({ crash: "before_flip" })).toBe("ingest:crash-before-flip");
    const s = w.state();
    const item = Object.values(s.queue).find((q) => q.state === "leased")!;
    const v = Object.values(s.versions).find((x) => x.queue_item_id === item.item_id)!;
    expect(v.state).toBe("committed");
    return { item, v };
  }
  function stripGate(w: World, versionId: string, how: "gate" | "files") {
    const row = { ...(w.storage.data.get(`version:${versionId}`) as Json) };
    if (how === "gate") delete row.gate;
    else row.gate = { ...(row.gate as Json), files_sha256: null };
    w.storage.data.set(`version:${versionId}`, row);
    w.restart();
  }

  it("not by its own job's flip", async () => {
    const w = new World({ channel: "shadow" });
    const { item, v } = await committedIngest(w);
    stripGate(w, v.version_id, "gate");
    const f = await w.call("flip", {
      lease_id: item.lease_id,
      version_id: v.version_id,
      expected_epoch: w.pointer().epoch,
    });
    expect([f.status, f.body.error]).toEqual([409, "gate_required"]);
  });

  for (const how of ["gate", "files"] as const) {
    it(`not by repair (${how === "gate" ? "no verdict" : "a verdict without files_sha256"})`, async () => {
      const w = new World({ channel: "shadow" });
      const { v } = await committedIngest(w);
      const before = w.pointer().version_id;
      stripGate(w, v.version_id, how);
      w.clock.advance(16 * 60_000);
      await w.pub.alarm();
      const s = w.state();
      expect(w.pointer().version_id).toBe(before);
      expect(s.versions[v.version_id]!.state).toBe("superseded");
    });
  }

  it("control: the same committed version WITH its verdict is flipped by repair", async () => {
    const w = new World({ channel: "shadow" });
    const { v } = await committedIngest(w);
    w.clock.advance(16 * 60_000);
    await w.pub.alarm();
    expect(w.pointer().version_id).toBe(v.version_id);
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

describe("#884 §3: DO sequence property — stuck → clear(old or current tip) → develop moves → rebind → rollback while bound → ingest", () => {
  it("after a clear, no non-rollback version flips unless built from the tip bound at that moment", async () => {
    const counts = {
      staleRefused: 0,
      rebinds: 0,
      boundFlips: 0,
      unchanged: 0,
      rollbacksWhileBound: 0,
    };
    for (let seed = 1; seed <= 60; seed += 1) {
      const rand = rng(seed);
      const w = new World();
      const { old, human, rollbackId } = await stuckThenHumanRevert(w, { earlier: seed % 2 === 0 });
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
        } else if (x < 0.55 && x >= 0.45 && bound !== null) {
          // #886 re-review M-new: a rollback starts while the binding stands
          const s0 = w.state();
          const flipped = Object.values(s0.versions)
            .filter((v) => v.channel === w.channel && v.flipped_at !== null)
            .sort((a, b) => (b.flip_seq ?? 0) - (a.flip_seq ?? 0));
          // never a version a rollback named bad (the gamma publish)
          const named = new Set(Object.values(s0.rollbacks).flatMap((r) => r.bad_version_ids));
          const target = flipped.find(
            (v) => v.version_id !== w.pointer().version_id && !named.has(v.version_id),
          );
          if (target) {
            const rb = await w.call("rollback", {
              channel: w.channel,
              to_version_id: target.version_id,
            });
            if (rb.status === 200) {
              counts.rollbacksWhileBound += 1;
              const s1 = w.state();
              // the binding is dropped (with an alert) the moment the rollback starts …
              expect(s1.reverted_tips[w.channel], `seed ${seed}`).toBeUndefined();
              expect(
                s1.alerts.some((a) => a.kind === "reverted_tip_dropped"),
                `seed ${seed}`,
              ).toBe(true);
              const was = bound;
              bound = null;
              await w.drain();
              // … stays dropped after the rollback ends, and the old rollback
              // cannot re-bind its tip (nothing left to re-bind)
              expect(w.state().reverted_tips[w.channel], `seed ${seed}`).toBeUndefined();
              const again = await clear(w, rollbackId, was);
              expect(again.status, `seed ${seed}`).not.toBe(200);
              expect(w.state().reverted_tips[w.channel], `seed ${seed}`).toBeUndefined();
            } else {
              expect(w.state().reverted_tips[w.channel]?.tip, `seed ${seed}`).toBe(bound);
            }
          }
        } else if (x < 0.45 && bound !== null) {
          // the operator re-checks the current tip and clears again (re-binds)
          const tip = w.git.tip("develop");
          const r = await clear(w, rollbackId, tip);
          expect(r.status, `seed ${seed} ${JSON.stringify(r.body)}`).toBe(200);
          bound = tip;
          counts.rebinds += 1;
        } else {
          await w.enqueueIngest();
          const out = await w.runJob();
          if (out.endsWith("tip_not_reverted_tip")) counts.staleRefused += 1;
          if (out === "ingest:unchanged") counts.unchanged += 1;
          w.clock.advance(16 * 60_000);
          await w.pub.alarm(); // repair runs too (L1/H1: it must obey the binding)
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
        else expect(s.reverted_tips[w.channel]!.tip, `seed ${seed}`).toBe(bound);
        // the file the bad version added is never served again
        expect(w.servedNow()?.has(themePath("gamma")), `seed ${seed}`).toBe(false);
        await w.assertInvariants();
      }
      const p = w.state().versions[w.pointer().version_id!]!;
      expect(servedOf(w.git.tree(p.data_commit)).has(themePath("gamma"))).toBe(false);
    }
    expect(counts.staleRefused).toBeGreaterThan(0);
    expect(counts.rebinds).toBeGreaterThan(0);
    expect(counts.boundFlips).toBeGreaterThan(0);
    expect(counts.rollbacksWhileBound).toBeGreaterThan(0);
  });
});
