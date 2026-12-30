// #1108 (design 57 §19.9.3, §19.9.8, §19.9.13): the patrol, what a pair's status
// means, the Workflow's cut-down hands, and the daily look at the ledger.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { judgePair } from "../../src/theme-route/pair.js";
import { runScheduled } from "../../src/watchdog/scheduled.js";
import { checkThemeRoute } from "../../src/watchdog/theme-route-check.js";
import { createWorld, idOf, KEY, MIN, T0, type World } from "./world.js";

vi.mock("cloudflare:workers", () => {
  class Base {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  }
  return {
    DurableObject: class extends Base {},
    WorkerEntrypoint: class extends Base {},
    WorkflowEntrypoint: class extends Base {},
  };
});
const { driveDeps, inspectOnly, readOnly, ThemeRouteWorkflow } = await import(
  "../../src/theme-route/workflow.js"
);

let w: World;
beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  w = createWorld();
});
afterEach(() => {
  vi.useRealTimers();
});
const SHA = "a".repeat(40);
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
/** A row in `building` with both Containers running. */
async function building(n = 1) {
  await w.take(n);
  await w.rehearsals("move", {
    request_id: idOf(n),
    epoch: 1,
    from: "accepted",
    to: "building",
    t: SHA,
    tree: SHA,
  });
  await w.runs.start({ request_id: idOf(n), theme: "Alpha Net", tip: SHA, tree: SHA });
  w.calls.length = 0;
}

describe("taking over", () => {
  it("a row whose instance was never created is closed without a stop", async () => {
    await w.take(1);
    later(10 * MIN);
    await w.patrol();
    expect(w.calls).toEqual([]);
    expect((await w.row(1)).result).toMatchObject({
      outcome: "would_hand_over",
      reason: "workflow_lost",
      detail: "silent_in_accepted",
    });
  });

  it("not before 10 minutes, and not when another patrol was first", async () => {
    await building();
    w.instances.set(idOf(1), { status: "running" });
    later(10 * MIN - 1);
    await w.patrol();
    expect(await w.row(1)).toMatchObject({ epoch: 1, state: "building" });
    // Not even asked for: the round's own line is the only one.
    expect(w.logs).toEqual(["theme-route patrol: 1 open, breaker closed"]);
    later(1);
    await Promise.all([w.patrol(), w.patrol()]);
    expect(await w.row(1)).toMatchObject({ epoch: 2, state: "closed" });
    expect(w.calls).toEqual(["terminate", "stop"]);
  });

  it("nothing is stopped while the instance may still run; an hour later the row is stuck", async () => {
    await building(); // no instance known: `get` throws
    later(10 * MIN);
    await w.patrol();
    expect(w.calls).toEqual([]);
    expect(await w.row(1)).toMatchObject({ epoch: 2, state: "building" });
    for (let i = 0; i < 5; i += 1) {
      later(10 * MIN);
      await w.patrol();
    }
    expect(await w.row(1)).toMatchObject({
      state: "building",
      stuck: { reason: "not_terminated" },
    });
    expect(w.calls).toEqual([]);
    later(5 * MIN);
    await w.patrol();
    expect(w.alerts).toHaveLength(1);
  });

  it("an instance that ended is a success; a stop is repeated until settled", async () => {
    await building();
    w.instances.set(idOf(1), { status: "errored" });
    w.v.stopErrors = 2;
    later(10 * MIN);
    await w.patrol();
    expect(w.calls).toEqual(["stop", "stop", "stop"]);
    expect(w.running()).toBe(0);
    expect((await w.row(1)).state).toBe("closed");
  });

  it("a visitor's row that can not be handled stays; the daily check reports it", async () => {
    await w.ledger("take", {
      request_id: idOf(5, "theme"),
      theme: "Beta Net",
      slug: "beta-net",
      setting: { v: 1, mode: "cloudflare" },
    });
    later(61 * MIN);
    const before = w.state.dump();
    await w.patrol();
    expect(w.state.dump()).toEqual(before);
    expect(w.logs).toEqual([
      "theme-route patrol: 1 open, breaker closed",
      `theme-route patrol: ${idOf(5, "theme")} failed, next round`,
    ]);
    expect((await checkThemeRoute(w.ledger)).map((p) => p.key)).toEqual([
      "theme-route:open-too-long",
    ]);
  });
});

