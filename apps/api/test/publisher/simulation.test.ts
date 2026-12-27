// design 57 §11 — the Publisher simulation: the real Publisher DO (pure
// rules + shell) driven by a §5.1 Workflow against a fake GitHub, a fake R2
// and a fake Container on one virtual clock (test/publisher/harness.ts).
// Every I1–I12 row that belongs to PR4 and the auto-repair/rollback cases
// (1)–(8) are here; I2's real-CLI half is PR2's, I9 is workflow tests (PR3).

import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { describe, expect, it } from "vitest";
import { checkVersionManifest } from "../../src/publisher/manifest-check.js";
import {
  classifyDrift,
  type HandoffState,
  stateHandoff,
  writers,
} from "../../src/publisher/plans.js";
import { PUBLISHER_LIMITS } from "../../src/publisher/rules.js";
import {
  CONFIG_BREAK,
  diffPaths,
  MANIFEST_PATH,
  sameTree,
  servedOf,
  TABLE_PATH,
  themePath,
  World,
} from "./harness.js";

const MIN = 60_000;

/** Deterministic PRNG (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function bootstrap(w: World) {
  await w.enqueueIngest();
  expect(await w.runJob()).toBe("ingest:flipped-no-commit");
  await w.assertInvariants();
}

describe("I1 never stuck: random GitHub writers, 200 publishes, ingests, crashes", () => {
  it("every job ends done or failed (with an alert); R2 stays on a valid version throughout", async () => {
    const w = new World();
    await bootstrap(w);
    const rand = rng(718);
    let n = 0;
    // GitHub writers: 0–30 commits per virtual hour, at random points of a job.
    w.between = () => {
      if (rand() < 0.15) {
        n += 1;
        const slug = ["alpha", "beta", "gamma"][Math.floor(rand() * 3)]!;
        w.git.writeDevelop({ [themePath(slug)]: `${slug}-gh-${n}` });
      }
    };
    const crashes = [
      "after_register",
      "after_ledger",
      "after_manifest",
      "after_ref",
      "before_flip",
      "lost_ref_response",
    ] as const;
    for (let i = 0; i < 200; i += 1) {
      await w.enqueuePublish(`req-${i}`, `topic-${i % 37}`, `body-${i}`);
      if (i % 5 === 0) await w.enqueueIngest();
      const crash = rand() < 0.1 ? crashes[Math.floor(rand() * crashes.length)] : undefined;
      await w.runJob(crash ? { crash } : {});
      w.clock.advance(Math.floor(rand() * 4 * MIN));
      if (crash) {
        w.clock.advance(PUBLISHER_LIMITS.leaseMs);
        await w.pub.alarm();
      }
      await w.assertInvariants();
    }
    w.between = null;
    await w.enqueueIngest();
    await w.drain(2000);
    await w.assertInvariants();
    const s = w.state();
    const items = Object.values(s.queue);
    expect(items.every((q) => q.state === "done" || q.state === "failed")).toBe(true);
    const failed = items.filter((q) => q.state === "failed");
    for (const q of failed) {
      expect(
        s.alerts.some(
          (a) =>
            a.detail.includes(q.item_id) ||
            (q.request_id !== null && a.detail.includes(q.request_id)),
        ),
      ).toBe(true);
    }
    // Every publish request ends published or failed — none is left building.
    const statuses = Object.values(s.requests).map((r) => r.status);
    expect(statuses.every((x) => x === "published" || x === "failed")).toBe(true);
    expect(statuses.filter((x) => x === "published").length).toBeGreaterThan(150);
    // §5.1 step 9 before step 10 (N1): every ref update follows its version's manifest.
    const refs = w.trace.filter((t) => t.startsWith("ref:"));
    expect(refs.length).toBeGreaterThan(100);
    for (const r of refs) {
      const vid = r.slice(4);
      expect(w.trace.indexOf(`manifest:${vid}`)).toBeGreaterThanOrEqual(0);
      expect(w.trace.indexOf(`manifest:${vid}`)).toBeLessThan(w.trace.indexOf(r));
    }
    // I3: develop's served bytes == what R2 serves, after the final ingest.
    expect(sameTree(w.servedNow()!, servedOf(w.git.tree(w.git.tip("develop"))))).toBe(true);
  }, 60_000);

  it("a lease that expired is fenced: the old Workflow's writes are 409 (I1, §4.2)", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("r1", "gamma", "g-1");
    const first = await w.call("claim");
    const oldLease = first.body.lease_id as string;
    w.clock.advance(PUBLISHER_LIMITS.leaseMs + 1);
    const second = await w.call("claim");
    expect(second.body.lease_id).not.toBe(oldLease);
    for (const op of ["extend", "register_version", "flip", "done"]) {
      const r = await w.call(op, {
        lease_id: oldLease,
        version_id: "v-20261221T000000Z-000001",
        base_tip: "a".repeat(40),
        outcome: "done",
        expected_epoch: 1,
      });
      expect(r.status, op).toBe(409);
      expect(r.body.error).toBe("stale_lease");
    }
    // Only one lease at a time.
    expect((await w.call("claim")).body.reason).toBe("busy");
  });

  it("after 3 expired leases the job fails with an alert and R2 keeps the previous version", async () => {
    const w = new World();
    await bootstrap(w);
    const before = w.pointer();
    await w.enqueuePublish("r1", "gamma", "g-1");
    for (let i = 0; i < 3; i += 1) {
      expect(await w.runJob({ crash: "after_register" })).toBe("publish:crash-after-register");
      w.clock.advance(PUBLISHER_LIMITS.leaseMs + 1);
      await w.pub.alarm();
    }
    const s = w.state();
    expect(Object.values(s.queue).find((q) => q.kind === "publish")!.state).toBe("failed");
    expect(s.requests.r1!.status).toBe("failed");
    expect(s.alerts.some((a) => a.kind === "job_failed")).toBe(true);
    expect(w.pointer()).toEqual(before);
    await w.assertInvariants();
  });
});

describe("I2 commits terminate", () => {
  it("ingesting the same tip twice: the second run commits nothing and flips nothing", async () => {
    const w = new World();
    await bootstrap(w);
    w.git.writeDevelop({ [themePath("alpha")]: "alpha-2" });
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:flipped-no-commit");
    const p1 = w.pointer();
    const commits = w.git.commits.size;
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:unchanged");
    expect(w.pointer()).toEqual(p1);
    expect(w.git.commits.size).toBe(commits);
  });

  it("the ingest after a Publisher commit X finds nothing to do (no commit loop)", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("r1", "gamma", "g-1");
    expect(await w.runJob()).toBe("publish:flipped");
    const commits = w.git.commits.size;
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:unchanged");
    expect(w.git.commits.size).toBe(commits);
    // §5.4: the cursor is X (stage 4/5: X's parent is the tip it was built from).
    expect(w.state().cursor.prod).toBe(w.git.tip("develop"));
  });

  it("a publish whose freeze time is in the future is refused (§3.4), the request fails with an alert", async () => {
    const w = new World();
    await bootstrap(w);
    const future = new Date(w.clock.now + PUBLISHER_LIMITS.clockSkewMs + 1000).toISOString();
    const r = await w.enqueuePublish("r-future", "gamma", "g", future);
    expect(r.status).toBe(422);
    expect(w.state().requests["r-future"]!.status).toBe("failed");
    expect(w.state().alerts.some((a) => a.kind === "future_event_time")).toBe(true);
  });
});

describe("I3 (a) tip and aggregates agree whatever the order", () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`seed ${seed}: publishes and GitHub commits interleaved; final R2 == develop's served bytes`, async () => {
      const w = new World();
      await bootstrap(w);
      const rand = rng(seed);
      let k = 0;
      w.between = (step) => {
        if (rand() < 0.4) {
          k += 1;
          if (rand() < 0.3) {
            // an aggregate-only GitHub change (e.g. theme-feeds' manifest) also forces a rebuild
            w.git.writeDevelop({ [MANIFEST_PATH]: `{"stale":${k}}` });
          } else if (rand() < 0.5) {
            w.git.writeDevelop({ "apps/pipeline/src/x.ts": `code-${k}` }); // not effective → rebase only
          } else {
            w.git.writeDevelop({ [themePath(`gh-${k % 3}`)]: `gh-${k}-${step}` });
          }
        }
      };
      for (let i = 0; i < 12; i += 1) await w.enqueuePublish(`r${i}`, `pub-${i % 4}`, `p-${i}`);
      await w.drain();
      w.between = null;
      await w.enqueueIngest();
      await w.drain();
      await w.assertInvariants();
      const tip = w.git.tree(w.git.tip("develop"));
      expect(sameTree(w.servedNow()!, servedOf(tip))).toBe(true);
      // Aggregates rebuilt from scratch: listing every theme on the tip.
      const themes = (JSON.parse(tip.get(MANIFEST_PATH)!) as { themes: string[] }).themes;
      for (let i = 0; i < 4; i += 1) expect(themes).toContain(`pub-${i}`);
    });
  }
});

describe("I4 (c) same-theme conflict terminates", () => {
  it("Publisher wins S, S is requeued once a day, beyond that an alert; other themes keep flowing", async () => {
    const w = new World();
    await bootstrap(w);
    const rounds = 6;
    for (let i = 0; i < rounds; i += 1) {
      // Publisher publishes S while GitHub changes S *and* another theme in between.
      w.between = (step) => {
        if (step === "after_manifest") {
          w.git.writeDevelop({ [themePath("s")]: `s-gh-${i}`, [themePath("other")]: `other-${i}` });
          w.between = null;
        }
      };
      await w.enqueuePublish(`r${i}`, "s", `s-pub-${i}`);
      await w.runJob();
      // the conflict: the next ingest sees GitHub's S on the tip while S is held → excluded
      await w.call("enqueue", { kind: "ingest", channel: "prod" });
      const c = await w.call("claim");
      if (c.body.item) {
        await w.call("exclude_theme", { lease_id: c.body.lease_id, slug: "s", reason: "conflict" });
        await w.call("done", { lease_id: c.body.lease_id, outcome: "retry" });
      }
      await w.drain();
      w.clock.advance(3 * 3_600_000);
    }
    const s = w.state();
    const requeueKeys = Object.entries(s.requeue).filter(([k]) => k.startsWith("prod|s|"));
    for (const [, count] of requeueKeys) expect(count).toBeLessThanOrEqual(1);
    expect(s.alerts.some((a) => a.kind === "requeue_limit")).toBe(true);
    // The other theme's GitHub changes were all ingested.
    expect(w.servedNow()!.get(themePath("other"))).toBe(`other-${rounds - 1}`);
    // Finite: the queue is empty.
    expect(Object.values(s.queue).every((q) => q.state === "done" || q.state === "failed")).toBe(
      true,
    );
    await w.assertInvariants();
  });
});

describe("I5 a theme's gate failure takes out only that theme", () => {
  it("3 themes ingested, 1 fails: 2 published, 1 held + requeued, the cursor moves", async () => {
    const w = new World();
    await bootstrap(w);
    const tip = w.git.writeDevelop({
      [themePath("t1")]: "t1",
      [themePath("t2")]: "BAD t2",
      [themePath("t3")]: "t3",
    });
    await w.enqueueIngest();
    const out = await w.runJob();
    expect(out).toBe("ingest:flipped");
    const served = w.servedNow()!;
    expect(served.get(themePath("t1"))).toBe("t1");
    expect(served.get(themePath("t3"))).toBe("t3");
    expect(served.has(themePath("t2"))).toBe(false);
    const s = w.state();
    expect(Object.values(s.holds).map((h) => h.slug)).toEqual(["t2"]);
    expect(
      Object.values(s.queue).some(
        (q) => q.kind === "rebuild" && q.payload.slug === "t2" && q.state === "pending",
      ),
    ).toBe(true);
    // the cursor moved past the tip (the version's commit X has tip as parent)
    const x = s.cursor.prod!;
    expect(w.git.commits.get(x)!.parents).toEqual([tip]);
    await w.assertInvariants();
  });

  it("the requeued rebuild of S builds S from the tip (not its own hold) and releases the hold once S passes", async () => {
    const w = new World();
    await bootstrap(w);
    w.git.writeDevelop({ [themePath("t2")]: "BAD t2" });
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:flipped");
    expect(Object.values(w.state().holds).map((h) => h.slug)).toEqual(["t2"]);
    w.git.writeDevelop({ [themePath("t2")]: "t2 fixed" });
    await w.drain();
    expect(Object.values(w.state().holds)).toEqual([]);
    expect(w.servedNow()!.get(themePath("t2"))).toBe("t2 fixed");
    await w.assertInvariants();
  });

  it("an audited theme's ingest failure is NOT excluded — it is unattributable (I6, G4)", async () => {
    const w = new World();
    await bootstrap(w);
    w.git.writeDevelop({ [themePath("flash-attention")]: "BAD fa" });
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:failed-audited");
    const s = w.state();
    expect(s.unattributable.prod).not.toBeNull();
    expect(Object.values(s.holds)).toEqual([]);
  });
});

describe("I6 (d) unattributable failure", () => {
  it("cursor stays, one alert, publishes wait (then fail after 30 min); a fixed commit resumes", async () => {
    const w = new World();
    await bootstrap(w);
    const cursor = w.state().cursor.prod;
    w.git.writeDevelop({ [CONFIG_BREAK]: "broken" });
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:failed-unattributable");
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:failed-unattributable");
    let s = w.state();
    expect(s.cursor.prod).toBe(cursor);
    expect(s.alerts.filter((a) => a.kind === "unattributable_gate_failure")).toHaveLength(1);
    await w.enqueuePublish("waits", "gamma", "g");
    expect(await w.runJob()).toBe("idle:empty");
    w.clock.advance(PUBLISHER_LIMITS.unattributablePublishWaitMs);
    await w.pub.alarm();
    expect(w.state().requests.waits!.status).toBe("failed");
    // fix lands → ingest passes → publishes flow again
    w.git.writeDevelop({ [CONFIG_BREAK]: "ok" });
    await w.enqueueIngest();
    await w.enqueuePublish("after-fix", "gamma", "g2");
    await w.drain();
    s = w.state();
    expect(s.unattributable.prod).toBeNull();
    expect(s.requests["after-fix"]!.status).toBe("published");
    await w.assertInvariants();
  });
});

describe("I7 config from T, code from the image", () => {
  it("publish and ingest on the same T build the same aggregate bytes", async () => {
    const a = new World();
    const b = new World();
    await bootstrap(a);
    await bootstrap(b);
    const at = "2026-12-20T00:00:00Z";
    await a.enqueuePublish("r", "gamma", "g", at);
    await a.drain();
    b.git.writeDevelop({ [themePath("gamma")]: "g" });
    await b.enqueueIngest();
    await b.drain();
    for (const p of [MANIFEST_PATH, TABLE_PATH])
      expect(a.servedNow()!.get(p)).toBe(b.servedNow()!.get(p));
  });

  it("code drift: the job waits (not an attempt) and fails with an alert after 30 min", async () => {
    const w = new World();
    await bootstrap(w);
    w.imageCovers = () => false;
    await w.enqueuePublish("r", "gamma", "g");
    for (let t = 0; t <= 31; t += 1) {
      await w.runJob();
      w.clock.advance(MIN);
    }
    const s = w.state();
    expect(s.requests.r!.status).toBe("failed");
    expect(s.alerts.some((a) => a.kind === "code_drift_timeout")).toBe(true);
  });

  it("code drift shorter than 30 min: the publish goes through once the image covers T", async () => {
    const w = new World();
    await bootstrap(w);
    let covered = false;
    w.imageCovers = () => covered;
    await w.enqueuePublish("r", "gamma", "g");
    expect(await w.runJob()).toBe("publish:deferred");
    w.clock.advance(10 * MIN);
    covered = true;
    expect(await w.runJob()).toBe("publish:flipped");
    expect(
      w.state().queue[
        Object.keys(w.state().queue).find((k) => w.state().queue[k]!.kind === "publish")!
      ]!.attempts,
    ).toBe(1);
  });
});

describe("I8 (e) deletions and renames", () => {
  it("a candidate that drops a file of its theme fails G2 for that theme", async () => {
    const w = new World({ initialThemes: { alpha: "a" } });
    w.git.writeDevelop({ [themePath("alpha", "extra.json")]: "x" });
    await bootstrap(w);
    // publish alpha with only lineage.json → extra.json would be deleted
    expect((await w.enqueuePublish("r", "alpha", "a2")).status).toBe(200);
    expect(await w.runJob()).toBe("publish:failed-theme");
    expect(w.state().requests.r!.status).toBe("failed");
  });

  it("a human PR's delete and rename are ingested: gone from the version; conference changes do not move it", async () => {
    const w = new World();
    await bootstrap(w);
    const before = w.servedNow()!;
    w.git.writeDevelop(
      { [themePath("beta")]: null, [themePath("beta-renamed")]: "beta-1" },
      "human",
    );
    await w.enqueueIngest();
    await w.drain();
    const after = w.servedNow()!;
    expect(after.has(themePath("beta"))).toBe(false);
    expect(after.get(themePath("beta-renamed"))).toBe("beta-1");
    expect(diffPaths(before, after)).toContain(themePath("beta"));
    const p = w.pointer();
    w.git.writeDevelop({ [`${SERVED_REPO_PREFIX}cvpr-2026/lineage.json`]: "conf-2" });
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:unchanged");
    expect(w.pointer()).toEqual(p);
  });
});

describe("I10 (f) data/state hand-over", () => {
  it("one writer at every step, and the bytes survive the hand-over and the hand-back", () => {
    let h: HandoffState = {
      github_flag_on: true,
      github_running: 1,
      cloudflare_flag_on: false,
      git_bytes: "seen-1",
      r2_bytes: null,
    };
    expect(stateHandoff(h, "cloudflare_on")).toBeNull();
    h = stateHandoff(h, "github_off")!;
    expect(stateHandoff(h, "copy_to_r2")).toBeNull(); // a run is still going
    h = { ...h, github_running: 0 };
    h = stateHandoff(h, "copy_to_r2")!;
    h = stateHandoff(h, "cloudflare_on")!;
    expect(writers(h)).toBe(1);
    h = { ...h, r2_bytes: "seen-2" }; // Cloudflare writes
    expect(stateHandoff(h, "handback_commit")).toBeNull(); // still on
    h = stateHandoff(h, "cloudflare_off")!;
    h = stateHandoff(h, "handback_commit")!;
    h = stateHandoff(h, "github_on")!;
    expect(h.git_bytes).toBe("seen-2");
    expect(writers(h)).toBe(1);
  });

  it("handback jobs only take a path from the fixed table", async () => {
    const w = new World();
    const bad = await w.call("enqueue", {
      kind: "handback",
      channel: "prod",
      payload: { job: "collect", path: "data/state/run_history.jsonl" },
    });
    expect(bad.status).toBe(400);
    const good = await w.call("enqueue", {
      kind: "handback",
      channel: "prod",
      payload: { job: "collect", path: "data/state/seen_ids.json" },
    });
    expect(good.status).toBe(200);
  });
});

describe("I11 Publisher commits are known by the ledger", () => {
  it("the Workflow dies right after the ref update: the next job finds X and marks it committed", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("r", "gamma", "g");
    expect(await w.runJob({ crash: "after_ref" })).toBe("publish:crash-after-ref");
    const s0 = w.state();
    const x = w.git.tip("develop");
    expect(s0.ledger[x]!.state).toBe("created"); // written before the ref update
    w.clock.advance(PUBLISHER_LIMITS.leaseMs + 1);
    await w.pub.alarm();
    await w.drain();
    const s = w.state();
    expect(s.ledger[x]!.state).toBe("on_ref");
    expect(s.requests.r!.status).toBe("published");
    await w.assertInvariants();
  });

  it("S6: the ref update landed but its answer was lost — V stays abandoned, a rebuild publishes the tip", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("r", "gamma", "g");
    expect(await w.runJob({ crash: "lost_ref_response" })).toBe("publish:lost-ref-response");
    const x = w.git.tip("develop");
    const vid = w.state().ledger[x]!.version_id;
    await w.drain();
    const s = w.state();
    expect(s.versions[vid]!.state).toBe("abandoned");
    expect(s.ledger[x]!.state).toBe("on_ref");
    expect(w.servedNow()!.get(themePath("gamma"))).toBe("g");
    await w.assertInvariants();
  });

  it("S6/X′: a rebased commit is in the ledger before its manifest and its ref update", async () => {
    const w = new World();
    await bootstrap(w);
    let once = true;
    w.between = (step) => {
      if (step === "after_manifest" && once) {
        once = false;
        w.git.writeDevelop({ "apps/pipeline/src/x.ts": "code-2" }); // not effective: rebase X → X′
      }
    };
    await w.enqueuePublish("r", "gamma", "g");
    expect(await w.runJob()).toBe("publish:flipped");
    const s = w.state();
    const flipped = s.versions[w.pointer().version_id!]!;
    const xPrime = s.ledger[flipped.publisher_commit!]!;
    expect(xPrime.state).toBe("on_ref");
    const abandoned = Object.values(s.versions).filter((v) => v.state === "abandoned");
    expect(abandoned).toHaveLength(1);
    expect(s.ledger[abandoned[0]!.publisher_commit!]!.state).toBe("created");
    expect(flipped.base_tip).toBe(w.git.commits.get(flipped.publisher_commit!)!.parents[0]);
  });
});

describe("I12 drift states", () => {
  it("classifies the five states of design 56 §2.4", () => {
    const base = {
      data_commit_on_develop: true,
      bytes_match_data_commit: true,
      unledgered_served_changes_after_cursor: 0,
      held_at_limit: [],
    };
    expect(classifyDrift(base).state).toBe("normal");
    expect(classifyDrift({ ...base, unledgered_served_changes_after_cursor: 2 }).state).toBe(
      "not_ingested",
    );
    expect(classifyDrift({ ...base, held_at_limit: ["s"] }).state).toBe("theme_held_at_limit");
    expect(classifyDrift({ ...base, data_commit_on_develop: false })).toEqual({
      state: "data_commit_missing",
      stop_publishing: true,
    });
    expect(classifyDrift({ ...base, bytes_match_data_commit: false })).toEqual({
      state: "bytes_differ",
      stop_publishing: true,
    });
  });
});

describe("auto-repair and rollback (PUB-CF-3, §4.3, §7)", () => {
  async function committedButNotFlipped(w: World, req = "r", slug = "gamma") {
    await w.enqueuePublish(req, slug, `${slug}-body`);
    expect(await w.runJob({ crash: "before_flip" })).toBe("publish:crash-before-flip");
    const s = w.state();
    return Object.values(s.versions).find((v) => v.request_id === req && v.state === "committed")!;
  }

  it("(1) a running job's commit X, then rollback(Vp): X is not repaired (superseded), the rebuild runs after Vr", async () => {
    const w = new World();
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("bad", "beta", "beta-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    const x = await committedButNotFlipped(w, "x", "gamma");
    const rb = await w.call("rollback", { channel: "prod", to_version_id: vp });
    expect(rb.status).toBe(200);
    expect(w.pointer().version_id).toBe(vp);
    w.clock.advance(PUBLISHER_LIMITS.repairGraceMs + PUBLISHER_LIMITS.leaseMs);
    const repaired = await w.pub.runRepair();
    expect(repaired.map((r) => r.body.action)).toEqual(["superseded"]);
    expect(w.state().versions[x.version_id]!.state).toBe("superseded");
    // the rollback job claims first; the rebuild waits for the hold
    const c = await w.call("claim");
    expect((c.body.item as { kind: string }).kind).toBe("rollback");
    await w.call("done", { lease_id: c.body.lease_id, outcome: "retry" });
    await w.assertInvariants();
  });

  it("(2) an old committed version is not flipped when a newer ledger commit is on the ref", async () => {
    const w = new World();
    await bootstrap(w);
    const old = await committedButNotFlipped(w, "old", "gamma");
    w.clock.advance(PUBLISHER_LIMITS.leaseMs + 1);
    await w.pub.alarm(); // lease expired: the item retries and builds a newer commit
    // make the retried publish commit and flip a newer version
    await w.drain();
    w.clock.advance(PUBLISHER_LIMITS.repairGraceMs);
    await w.pub.runRepair();
    expect(w.state().versions[old.version_id]!.state).toBe("superseded");
    await w.assertInvariants();
  });

  it("(3) a plain commit-success/flip-failure is flipped by the repair after 5 minutes", async () => {
    const w = new World();
    await bootstrap(w);
    const v = await committedButNotFlipped(w);
    w.clock.advance(PUBLISHER_LIMITS.repairGraceMs - 1);
    expect(await w.pub.runRepair()).toEqual([]);
    w.clock.advance(1);
    const [r] = await w.pub.runRepair();
    expect(r!.body.action).toBe("flipped");
    expect(w.pointer().version_id).toBe(v.version_id);
    expect(w.state().requests.r!.status).toBe("published");
    await w.assertInvariants();
  });

  it("(4) a publish that failed (attempts used up) but whose commit is published later turns `published` (§4.4)", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("r", "gamma", "g");
    expect(await w.runJob({ crash: "after_ref" })).toBe("publish:crash-after-ref");
    const x = w.git.tip("develop");
    // the retry (its claim resolves X on the ref) then fails for good
    w.git.writeDevelop({ [CONFIG_BREAK]: "broken" });
    w.clock.advance(PUBLISHER_LIMITS.leaseMs + 1);
    expect(await w.runJob()).toBe("publish:failed-unattributable");
    expect(w.state().requests.r!.status).toBe("failed");
    expect(w.state().ledger[x]!.state).toBe("on_ref");
    // the repair later flips the version holding X → the request is published after all
    w.clock.advance(PUBLISHER_LIMITS.repairGraceMs);
    const [r] = await w.pub.runRepair();
    expect(r!.body.action).toBe("flipped");
    const s = w.state();
    expect(s.requests.r!.status).toBe("published");
    expect(s.alerts.some((a) => a.kind === "request_published_after_failure")).toBe(true);
  });

  it("(5) N1: a committed version whose manifest is missing or broken is never flipped", async () => {
    for (const damage of ["delete", "corrupt", "object"] as const) {
      const w = new World();
      await bootstrap(w);
      const v = await committedButNotFlipped(w);
      const key = w.manifestKeys.get(v.version_id)!;
      if (damage === "delete") w.r2.manifests.delete(key);
      if (damage === "corrupt") w.r2.manifests.set(key, "{not json");
      if (damage === "object") {
        const m = JSON.parse(w.r2.manifests.get(key)!) as {
          files: Record<string, { sha256: string }>;
        };
        w.r2.objects.delete(m.files[themePath("gamma")]!.sha256);
      }
      const before = w.pointer();
      w.clock.advance(PUBLISHER_LIMITS.repairGraceMs + PUBLISHER_LIMITS.leaseMs);
      const [r] = await w.pub.runRepair();
      expect(r!.body.action, damage).toBe("superseded");
      expect(w.pointer().version_id).toBe(before.version_id);
      await w.assertInvariants();
      // the rebuild (new manifest first) brings the theme out
      await w.drain();
      expect(w.servedNow()!.get(themePath("gamma"))).toBe("gamma-body");
      await w.assertInvariants();
    }
  });

  it("(5′) without an R2 reader (production before PR8) nothing is ever repaired onto", async () => {
    const v = {
      version_id: "v-20261221T000000Z-000001",
      channel: "prod" as const,
      kind: "publish" as const,
      data_commit: "a".repeat(40),
      build_epoch: 1,
      manifest_key: "releases/prod/20261221T000000Z-v-20261221T000000Z-000001.json",
    };
    expect((await checkVersionManifest(v, null)).ok).toBe(false);
  });

  it("(6) stopped after the manifest, before the ref: X never reaches the ref, V is never flipped", async () => {
    const w = new World();
    await bootstrap(w);
    const before = w.pointer();
    await w.enqueuePublish("r", "gamma", "g");
    expect(await w.runJob({ crash: "after_manifest" })).toBe("publish:crash-after-manifest");
    const s0 = w.state();
    const v = Object.values(s0.versions).find((x) => x.request_id === "r")!;
    expect(v.state).toBe("committing");
    expect(w.git.isAncestor(v.data_commit, w.git.tip("develop"))).toBe(false);
    w.clock.advance(PUBLISHER_LIMITS.repairGraceMs + PUBLISHER_LIMITS.leaseMs);
    expect(await w.pub.runRepair()).toEqual([]); // committing is not a repair candidate
    expect(w.pointer().version_id).toBe(before.version_id);
    await w.pub.alarm();
    await w.drain();
    const s = w.state();
    expect(s.versions[v.version_id]!.state).toBe("abandoned");
    expect(s.requests.r!.status).toBe("published"); // rebuilt from the tip in a new version
    expect(w.pointer().version_id).not.toBe(v.version_id);
    await w.assertInvariants();
  });

  it("(7) the repair runs outside the lease; the running job's flip then fails on the epoch and retries", async () => {
    const w = new World();
    await bootstrap(w);
    const v = await committedButNotFlipped(w, "first", "gamma");
    w.clock.advance(PUBLISHER_LIMITS.leaseMs + 1); // first's lease expires (the next claim ticks)
    await w.enqueuePublish("second", "delta", "d");
    // a job holds the lease while the repair flips V
    w.between = async (step) => {
      if (step === "before_flip") {
        w.between = null;
        const [r] = await w.pub.runRepair();
        expect(r!.body.action).toBe("flipped");
      }
    };
    const label = await w.runJob();
    expect(label).toBe("publish:flip-epoch_mismatch");
    expect(w.pointer().version_id).toBe(v.version_id);
    await w.drain();
    expect(w.state().requests.second!.status).toBe("published");
    await w.assertInvariants();
  });

  it("(8) stage 3: condition 3 is judged on cf/shadow's ledger commits", async () => {
    const w = new World({ channel: "shadow" });
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:flipped"); // D-57-9: always a cf/shadow commit
    await w.enqueuePublish("r", "gamma", "g");
    expect(await w.runJob({ crash: "before_flip" })).toBe("publish:crash-before-flip");
    const s = w.state();
    const v = Object.values(s.versions).find((x) => x.request_id === "r")!;
    expect(s.ledger[v.publisher_commit!]!.ref).toBe("refs/heads/cf/shadow");
    expect(w.git.commits.get(v.publisher_commit!)!.parents[1]).toBe(w.git.tip("develop"));
    // develop moving does not matter; only cf/shadow's ledger commits do
    w.git.writeDevelop({ [themePath("zeta")]: "z" });
    w.clock.advance(PUBLISHER_LIMITS.repairGraceMs);
    const [r] = await w.pub.runRepair();
    expect(r!.body.action).toBe("flipped");
    expect(w.state().cursor.shadow).toBe(v.base_tip);
    await w.assertInvariants();
  });

  it("S4: a rollback landing during the repair's async manifest read makes the repair supersede", async () => {
    const w = new World();
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("bad", "beta", "beta-bad");
    await w.runJob();
    const v = await committedButNotFlipped(w, "x", "gamma");
    w.clock.advance(PUBLISHER_LIMITS.repairGraceMs + PUBLISHER_LIMITS.leaseMs);
    let fired = false;
    w.r2.onRead = async () => {
      if (fired) return;
      fired = true;
      w.r2.onRead = null;
      const rb = await w.call("rollback", { channel: "prod", to_version_id: vp });
      expect(rb.status).toBe(200);
    };
    const [r] = await w.pub.runRepair();
    expect(r!.body.action).toBe("superseded");
    expect(w.pointer().version_id).toBe(vp);
    expect(w.state().versions[v.version_id]!.state).toBe("superseded");
  });

  it("rollback end to end: Vp now, hold stops ingest/publish, Vr reverts only the bad version's theme", async () => {
    const w = new World();
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("bad", "beta", "beta-bad");
    expect(await w.runJob()).toBe("publish:flipped");
    w.git.writeDevelop({ [themePath("alpha")]: "alpha-gh" }); // a GitHub writer's other theme
    await w.enqueueIngest();
    expect(await w.runJob()).toBe("ingest:flipped-no-commit");
    const rb = await w.call("rollback", { channel: "prod", to_version_id: vp });
    expect(rb.status).toBe(200);
    expect(w.pointer().version_id).toBe(vp);
    // the hold: a publish and an ingest wait
    await w.enqueuePublish("later", "gamma", "g");
    await w.enqueueIngest();
    const c = await w.call("claim");
    const item = c.body.item as { kind: string; payload: { bad_version_ids: string[] } };
    expect(item.kind).toBe("rollback");
    expect(item.payload.bad_version_ids).toHaveLength(2); // S1 default: everything flipped after Vp
    const again = await w.call("rollback", { channel: "prod", to_version_id: vp });
    expect(again.status).toBe(422); // Vp is current now
    expect(again.body.problems).toContain("target is the current version");
    await w.call("done", { lease_id: c.body.lease_id, outcome: "failed" });
    // §7 step 3: stuck → Vp stays, hold stays, alert
    let s = w.state();
    expect(s.alerts.some((a) => a.kind === "rollback_stuck")).toBe(true);
    expect((await w.call("claim")).body.reason).toBe("empty");
    // §7 runbook (#795): the operator checked the ref was reverted before clearing
    const cleared = await w.call("clear_rollback_hold", {
      channel: "prod",
      rollback_id: rb.body.rollback_id,
      reverted_tip: w.git.writeDevelop({}, "human"),
    });
    expect(cleared.status).toBe(200);
    await w.drain();
    s = w.state();
    expect(s.requests.later!.status).toBe("published");
    await w.assertInvariants();
  });

  it("S2: rollback targets must have been flipped, be on the ref, have a valid manifest", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("a", "gamma", "g");
    await w.runJob();
    const committed = await committedButNotFlipped(w, "b", "delta");
    const never = await w.call("rollback", {
      channel: "prod",
      to_version_id: committed.version_id,
    });
    expect(never.status).toBe(422);
    expect(never.body.problems).toContain("target was never flipped");
    const current = await w.call("rollback", {
      channel: "prod",
      to_version_id: w.pointer().version_id,
    });
    expect(current.status).toBe(422);
    const first = Object.values(w.state().versions).find(
      (v) => v.flip_seq !== null && v.version_id !== w.pointer().version_id,
    )!;
    w.r2.manifests.delete(w.manifestKeys.get(first.version_id)!);
    const noManifest = await w.call("rollback", {
      channel: "prod",
      to_version_id: first.version_id,
    });
    expect(noManifest.status).toBe(422);
    expect(String(noManifest.body.problems)).toContain("manifest");
    const unknown = await w.call("rollback", {
      channel: "prod",
      to_version_id: "v-20261221T000000Z-ffffff",
    });
    expect(unknown.status).toBe(422);
  });

  it("S4: the pointer moving during the rollback's manifest read → 409, nothing changed", async () => {
    const w = new World();
    await bootstrap(w);
    const vp = w.pointer().version_id!;
    await w.enqueuePublish("a", "gamma", "g");
    await w.runJob();
    const v = await committedButNotFlipped(w, "b", "delta");
    w.clock.advance(PUBLISHER_LIMITS.repairGraceMs + PUBLISHER_LIMITS.leaseMs);
    w.r2.onRead = async () => {
      w.r2.onRead = null;
      const [r] = await w.pub.runRepair(); // flips v while the rollback awaits R2
      expect(r!.body.action).toBe("flipped");
    };
    const rb = await w.call("rollback", { channel: "prod", to_version_id: vp });
    expect(rb.status).toBe(409);
    expect(rb.body.error).toBe("pointer_moved");
    expect(w.pointer().version_id).toBe(v.version_id);
    expect(Object.values(w.state().holds)).toEqual([]);
  });
});

describe("DO restart keeps every table (SQLite-backed storage rows)", () => {
  it("a new instance on the same storage continues the same queue and pointer", async () => {
    const w = new World();
    await bootstrap(w);
    await w.enqueuePublish("r", "gamma", "g");
    const before = w.state();
    w.restart();
    expect(await w.runJob()).toBe("publish:flipped");
    expect(w.state().pointer.prod!.epoch).toBe(before.pointer.prod!.epoch + 1);
    await w.assertInvariants();
  });
});
