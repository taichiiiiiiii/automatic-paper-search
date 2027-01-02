// #1108 (design 57 §19.9.3, §19.9.13, §19.9.15): one rehearsal through the
// Workflow's own code, cut off at every step, resumed or taken over.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VERIFY_DELAY_MS } from "../../src/theme-route/drive.js";
import { DRIFT_SET_PATH } from "../../src/theme-route/preflight.js";
import { createWorld, Engine, FILES, idOf, MIN, T0, THEMES, type World } from "./world.js";

const check = vi.hoisted(() => vi.fn());
vi.mock("../../src/publisher/prod-publish-call.js", () => ({ checkProdPublish: check }));

let w: World;
let engine: Engine;
beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  w = createWorld();
  engine = new Engine();
  engine.onSleep = w.goodPair;
  check.mockReset();
  check.mockImplementation(async () => ({
    ok: false,
    stage: "dry_run",
    error: "dry_run",
    plan: { base_tip: w.gh.refs.get("heads/develop") },
  }));
});
afterEach(() => {
  vi.useRealTimers();
});

/** What must hold after every rehearsal, however it ended. */
async function clean(n = 1) {
  expect(w.running()).toBe(0);
  expect((await w.row(n)).state).toBe("closed");
  // No push, no dispatch: only the read token was made and revoked.
  for (const r of w.gh.writes()) expect(r.path).toMatch(/access_tokens$|^\/installation\/token$/);
  for (const r of w.gh.requests.filter((x) => x.path.endsWith("/access_tokens")))
    expect((r.body as { permissions: unknown }).permissions).toEqual({ contents: "read" });
}

describe("a rehearsal that passes", () => {
  it("ends as `would_publish`, with both Containers stopped and nothing written", async () => {
    await w.take(1);
    const result = await w.drive(engine);
    expect(result).toEqual({ outcome: "would_publish", reason: null, detail: null });
    await clean();
    expect(await w.row(1)).toMatchObject({
      rehearsal: true,
      version_id: "v-1",
      result: { outcome: "would_publish", from: "verified" },
    });
    expect(w.a.starts).toEqual([`a-${idOf(1)}`]);
    expect(w.v.starts).toEqual([`v-${idOf(1)}`]);
    expect(new Set(w.calls)).toEqual(
      new Set(["prod_publish_inspect", "startSource", "start", "stop"]),
    );
    expect(check.mock.calls[0]![1]).toEqual({
      request_id: idOf(1),
      request_slug: "alpha-net",
      slot: "shadow-1",
      run_id: `v-${idOf(1)}`,
      manifest_key: "releases/shadow/x.json",
    });
    // The visitors' counters and the breaker were not touched.
    for (const key of ["route:usage", "route:outcomes", "route:breaker"])
      expect(w.state.map.has(key)).toBe(false);
  });

  it("writes the heartbeat at every poll, so a slow run is never silent", async () => {
    await w.take(1);
    const gaps: number[] = [];
    let last = Date.now();
    engine.onSleep = async () => {
      const { heartbeat_at } = (await w.row(1)) as { heartbeat_at: number };
      if (heartbeat_at !== last) gaps.push(heartbeat_at - last);
      last = heartbeat_at;
      w.goodPair();
    };
    await w.drive(engine);
    expect(gaps.length).toBeGreaterThan(25);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(10_000);
  });
});

