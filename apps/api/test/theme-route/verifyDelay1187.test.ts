// #1187: V starts 90 seconds after A, or when A has ended. It must be ready before
// A is, or the delay costs the visitor time.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  POLL_MS,
  SETTLE_ATTEMPTS,
  V_POLL_MS,
  VERIFY_DELAY_MS,
} from "../../src/theme-route/drive.js";
import { judgePair } from "../../src/theme-route/pair.js";
import { createWorld, Engine, idOf, MIN, T0, type World } from "./world.js";

vi.mock("../../src/publisher/prod-publish-call.js", () => ({
  checkProdPublish: async () => ({
    ok: false,
    stage: "dry_run",
    error: "dry_run",
    plan: { base_tip: w.gh.refs.get("heads/develop") },
  }),
}));

let w: World;
let engine: Engine;
beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  w = createWorld();
  engine = new Engine();
  engine.onSleep = w.goodPair;
});
afterEach(() => {
  vi.useRealTimers();
});

/**
 * The 19 pairs of 2026-12-30 and 12-31 that ran to their end, seconds: V's start
 * after A's; A's summary after V's start; V's life outside its own work (its boot
 * and its last uploads); its fetch of T; its restore of T.
 */
const PAIRS = [
  [13.0, 151.3, 12.1, 20.3, 7.7],
  [0.1, 218.7, 6.3, 18.4, 7.5],
  [0.5, 247.3, 7.9, 15.8, 8.1],
  [0.1, 229.1, 6.6, 17.9, 8.1],
  [0.2, 203.5, 7.2, 17.5, 8.0],
  [0.1, 192.8, 6.4, 17.4, 7.6],
  [0.1, 213.0, 7.0, 17.6, 7.5],
  [0.2, 270.1, 7.0, 17.6, 7.9],
  [0.1, 210.1, 6.6, 5.4, 7.3],
  [0.1, 252.5, 7.2, 26.1, 8.4],
  [0.1, 175.1, 6.7, 19.3, 8.1],
  [0.1, 224.8, 6.5, 19.4, 7.5],
  [13.8, 192.5, 14.4, 19.1, 8.1],
  [0.3, 251.8, 7.1, 19.9, 8.4],
  [17.0, 214.0, 16.4, 23.1, 8.7],
  [0.3, 223.3, 6.9, 36.5, 8.6],
  [0.2, 230.0, 7.1, 18.2, 8.4],
  [0.3, 206.1, 7.0, 19.1, 8.8],
  [13.3, 210.1, 18.4, 17.6, 8.5],
] as const;

describe("the 19 recorded pairs", () => {
  /** How long V is ready before A's summary when it starts `delay` seconds after A. */
  const spare = (delay: number) =>
    PAIRS.map(([v, a, outside, fetch, restore]) => v + a - (delay + outside + fetch + restore));

  it("V is ready before A in every one of them, by half a minute at least", () => {
    expect(PAIRS).toHaveLength(19);
    expect(Math.min(...spare(VERIFY_DELAY_MS / 1000))).toBeGreaterThan(30);
    // The sum is not blind: two of them would have waited at 150 seconds.
    expect(spare(150).filter((s) => s < 0)).toHaveLength(2);
  });

  it("even the slowest boot, fetch and restore together end before the fastest A", () => {
    const worst = [2, 3, 4].reduce((sum, i) => sum + Math.max(...PAIRS.map((p) => p[i]!)), 0);
    const fastest = Math.min(...PAIRS.map(([v, a]) => v + a));
    expect(VERIFY_DELAY_MS / 1000 + worst).toBeLessThan(fastest);
  });
});