it("every round writes one line, also with nothing to do; a closed row is not open", async () => {
  await w.patrol();
  expect(w.logs).toEqual(["theme-route patrol: 0 open, breaker closed"]);
  await w.take(1);
  later(10 * MIN);
  await w.patrol();
  await w.ledger("breaker_open", { reason: "x" });
  w.logs.length = 0;
  await w.patrol();
  expect(w.logs).toEqual(["theme-route patrol: 0 open, breaker open"]);
});

describe("the ledger does not record the alert", () => {
  const NOT_RECORDED = "theme-route patrol: breaker_alerted 1 not recorded (503)";
  /** `breaker_alerted` fails until `up()`; every other op is the real one. */
  async function openAndFail(fail: () => Promise<{ status: number; body: object }>) {
    await w.ledger("breaker_open", { reason: "x" });
    const { ledger } = w.patrolDeps;
    w.patrolDeps.ledger = ((op: never, body: never) =>
      op === "breaker_alerted" ? fail() : ledger(op, body)) as never;
    return { up: () => (w.patrolDeps.ledger = ledger) };
  }
  const down = async () => ({ status: 503, body: {} });

  it("one alert in 6 hours, the record is tried every round, then it goes out again", async () => {
    const { up } = await openAndFail(down);
    for (let t = 0; t < 6 * 60; t += 5) {
      await w.patrol();
      later(5 * MIN);
    }
    expect(w.alerts).toHaveLength(1);
    expect(w.logs.filter((l) => l === NOT_RECORDED)).toHaveLength(72);
    await w.patrol();
    expect(w.alerts).toHaveLength(2);
    up();
    later(5 * MIN);
    await w.patrol();
    expect(w.alerts).toHaveLength(2);
    expect((await w.ledger("breaker")).body.alert_due).toBe(false);
  });
  it("no answer at all counts as not recorded", async () => {
    await openAndFail(() => Promise.reject(new Error("down")));
    await w.patrol();
    await w.patrol();
    expect(w.alerts).toHaveLength(1);
    expect(w.logs).toContain("theme-route patrol: breaker_alerted 1 not recorded (no answer)");
  });
  it("a new seq is told at once", async () => {
    await openAndFail(down);
    await w.patrol();
    await w.ledger("breaker_open", { reason: "one more" });
    await w.patrol();
    expect(w.alerts).toHaveLength(2);
  });
  it("an alert that did not go out starts no cooldown", async () => {
    await openAndFail(down);
    const { alert } = w.patrolDeps;
    w.patrolDeps.alert = async () => false;
    await w.patrol();
    expect(w.kv.size).toBe(0);
    w.patrolDeps.alert = alert;
    await w.patrol();
    expect(w.alerts).toHaveLength(1);
  });
  it("KV that fails or holds something else never keeps an alert back", async () => {
    await openAndFail(down);
    const { kv } = w.patrolDeps;
    w.patrolDeps.kv = { ...kv, get: () => Promise.reject(new Error("kv")) };
    await w.patrol();
    w.patrolDeps.kv = { ...kv, get: async () => "{broken" };
    await w.patrol();
    expect(w.alerts).toHaveLength(2);
  });
  it("a recorded alert leaves KV alone", async () => {
    await w.ledger("breaker_open", { reason: "x" });
    await w.patrol();
    expect(w.alerts).toHaveLength(1);
    expect(w.kv.size).toBe(0);
  });
});

describe("the breaker's alert", () => {
  it("goes out once per seq, is recorded after it went out, and repeats when it failed", async () => {
    await w.patrol();
    expect(w.alerts).toEqual([]);
    await w.ledger("breaker_open", { reason: "a secret reason" });
    let up = false;
    const { alert } = w.patrolDeps;
    w.patrolDeps.alert = async (s) => (up ? alert(s) : false);
    await w.patrol();
    expect((await w.ledger("breaker")).body.alert_due).toBe(true);
    up = true;
    await w.patrol();
    await w.patrol();
    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]).not.toContain("secret");
    expect(w.alerts[0]).toContain("自動で記録した理由はありません");
    await w.ledger("breaker_open", { reason: "one more" });
    await w.patrol();
    expect(w.alerts).toHaveLength(2);
  });
  it("names the automatic reasons of this opening only, and records the seq it read", async () => {
    await w.ledger("trip", { reason: "prod_commit_superseded", run_id: 1 });
    await w.ledger("breaker_close", { seq: 1, reason: "closed by hand" });
    later(1);
    await w.ledger("breaker_open", { reason: "looks_like_a_code" });
    await w.ledger("trip", { reason: "pages_failed_twice", run_id: 7 });
    const { alert } = w.patrolDeps;
    w.patrolDeps.alert = async (summary) => {
      // One more cause while the alert is on its way: it is told next time.
      await w.ledger("trip", { reason: "tests_failed_after_publish", run_id: 8 });
      return alert(summary);
    };
    await w.patrol();
    expect(w.alerts[0]).toContain("`pages_failed_twice`。");
    expect(w.alerts[0]).toContain("番号 4");
    for (const other of ["superseded", "looks_like", "by hand", "tests_failed"])
      expect(w.alerts[0]).not.toContain(other);
    expect((await w.ledger("state")).body).toMatchObject({
      alert_due: true,
      breaker: { seq: 5, alerted_seq: 4 },
    });
    w.patrolDeps.alert = alert;
    await w.patrol();
    // The same causes at the next looks: nothing more to tell.
    await w.ledger("trip", { reason: "pages_failed_twice", run_id: 7 });
    await w.patrol();
    expect(w.alerts).toHaveLength(2);
  });
  it("a failing alert does not keep the rows waiting", async () => {
    await w.take(1);
    await w.ledger("breaker_open", { reason: "x" });
    w.patrolDeps.alert = () => Promise.reject(new Error("down"));
    later(10 * MIN);
    await w.patrol();
    expect((await w.row(1)).state).toBe("closed");
  });
});