describe("cut off at any step (a Worker redeploy)", () => {
  // The steps of a passing run, first and last wait only.
  const STEPS = [
    "preflight",
    "ledger-building",
    "start-1",
    "wait-1",
    "start-v-1",
    "wait-30",
    "check-1",
    "ledger-verified",
    "stop-1",
    "end",
  ];
  const CUTS = STEPS.flatMap((step) =>
    (["before", "after"] as const).map((when) => [step, when] as const),
  );

  it("the list is the passing run's", async () => {
    await w.take(1);
    await w.drive(engine);
    const rest = [...new Set(engine.ran)].filter((s) => !/^wait-/.test(s));
    expect(rest).toEqual(STEPS.filter((s) => !s.startsWith("wait-")));
    expect(engine.ran).toContain("wait-30");
  });

  it.each(CUTS)(
    "%s, cut %s its work: resumed, it ends the same, one pair started",
    async (step, when) => {
      await w.take(1);
      expect(await w.drive(engine, 1, { step, when })).toBe("cut");
      vi.setSystemTime(Date.now() + 90_000);
      w.goodPair();
      expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
      await clean();
      expect([w.a.starts.length, w.v.starts.length]).toEqual([1, 1]);
    },
  );

  it.each(CUTS)("%s, cut %s its work: never resumed, the patrol closes it", async (step, when) => {
    await w.take(1);
    w.instances.set(idOf(1), {
      status: "running",
      terminate: () => {
        engine.terminated = true;
      },
    });
    await w.drive(engine, 1, { step, when });
    const done = step === "end" && when === "after";
    await w.patrol();
    // Not silent for 10 minutes yet: not taken.
    if (!done) expect((await w.row(1)).epoch).toBe(1);
    vi.setSystemTime(Date.now() + 10 * MIN);
    await w.patrol();
    await clean();
    expect((await w.row(1)).result).toMatchObject(
      done ? { outcome: "would_publish" } : { outcome: "would_hand_over", reason: "workflow_lost" },
    );
    if (!done && w.calls.includes("startSource"))
      expect(w.calls.lastIndexOf("terminate")).toBeLessThan(w.calls.lastIndexOf("stop"));
    // The old instance comes back all the same: it is told the row is gone.
    const calls = w.calls.length;
    engine.terminated = false;
    expect(await w.drive(engine)).toMatchObject(
      done ? { outcome: "would_publish" } : { outcome: "row_lost" },
    );
    expect(w.calls.slice(calls)).toEqual([]);
  });

  it("a move whose answer was lost is repeated, and the start still happens", async () => {
    await w.take(1);
    await w.drive(engine, 1, { step: "ledger-building", when: "after" });
    expect(await w.row(1)).toMatchObject({ state: "building" });
    expect(w.calls).not.toContain("startSource");
    await w.drive(engine);
    expect(w.a.starts).toHaveLength(1);
  });
});

describe("the row was taken over", () => {
  const takeOver = async () => {
    const { epoch, state, heartbeat_at } = await w.row(1);
    vi.setSystemTime((heartbeat_at as number) + 10 * MIN);
    const r = await w.rehearsals("takeover", { request_id: idOf(1), epoch, state, heartbeat_at });
    expect(r.body.ok).toBe(true);
  };

  it("a live Workflow learns it at its next poll and stops nothing", async () => {
    await w.take(1);
    let sleeps = 0;
    engine.onSleep = async () => {
      sleeps += 1;
      if (sleeps === 12) await takeOver();
    };
    expect(await w.drive(engine)).toEqual({ outcome: "row_lost" });
    expect(engine.ran.at(-1)).toBe("wait-12");
    expect(w.calls).not.toContain("stop");
    expect(w.running()).toBe(2);
  });

  it.each([
    ["dry_run", "ledger-verified"],
    ["verdict_invalid", "stop-1"],
  ])("during the check (%s): %s is refused, nothing is stopped", async (error, step) => {
    await w.take(1);
    check.mockImplementation(async () => {
      await takeOver();
      return {
        ok: false,
        stage: "dry_run",
        error,
        plan: { base_tip: w.gh.refs.get("heads/develop") },
      };
    });
    expect(await w.drive(engine)).toEqual({ outcome: "row_lost" });
    expect(engine.ran.at(-1)).toBe(step);
    expect(w.calls).not.toContain("stop");
    expect(await w.row(1)).toMatchObject({ state: "building", epoch: 2 });
  });
});