describe("when V starts", () => {
  const vAfterA = () => (w.v.run!.startedAt - w.a.run!.startedAt) / 1000;
  const endA =
    (at: number, outcome: "exited" | "failed" | "unknown" = "exited") =>
    () => {
      if (w.a.run && !w.a.run.endedAt && Date.now() - w.a.run.startedAt >= at)
        w.a.end(outcome, { candidate: { state: "written" } });
      w.goodPair();
    };

  it("90 seconds after A, once", async () => {
    await w.take(1);
    expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
    expect(vAfterA()).toBe(90);
    expect(w.calls.filter((c) => /^start/.test(c))).toEqual(["startSource", "start"]);
  });

  it("the pace of the looks does not move it", async () => {
    await w.take(1);
    const { status } = w.runs;
    // Every look takes 1.3 seconds.
    w.runs.status = async (r) => {
      vi.setSystemTime(Date.now() + 1_300);
      return status(r);
    };
    await w.drive(engine);
    expect(vAfterA()).toBeGreaterThanOrEqual(90);
    expect(vAfterA()).toBeLessThan(90 + 2 * 1.3 + 0.1);
  });

  it("A has ended before that: at the next look", async () => {
    await w.take(1);
    engine.onSleep = endA(35_000);
    expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
    expect(vAfterA()).toBe(40);
  });

  it("A ended badly before that: handed over at the next look, V never started", async () => {
    await w.take(1);
    engine.onSleep = endA(35_000, "failed");
    expect(await w.drive(engine)).toMatchObject({ reason: "a_failed", detail: "a_failed" });
    expect(w.v.starts).toEqual([]);
    expect(Date.now() - T0).toBeLessThan(MIN);
    expect(w.running()).toBe(0);
  });

  it("A's end is unclear for 60 seconds: no V for it", async () => {
    await w.take(1);
    engine.onSleep = endA(35_000, "unknown");
    expect(await w.drive(engine)).toMatchObject({ reason: "a_failed", detail: "a_unknown" });
    expect(w.v.starts).toEqual([]);
    // Not even asked: the pipeline would refuse it too.
    expect(w.calls).not.toContain("start");
  });

  it("A dies between the last look and V's start: A's own reason, not V's", async () => {
    await w.take(1);
    const { start } = w.runs;
    w.runs.start = async (r) => {
      if (!w.a.run!.endedAt) w.a.end("failed", { exitCode: 137 });
      return start(r);
    };
    expect(await w.drive(engine)).toEqual({
      outcome: "would_hand_over",
      reason: "a_failed",
      detail: "a_killed",
    });
    expect(w.v.starts).toEqual([]);
    expect(w.running()).toBe(0);
  });

  it("V's slot is taken: tried again, then handed over with A stopped", async () => {
    await w.take(1);
    w.v.startErrors = ["busy", "starting"];
    expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
    expect(engine.ran.filter((s) => /^start-v-/.test(s))).toEqual(
      [1, 2, 3].map((n) => `start-v-${n}`),
    );
    w = createWorld();
    engine = new Engine();
    await w.take(2);
    w.v.startErrors = Array(40).fill("busy");
    expect(await w.drive(engine, 2)).toMatchObject({ reason: "slot_busy" });
    expect(w.calls.filter((c) => c === "start")).toHaveLength(SETTLE_ATTEMPTS);
    expect(w.a.run?.outcome).toBe("stopped");
    expect(w.running()).toBe(0);
  });

  it("the breaker opens before V's start: no V, A stopped", async () => {
    await w.take(1);
    await w.drive(engine, 1, { step: "start-v-1", when: "before" });
    await w.ledger("breaker_open", { reason: "drill" });
    expect(await w.drive(engine)).toMatchObject({ reason: "breaker_open" });
    expect(w.v.starts).toEqual([]);
    expect(w.running()).toBe(0);
  });

  it("a pipeline Worker without `startSource`: both at once, 10 seconds later", async () => {
    await w.take(1);
    w.oldPipeline = true;
    expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
    expect(vAfterA()).toBe(0);
    expect(w.a.run!.startedAt - T0).toBe(POLL_MS);
    expect(engine.ran).not.toContain("start-v-1");
  });

  it("an instance that began on the version before this one: its V is there, no second start", async () => {
    await w.take(1);
    await w.drive(engine, 1, { step: "start-1", when: "before" });
    // What the old version did and saved.
    const sha = w.gh.refs.get("heads/develop")!;
    const { t, tree } = (await w.row(1)) as { t: string; tree: string };
    expect(t).toBe(sha);
    await w.runs.start({ request_id: idOf(1), theme: "Alpha Net", tip: t, tree });
    engine.saved.set("start-1", {
      lost: false,
      value: { now: Date.now(), state: "started", again: false },
    });
    w.calls.length = 0;
    expect(await w.drive(engine)).toMatchObject({ outcome: "would_publish" });
    expect(w.calls.filter((c) => /^start/.test(c))).toEqual([]);
    expect(engine.ran).not.toContain("start-v-1");
  });

  it("after A the looks stay quick for V", async () => {
    await w.take(1);
    let last = Date.now();
    const gaps: number[] = [];
    engine.onSleep = () => {
      if (w.a.run?.endedAt) gaps.push(Date.now() - last);
      last = Date.now();
      w.goodPair();
    };
    await w.drive(engine);
    expect(gaps.slice(0, 20)).toEqual(Array(20).fill(V_POLL_MS));
  });
});