describe("the daily check", () => {
  it("counts stuck rows, rows older than an hour and an open breaker, without a name", async () => {
    expect(await checkThemeRoute(w.ledger)).toEqual([]);
    await building();
    later(60 * MIN);
    expect(await checkThemeRoute(w.ledger)).toEqual([]);
    later(1);
    expect((await checkThemeRoute(w.ledger)).map((p) => p.key)).toEqual([
      "theme-route:open-too-long",
    ]);
    await w.rehearsals("stuck", { request_id: idOf(1), epoch: 1, state: "building", reason: "x" });
    const problems = await checkThemeRoute(w.ledger);
    expect(problems.map((p) => p.key)).toEqual(["theme-route:stuck", "theme-route:breaker-open"]);
    expect(JSON.stringify(problems)).not.toMatch(/alpha|rehearsal-/);
  });
  it("a ledger that throws, refuses or answers another shape is a problem", async () => {
    for (const ledger of [
      () => Promise.reject(new Error("x")),
      async () => ({ status: 500, body: {} }),
      async () => ({ status: 200, body: { request_id: null } }),
    ])
      expect((await checkThemeRoute(ledger)).map((p) => p.key)).toEqual(["theme-route:unreadable"]);
  });
  it("is part of the daily run", async () => {
    await w.ledger("breaker_open", { reason: "x" });
    const r = await runScheduled(
      { DISPATCH_MODE: "dry-run", CONFIG_KV: { get: async () => null } } as never,
      T0,
      {
        fetch: async () => new Response("{}", { status: 500 }),
        kv: { get: async () => null, put: async () => {} },
        log: () => {},
        themeRoute: w.ledger,
      },
    );
    expect(r.problems.map((p) => p.key)).toContain("theme-route:breaker-open");
  });
});