describe("start and stop are repeated until settled", () => {
  it("A started and V's slot is still busy, a start on its way, a lost answer", async () => {
    await w.take(1);
    w.v.startErrors = ["busy", "starting"];
    w.loseAnswer = "start";
    expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
    expect(w.calls.filter((c) => c === "start").length).toBeGreaterThanOrEqual(3);
    expect(w.a.starts).toHaveLength(1);
    await clean();
  });

  it("#1194: the month's cost ceiling hands over like a full day, which the breaker ignores", async () => {
    await w.take(1);
    w.a.startErrors = ["cost_ceiling"];
    expect(await w.drive(engine)).toMatchObject({
      outcome: "would_hand_over",
      reason: "slot_busy",
      detail: "cost_ceiling",
    });
    expect([w.a.starts, w.v.starts]).toEqual([[], []]);
    await clean();
  });

  it("V never starts: A is stopped before the row closes", async () => {
    await w.take(1);
    w.v.startErrors = Array(40).fill("starting");
    engine.onSleep = null; // A works on
    expect(await w.drive(engine)).toMatchObject({
      outcome: "would_hand_over",
      reason: "start_failed",
      detail: "starting",
    });
    expect(w.a.run?.outcome).toBe("stopped");
    await clean();
  });

  it("a stop that meets a start, or whose answer is lost, is called again", async () => {
    await w.take(1);
    w.a.stopErrors = 2;
    w.loseAnswer = "stop";
    expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
    expect(w.calls.filter((c) => c === "stop").length).toBeGreaterThanOrEqual(3);
    await clean();
  });

  it("a stop that never settles marks the row and opens the breaker; the slots stay taken", async () => {
    await w.take(1);
    w.a.stopErrors = 1000;
    expect(await w.drive(engine)).toEqual({ outcome: "stuck" });
    expect(await w.row(1)).toMatchObject({
      state: "verified",
      stuck: { reason: "slots_not_stopped" },
    });
    expect((await w.ledger("breaker")).body).toMatchObject({ breaker: "open", alert_due: true });
    expect(await w.take(2, "Gamma", "gamma")).toMatchObject({ route: "github" });
    // The patrol leaves a stuck row to a person.
    vi.setSystemTime(Date.now() + 30 * MIN);
    const calls = w.calls.length;
    await w.patrol();
    expect(w.calls.slice(calls)).toEqual([]);
    expect((await w.row(1)).epoch).toBe(1);
  });
});

describe("the pair ends badly", () => {
  const end = async (then: () => void) => {
    await w.take(1);
    let once = false;
    engine.onSleep = () => {
      // #1187: both have to be there.
      if (once || w.v.run === null) return;
      once = true;
      then();
    };
    const at = Date.now();
    const result = await w.drive(engine);
    await clean();
    return { result, after: Date.now() - at - VERIFY_DELAY_MS };
  };

  it("A was stopped: the next look ends it, with V's own reason, not `verify_marker_missing`", async () => {
    const { result, after } = await end(() => {
      w.a.end("stopped");
      w.v.end("failed", {
        verifyWait: { error: "verify_source_failed" },
        release: { state: "skipped", reason: "verify_marker_missing" },
      });
    });
    expect(result).toEqual({
      outcome: "would_hand_over",
      reason: "a_failed",
      detail: "verify_source_failed",
    });
    expect(after).toBeLessThan(MIN);
  });

  it("V exited with its release still pending: 60 seconds, then handed over", async () => {
    const { result, after } = await end(() => {
      w.a.end("exited", { candidate: { state: "written" } });
      w.v.end("exited");
    });
    expect(result).toMatchObject({ reason: "v_failed", detail: "release_pending" });
    expect(after).toBeGreaterThanOrEqual(60_000);
    expect(after).toBeLessThan(2 * MIN);
  });

  it("the release appears within the 60 seconds: it goes on", async () => {
    await w.take(1);
    let n = 0;
    engine.onSleep = () => {
      if (w.v.run === null) return;
      n += 1;
      if (n === 1) {
        w.a.end("exited", { candidate: { state: "written" } });
        w.v.end("exited");
      }
      if (n === 5)
        w.v.run!.release = { state: "written", version_id: "v-1", key: "releases/shadow/k.json" };
    };
    expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
  });

  it("nothing ends: given up 15 minutes after the start", async () => {
    const { result, after } = await end(() => {});
    expect(result).toMatchObject({ reason: "timed_out", detail: "pair_deadline" });
    expect(after + VERIFY_DELAY_MS).toBeGreaterThanOrEqual(15 * MIN);
    expect(after + VERIFY_DELAY_MS).toBeLessThan(16 * MIN);
  });

  it("the breaker opens while it waits (rehearsal 2)", async () => {
    await w.take(1);
    let n = 0;
    engine.onSleep = async () => {
      n += 1;
      if (n === 3) await w.ledger("breaker_open", { reason: "drill" });
    };
    expect(await w.drive(engine)).toMatchObject({
      outcome: "would_hand_over",
      reason: "breaker_open",
    });
    expect(engine.ran.filter((s) => s.startsWith("wait-"))).toEqual(["wait-1", "wait-2", "wait-3"]);
    await clean();
  });
});