describe("out of memory fails closed", () => {
  const run = (over: Record<string, unknown> = {}, outcome: string | null = "exited") => ({
    slot: "shadow-1",
    run_id: "v-x",
    holds: "this",
    starting: "none",
    run: { outcome, exitCode: outcome === "exited" ? 0 : null },
    summary: null,
    verifyWait: null,
    candidate: { state: "written" },
    release: { state: "written", version_id: "v", key: "k" },
    ...over,
  });
  const killed = { summary: { usage: { oom_kills: 1 } } };
  const judge = (a: unknown, v: unknown, started = true) => judgePair({ a, v } as never, started);

  it("a counted kill ends the pair, a written release included", () => {
    expect(judge(run(), run())).toMatchObject({ kind: "verified" });
    expect(judge(run(killed), run())).toMatchObject({ kind: "failed", detail: "a_out_of_memory" });
    expect(judge(run(), run(killed))).toEqual({
      kind: "failed",
      reason: "v_failed",
      detail: "v_out_of_memory",
    });
    const none = { summary: { usage: { oom_kills: 0, memory_peak_mib: 1900 } } };
    expect(judge(run(none), run(none))).toMatchObject({ kind: "verified" });
  });

  it("no summary: exit code 137 alone says it, a stop and the ceiling do not", () => {
    const end = (outcome: string, exitCode: number | null) =>
      run({ run: { outcome, exitCode }, release: { state: "pending" } });
    expect(judge(end("failed", 137), run())).toMatchObject({ detail: "a_killed" });
    expect(judge(run(), end("failed", 137))).toMatchObject({ detail: "v_killed" });
    expect(judge(end("failed", null), run())).toMatchObject({ detail: "a_failed" });
    expect(judge(end("stopped", 137), run())).toMatchObject({ detail: "a_stopped" });
    expect(judge(end("timed_out", 137), run())).toMatchObject({ detail: "a_timed_out" });
  });

  it("before V was asked for, its empty slot is no loss; afterwards it is", () => {
    const empty = run({ holds: "none", run: null });
    const working = run({ candidate: { state: "pending" } }, null);
    expect(judge(working, empty, false)).toEqual({ kind: "wait" });
    expect(judge(run(), empty, false)).toEqual({ kind: "wait" });
    expect(judge(working, empty)).toMatchObject({ kind: "failed", detail: "v_result_lost" });
    expect(judge(run({ holds: "other" }), empty, false)).toMatchObject({ detail: "a_result_lost" });
  });

  it("A killed for memory in a whole run: handed over, nothing published", async () => {
    await w.take(1);
    engine.onSleep = () => {
      if (Date.now() - T0 >= 2 * MIN && !w.a.run!.endedAt) w.a.end("failed", killed as never);
    };
    expect(await w.drive(engine)).toEqual({
      outcome: "would_hand_over",
      reason: "a_failed",
      detail: "a_out_of_memory",
    });
    expect(w.running()).toBe(0);
  });
});