describe("judgePair", () => {
  const run = (outcome: string | null, over: Record<string, unknown> = {}) => ({
    slot: "shadow-1",
    run_id: "v-x",
    holds: "this",
    starting: "none",
    run: { outcome },
    summary: null,
    verifyWait: null,
    candidate: { state: "pending" },
    release: { state: "pending" },
    ...over,
  });
  const judge = (a: unknown, v: unknown) => judgePair({ a, v } as never);
  const working = run(null);
  const doneA = run("exited", { candidate: { state: "written" } });
  const skipped = (reason: string, gate?: object) =>
    run("exited", {
      release: { state: "skipped", reason },
      summary: gate ? { gate_verdict: gate } : null,
    });

  it.each(["failed", "stopped", "timed_out"])("%s on either side ends the pair", (outcome) => {
    expect(judge(run(outcome), working)).toEqual({
      kind: "failed",
      reason: "a_failed",
      detail: `a_${outcome}`,
    });
    expect(judge(doneA, run(outcome))).toEqual({
      kind: "failed",
      reason: "v_failed",
      detail: `v_${outcome}`,
    });
  });
  it("V's wait error is the reason, never `verify_marker_missing`", () => {
    const v = {
      ...skipped("verify_marker_missing"),
      verifyWait: { error: "verify_source_timeout" },
    };
    expect(judge(working, v)).toMatchObject({ kind: "failed", detail: "verify_source_timeout" });
    expect(judge(doneA, skipped("verify_marker_missing"))).toMatchObject({ detail: "no_release" });
  });
  it("a slot that holds another run or none: the result is lost", () => {
    for (const holds of ["other", "none"]) {
      expect(judge(run(null, { holds, run: null }), working)).toMatchObject({
        detail: "a_result_lost",
      });
      expect(judge(doneA, run(null, { holds, run: null }))).toMatchObject({
        detail: "v_result_lost",
      });
      expect(judge(working, run(null, { holds, run: null, starting: "this" }))).toEqual({
        kind: "wait",
      });
    }
  });
  it("waits, waits a little, or takes the release", () => {
    expect(judge(working, working)).toEqual({ kind: "wait" });
    expect(judge(doneA, working)).toEqual({ kind: "wait" });
    expect(judge(run("exited", { candidate: { state: "skipped" } }), working)).toEqual({
      kind: "wait",
    });
    expect(judge(run("exited"), working)).toMatchObject({
      kind: "grace",
      detail: "candidate_missing",
    });
    expect(judge(run("unknown"), working)).toMatchObject({ kind: "grace", detail: "a_unknown" });
    expect(judge(doneA, run("unknown"))).toMatchObject({ kind: "grace", detail: "v_unknown" });
    expect(judge(doneA, run("exited"))).toMatchObject({ kind: "grace", detail: "release_pending" });
    for (const state of ["written", "exists"])
      expect(
        judge(doneA, run("exited", { release: { state, version_id: "v", key: "k" } })),
      ).toEqual({
        kind: "verified",
        version_id: "v",
        manifest_key: "k",
        slot: "shadow-1",
        run_id: "v-x",
      });
  });
  it("a gate that failed, other gate code, another reason", () => {
    expect(judge(doneA, skipped("gate_not_pass", { verdict: "fail", reason: null }))).toMatchObject(
      { reason: "gate_not_pass" },
    );
    expect(
      judge(doneA, skipped("gate_not_pass", { verdict: "error", reason: "code_drift" })),
    ).toMatchObject({ reason: "code_drift" });
    expect(judge(doneA, skipped("candidate_mismatch"))).toMatchObject({
      reason: "v_failed",
      detail: "candidate_mismatch",
    });
  });
});

describe("the Workflow's hands", () => {
  const params = { request_id: idOf(1), theme: "Alpha Net", slug: "alpha-net", epoch: 1 };
  const run = (payload: unknown) =>
    new ThemeRouteWorkflow({} as never, {} as never).run({ payload } as never, {} as never);

  it("the kind of the id and `publish` have to agree", async () => {
    for (const bad of [
      { ...params, publish: true },
      params,
      { ...params, publish: false, request_id: idOf(1, "theme") },
      undefined,
    ])
      await expect(run(bad)).rejects.toThrow("not a request of this route");
    await expect(run({ ...params, publish: false })).rejects.toThrow("binding");
  });
  it("the Publisher answers one read; the bucket refuses a write; no token is passed on", async () => {
    const asked: string[] = [];
    const publisher = inspectOnly(async (op) => {
      asked.push(op);
      return new Response();
    });
    await publisher("prod_publish_inspect", {});
    for (const op of ["enqueue_container", "claim_request", "done", "rollback"] as const)
      await expect(publisher(op as never, {})).rejects.toThrow();
    expect(asked).toEqual(["prod_publish_inspect"]);
    const put = vi.fn();
    await expect(readOnly({ put } as never).put("k", "v")).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
    const ns = { idFromName: (n: string) => n, get: () => ({}) };
    const env = {
      QUOTA: ns,
      PUBLISHER: ns,
      ROUTED_RUNS: {},
      RELEASES_BUCKET: {},
      GH_DISPATCH_PAT: "pat-x",
    };
    const deps = driveDeps(env as never);
    expect(Object.keys(deps).sort()).toEqual([
      "bucket",
      "config",
      "fetch",
      "ledger",
      "log",
      "now",
      "publisher",
      "runs",
    ]);
    expect(deps.config).toBeNull();
    // Half configured is off, not a crash.
    expect(driveDeps({ ...env, PUBLISHER_ENABLED: "1" } as never).config).toBeNull();
    const app = {
      GITHUB_APP_PRIVATE_KEY: KEY,
      GITHUB_APP_ID: "1",
      GITHUB_APP_INSTALLATION_ID: "2",
    };
    expect(driveDeps({ ...env, ...app, PUBLISHER_ENABLED: "1" } as never).config).not.toBeNull();
  });
});