describe("the check", () => {
  const answers = (...errors: string[]) => {
    for (const error of errors)
      check.mockImplementationOnce(async () => ({ ok: false, stage: "dry_run", error }));
  };
  it("busy and failed reads are tried 4 times, a minute apart", async () => {
    await w.take(1);
    answers("busy", "github_502", "publisher_unreadable");
    expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
    expect(check).toHaveBeenCalledTimes(4);
  });
  it.each(["manifest_missing", "verify_run_manifest_missing", "verdict_missing"])(
    "%s: V's record may come a little late, so it is looked at again (#1162)",
    async (error) => {
      await w.take(1);
      answers(error);
      const began = Date.now();
      expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
      expect(check).toHaveBeenCalledTimes(2);
      expect(engine.ran).toContain("check-2");
      expect(Date.now() - began).toBeGreaterThanOrEqual(MIN);
      await clean();
    },
  );
  it.each([
    [["busy", "busy", "busy", "busy"], "would_hand_over", "publisher_busy"],
    [["not_fast_forward"], "would_hand_over", "not_fast_forward"],
    [Array(4).fill("manifest_missing"), "would_hand_over", "check_failed"],
    [Array(4).fill("verdict_missing"), "would_hand_over", "check_failed"],
    [["verdict_invalid"], "would_hand_over", "check_failed"],
    [["theme_not_new"], "would_refuse", "theme_not_new"],
    [["theme_alias_published"], "would_refuse", "theme_alias_published"],
    [["theme_suppressed"], "would_refuse", "theme_suppressed"],
  ])("%j", async (errors, outcome, reason) => {
    await w.take(1);
    answers(...errors);
    expect(await w.drive(engine)).toMatchObject({ outcome, reason });
    expect(check).toHaveBeenCalledTimes(errors.length);
    await clean();
  });
  it("the Publisher is switched off before the check: handed over, from inside the step", async () => {
    await w.take(1);
    engine.onSleep = () => {
      w.goodPair();
      w.deps.config = null;
    };
    expect(await w.drive(engine)).toEqual({
      outcome: "would_hand_over",
      reason: "publisher_off",
      detail: "publisher_off",
    });
    expect(engine.ran.filter((s) => s.startsWith("check-"))).toEqual(["check-1"]);
    expect(check).not.toHaveBeenCalled();
    await clean();
  });
  it("switched off after the check, then resumed: the saved answer decides", async () => {
    await w.take(1);
    expect(await w.drive(engine, 1, { step: "ledger-verified", when: "after" })).toBe("cut");
    w.deps.config = null;
    expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
    await clean();
  });
  it("a check of another commit than the one it built on is no pass", async () => {
    await w.take(1);
    check.mockImplementation(async () => ({
      ok: false,
      stage: "dry_run",
      error: "dry_run",
      plan: { base_tip: "f".repeat(40) },
    }));
    expect(await w.drive(engine)).toMatchObject({ reason: "check_failed", detail: "other_tip" });
  });
});

describe("preflight: ends without a Container", () => {
  const land = (files: Record<string, string>) =>
    w.gh.refs.set("heads/develop", w.gh.seedCommit([w.gh.refs.get("heads/develop")!], files));
  const cases: Array<[string, () => unknown, string, string, string | null]> = [
    [
      "PUBLISHER_ENABLED off",
      () => (w.deps.config = null),
      "would_hand_over",
      "publisher_off",
      "publisher_off",
    ],
    [
      "the image's commit is unknown",
      () => (w.imageCommit = null),
      "would_hand_over",
      "image_stale",
      "image_unknown",
    ],
    [
      "gate code changed since the image (rehearsal 3)",
      () => land({ "apps/pipeline/src/gate.ts": "2" }),
      "would_hand_over",
      "image_stale",
      "gate_code_changed",
    ],
    [
      "the image is not an ancestor",
      () => (w.imageCommit = w.gh.seedCommit([], FILES)),
      "would_hand_over",
      "image_stale",
      "image_not_ancestor",
    ],
    [
      "too many files to compare",
      () => land(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`x/${i}`, "1"]))),
      "would_hand_over",
      "image_stale",
      "too_many_changes",
    ],
    [
      "the drift set is unreadable",
      () => land({ [DRIFT_SET_PATH]: "{}" }),
      "would_hand_over",
      "preflight_failed",
      "step_failed",
    ],
    [
      "A's slot is busy",
      () => (w.a.run = { runId: "x", startedAt: T0 }),
      "would_hand_over",
      "slot_busy",
      "slot_busy",
    ],
    [
      "V's slot is busy",
      () => (w.v.run = { runId: "x", startedAt: T0 }),
      "would_hand_over",
      "slot_busy",
      "slot_busy",
    ],
    [
      "a job holds the lease",
      () => (w.inspect.lease = { channel: "shadow" }),
      "would_hand_over",
      "publisher_busy",
      "publisher_busy",
    ],
    [
      "a prod version in flight",
      () => (w.inspect.in_flight = true),
      "would_hand_over",
      "publisher_busy",
      "prod_version_in_flight",
    ],
    [
      "a rollback hold on everything",
      () => (w.inspect.holds = ["*"]),
      "would_hand_over",
      "preflight_failed",
      "rollback_hold",
    ],
    [
      "a rollback hold on this theme",
      () => (w.inspect.holds = ["alpha-net"]),
      "would_hand_over",
      "preflight_failed",
      "rollback_hold",
    ],
    [
      "an unattributable failure",
      () => (w.inspect.unattributable_since = 1),
      "would_hand_over",
      "preflight_failed",
      "unattributable_failure",
    ],
    [
      "a reverted tip that is not T",
      () => (w.inspect.reverted_tip = "e".repeat(40)),
      "would_hand_over",
      "preflight_failed",
      "tip_not_reverted_tip",
    ],
    [
      "the Publisher answers nonsense",
      () => delete w.inspect.holds,
      "would_hand_over",
      "preflight_failed",
      "step_failed",
    ],
    [
      "GitHub is down",
      () => (w.gh.faults = [{ path: /\/git\/ref/, status: 500, times: 99 }]),
      "would_hand_over",
      "preflight_failed",
      "step_failed",
    ],
    [
      "the breaker is open",
      () => w.ledger("breaker_open", { reason: "x" }),
      "would_hand_over",
      "breaker_open",
      null,
    ],
    [
      "T has the theme",
      () => land({ [`${THEMES}alpha-net/lineage.json`]: "{}" }),
      "would_refuse",
      "theme_not_new",
      null,
    ],
    [
      "T has another name of it",
      () => land({ [`${THEMES}alpha-nets/lineage.json`]: "{}" }),
      "would_refuse",
      "theme_alias_published",
      null,
    ],
  ];
  it.each(cases)("%s", async (_name, arrange, outcome, reason, detail) => {
    await w.take(1);
    await arrange();
    expect(await w.drive(engine)).toEqual({ outcome, reason, detail });
    expect([...w.a.starts, ...w.v.starts]).toEqual([]);
    expect(w.calls).not.toContain("startSource");
    expect((await w.row(1)).state).toBe("closed");
  });

  it("changes outside the gate's code are no drift", async () => {
    await w.take(1);
    land({ "README.md": "2" });
    expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
  });

  it("the tip that was looked at is the one it builds on, even when develop moves", async () => {
    await w.take(1);
    const tip = w.gh.refs.get("heads/develop");
    await w.drive(engine, 1, { step: "ledger-building", when: "before" });
    land({ "README.md": "3" });
    check.mockImplementation(async () => ({
      ok: false,
      stage: "dry_run",
      error: "not_fast_forward",
    }));
    expect(await w.drive(engine)).toMatchObject({ reason: "not_fast_forward" });
    expect((await w.row(1)).t).toBe(tip);
  });
});
