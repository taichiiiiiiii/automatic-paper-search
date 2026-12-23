// #908 (Refs #906, #899, #901): the #907 property test's runtime model, made
// closer to the Workers runtime (review of PR #907):
//  (a) an alarm is cleared when it fires; a handler that throws is retried
//      up to 6 times with exponential backoff (2 s, 4 s, … 64 s), as the
//      Durable Object alarm docs describe; after the 6th failure it is gone;
//  (b) the outbound intercepts are runtime state of the Container: the model
//      tracks which runId each one is bound to, and checks "the intercepts a
//      booting or running Container was launched with still belong to its
//      own runId" (I1) and "an intercept bound to another run never forwards"
//      (I2: egressPhaseFor(stored record, that runId) !== "open");
//  (c) a Durable Object eviction during a start aborts that start (every
//      runtime call of the evicted instance never answers again; the
//      runtime-side effect of a call already made still lands);
//  (d) destroy() of a RUNNING Container sometimes throws.
// Residual by design (runbook §#908): a Container whose boot outlives
// PIPELINE_START_BOOT_GRACE_MS (360 s) after its run was stopped while
// unconfirmed can be re-bound by the next start (the DO cannot see a
// booting Container). The model classifies such launches as `residual`,
// still requires them to keep an alarm and to end, and counts them.

import { afterEach, describe, expect, it, vi } from "vitest";
import { PIPELINE_MAX_RUN_MS, PIPELINE_RESULT_HOST } from "../../src/pipeline/container-env.js";
import {
  PIPELINE_SETTLE_MS,
  PIPELINE_START_BOOT_GRACE_MS,
  PIPELINE_START_STEP_TIMEOUT_MS,
  type PipelineRunRecord,
} from "../../src/pipeline/container-run.js";
import { egressPhaseFor } from "../../src/pipeline/gate-phase.js";
import { RUN_SUMMARY_SCHEMA, type RunSummary } from "../../src/pipeline/run-result.js";

vi.mock("cloudflare:workers", () => {
  class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  class WorkerEntrypoint {}
  return { DurableObject, WorkerEntrypoint };
});

const ENV = {
  PIPELINE_ENABLED: "1",
  PACER_TOKEN: "pacer-test-token",
  EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
};
const SPEC = { runId: "r", lane: "background" as const, args: ["--theme", "Flash Attention"] };

/** Durable Object alarm retries (docs): 6 retries, backoff from 2 s. */
const ALARM_RETRIES = 6;
const alarmBackoffMs = (attempt: number) => 2_000 * 2 ** (attempt - 1);
/** The longest a failing alarm can keep a Container past its due time. */
const RETRY_WINDOW_MS = Array.from({ length: ALARM_RETRIES }, (_, i) =>
  alarmBackoffMs(i + 1),
).reduce((a, b) => a + b, 0);

interface Handler {
  kind: "egress" | "result" | "deny";
  runId?: string;
}

interface Launch {
  id: number;
  runId: string;
  ceiling: number;
  launchedAt: number;
  /** null = completes only on `finishBoot()`. */
  bootMs: number | null;
  /** intercept keys bound to this launch's runId when it was launched. */
  own: string[];
  /** a key re-bound to another run while this launch was booting/running. */
  rebound: Array<{ key: string; to: string | undefined; at: number; phase: string }>;
  residual: boolean;
  waiters: Array<{ resolve: () => void; reject: (e: unknown) => void }>;
}

interface ModelOptions {
  bootMs: () => number | null;
  runMs?: () => number;
  exitCode?: () => number;
  destroyCancelsBoot?: () => boolean;
  /** destroy() when nothing runs. */
  destroyIdleThrows?: () => boolean;
  /** (d) destroy() of a running Container. */
  destroyRunningThrows?: () => boolean;
  /** latency of one intercept registration call (ms). */
  interceptMs?: () => number;
}

function runtimeModel(opts: ModelOptions) {
  const state = {
    phase: "idle" as "idle" | "booting" | "running",
    launches: 0,
    destroys: 0,
    launch: null as Launch | null,
    gen: 0,
  };
  const storage = new Map<string, unknown>();
  const alarmState = { at: null as number | null, attempt: 0, retryPending: false, gaveUp: 0 };
  const bindings = new Map<string, Handler>();
  const violations: string[] = [];
  const residuals: Launch[] = [];
  const stats = {
    alarmsFired: 0,
    alarmThrows: 0,
    maxOverrunMs: 0,
    rebinds: 0,
    deadCalls: 0,
    lateLandings: 0,
    residualOpen: 0,
  };
  /** when each runId's intercept registration began. */
  const registrationBegan = new Map<string, number>();
  const abandoned = (runId: string) =>
    Date.now() - (registrationBegan.get(runId) ?? Date.now()) > PIPELINE_START_STEP_TIMEOUT_MS;
  const never = <T>() => new Promise<T>(() => {});
  /** (c) a call of an evicted instance never answers. */
  const live =
    (gen: number) =>
    <T>(p: Promise<T>): Promise<T> =>
      p.then(
        (v) => (gen === state.gen ? v : dead<T>()),
        (e: unknown) => (gen === state.gen ? Promise.reject(e) : dead<T>()),
      );
  const dead = <T>() => {
    stats.deadCalls += 1;
    return never<T>();
  };
  const record = () => storage.get("run") as PipelineRunRecord | undefined;
  const end = (launch: Launch, ok: boolean, error?: unknown) => {
    if (state.launch !== launch) return;
    state.phase = "idle";
    state.launch = null;
    for (const w of launch.waiters) ok ? w.resolve() : w.reject(error);
  };
  const bind = (key: string, h: Handler) => {
    bindings.set(key, h);
    const l = state.launch;
    if (l === null || state.phase === "idle" || !l.own.includes(key) || h.runId === l.runId) return;
    stats.rebinds += 1;
    l.rebound.push({ key, to: h.runId, at: Date.now(), phase: state.phase });
    // Residual by design: only a launch still BOOTING past the boot grace of
    // its run can be re-bound (a start sees no Container and no booting
    // refusal any more). Anything else is a real violation.
    const r = record();
    const graceOver = Date.now() >= l.ceiling - PIPELINE_MAX_RUN_MS + PIPELINE_START_BOOT_GRACE_MS;
    // (A registration that began while it booted may go on after it came up.)
    if (l.residual || (state.phase === "booting" && graceOver)) {
      if (!l.residual) residuals.push(l);
      l.residual = true;
    } else if (h.runId !== undefined && h.runId !== r?.runId && abandoned(h.runId)) {
      // Residual (2) by design: the one call of an ABANDONED registration
      // (step timeout) that was already in flight lands late. Its runId is
      // never the stored run's, so that host is refused for this run (I2
      // below); a lost host, not a leak.
      stats.lateLandings += 1;
    } else
      violations.push(
        `t=${Date.now()}: ${state.phase} ${l.runId} intercept ${key} re-bound to ${h.runId} (record ${r?.runId})`,
      );
  };
  const check = (where: string) => {
    const l = state.launch;
    if (l === null || state.phase === "idle") return;
    const now = Date.now();
    const at = alarmState.at;
    const v = (msg: string) =>
      violations.push(`${where} t=${now}: ${state.phase} ${l.runId}: ${msg}`);
    if (at === null) v(`no alarm (ceiling ${l.ceiling})`);
    else if (!l.residual && at > l.ceiling && !(alarmState.retryPending && at <= now + 64_000))
      v(`alarm ${at} > ceiling ${l.ceiling}`);
    if (state.phase === "running" && now > l.ceiling) {
      stats.maxOverrunMs = Math.max(stats.maxOverrunMs, now - l.ceiling);
      const r = record();
      const bound = l.residual && r !== undefined ? r.startedAt + PIPELINE_MAX_RUN_MS : l.ceiling;
      if (now > bound + (alarmState.retryPending ? RETRY_WINDOW_MS : 0))
        v(`running past its ceiling ${l.ceiling}`);
    }
    // I2: an intercept bound to another run never forwards.
    const r = record() ?? null;
    for (const [key, h] of bindings)
      if (h.kind === "egress" && h.runId !== undefined && h.runId !== l.runId) {
        if (egressPhaseFor(r, h.runId) === "open") {
          if (!l.residual) v(`intercept ${key} bound to ${h.runId} is open`);
          // The residual's worst case (runbook §#908): adopted by an open run.
          else stats.residualOpen += 1;
        }
      }
  };
  const makeCtx = () => {
    const gen = state.gen;
    const L = live(gen);
    const delay = <T>(v: T) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(v), opts.interceptMs?.() ?? 0));
    const register = (key: string, h: Handler) => {
      if (h.runId !== undefined && !registrationBegan.has(h.runId))
        registrationBegan.set(h.runId, Date.now());
      return L(
        delay(undefined).then(() => {
          // The runtime-side effect lands even when the caller was evicted.
          bind(key, h);
        }),
      );
    };
    const container = {
      get running() {
        return state.phase === "running";
      },
      images: { base: "registry/pipeline@sha256:x" },
      start() {
        if (state.phase !== "idle") throw new Error("a Container is already starting");
        const rec = record();
        state.launches += 1;
        const own = [...bindings].filter(([, h]) => h.runId === rec?.runId).map(([k]) => k);
        const launch: Launch = {
          id: state.launches,
          runId: rec?.runId ?? "?",
          ceiling: (rec?.startedAt ?? Date.now()) + PIPELINE_MAX_RUN_MS,
          launchedAt: Date.now(),
          bootMs: opts.bootMs(),
          own,
          rebound: [],
          residual: false,
          waiters: [],
        };
        state.launch = launch;
        state.phase = "booting";
        if (launch.bootMs !== null) setTimeout(() => up(launch), launch.bootMs);
      },
      monitor: () =>
        L(
          new Promise<void>((resolve, reject) => {
            if (state.launch === null) reject(new Error("not running"));
            else state.launch.waiters.push({ resolve, reject });
          }),
        ),
      destroy: (_e?: unknown) =>
        L(
          (async () => {
            state.destroys += 1;
            const l = state.launch;
            if (state.phase === "running" && l !== null) {
              if (opts.destroyRunningThrows?.() ?? false) throw new Error("destroy failed");
              end(l, false, new Error("destroyed"));
              return;
            }
            if (state.phase === "booting" && l !== null && (opts.destroyCancelsBoot?.() ?? false)) {
              end(l, false, new Error("destroyed while booting"));
              return;
            }
            if (opts.destroyIdleThrows?.() ?? false) throw new Error("no container to destroy");
          })(),
        ),
      setInactivityTimeout: (_ms: number) =>
        L(
          new Promise<void>((resolve) => {
            const poll = () => (state.phase === "running" ? resolve() : setTimeout(poll, 1_000));
            poll();
          }),
        ),
      interceptOutboundHttp: (host: string, h: Handler) => register(`http ${host}`, h),
      interceptOutboundHttps: (host: string, h: Handler) => register(`https ${host}`, h),
      interceptAllOutboundHttp: (h: Handler) => register("http *", h),
    };
    const exports = {
      Egress: (o: { props: { runId: string } }) => ({ kind: "egress", runId: o.props.runId }),
      EgressDeny: { kind: "deny" },
      RunResult: (o: { props: { runId: string } }) => ({ kind: "result", runId: o.props.runId }),
    };
    return {
      container,
      id: { toString: () => "do-id" },
      storage: {
        get: (k: string) => L(Promise.resolve(storage.get(k))),
        put: (k: string, v: unknown) => L(Promise.resolve(void storage.set(k, v))),
        delete: (k: string | string[]) =>
          L(
            Promise.resolve(
              Array.isArray(k) ? k.filter((x) => storage.delete(x)).length : storage.delete(k),
            ),
          ),
        list: (o: { prefix?: string }) =>
          L(Promise.resolve(new Map([...storage].filter(([k]) => k.startsWith(o.prefix ?? ""))))),
        setAlarm: (at: number) =>
          L(
            Promise.resolve().then(() => {
              alarmState.at = at;
            }),
          ),
        deleteAlarm: () =>
          L(
            Promise.resolve().then(() => {
              alarmState.at = null;
            }),
          ),
      },
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
      waitUntil: () => {},
      exports,
    };
  };
  let summaryTo: (runId: string, exitCode: number) => void = () => {};
  /** The boot completes: the Container runs, then posts its summary through
   * ITS run-result intercept (whatever run that is bound to now) and exits. */
  const up = (launch: Launch) => {
    if (state.launch !== launch || state.phase !== "booting") return;
    state.phase = "running";
    check("boot-complete");
    if (opts.runMs === undefined) return;
    const runMs = opts.runMs();
    const code = opts.exitCode?.() ?? 0;
    setTimeout(
      () => {
        if (state.launch !== launch || state.phase !== "running") return;
        const h = bindings.get(`http ${PIPELINE_RESULT_HOST}`);
        if (h?.kind === "result" && h.runId !== undefined) summaryTo(h.runId, code);
      },
      Math.max(0, runMs - 500),
    );
    setTimeout(() => {
      if (state.launch !== launch || state.phase !== "running") return;
      end(launch, code === 0, Object.assign(new Error("exit"), { exitCode: code }));
    }, runMs);
  };
  return {
    state,
    storage,
    alarmState,
    bindings,
    violations,
    residuals,
    stats,
    check,
    record,
    makeCtx,
    /** (c) a new Durable Object instance; the old one's calls never answer. */
    evict() {
      state.gen += 1;
    },
    finishBoot() {
      if (state.launch !== null) up(state.launch);
    },
    onSummary(fn: (runId: string, exitCode: number) => void) {
      summaryTo = fn;
    },
  };
}

type Model = ReturnType<typeof runtimeModel>;
type Pipeline = InstanceType<typeof import("../../src/pipeline/worker.js").PipelineContainer>;

async function instance(m: Model): Promise<Pipeline> {
  const { PipelineContainer } = await import("../../src/pipeline/worker.js");
  return new PipelineContainer(m.makeCtx() as never, ENV as never);
}

/** (a) fires the alarm when due: cleared first, retried on a throw. */
async function fireAlarm(m: Model, pipeline: Pipeline) {
  m.alarmState.at = null;
  m.stats.alarmsFired += 1;
  try {
    await pipeline.alarm();
    m.alarmState.attempt = 0;
    m.alarmState.retryPending = false;
  } catch {
    m.stats.alarmThrows += 1;
    m.alarmState.attempt += 1;
    if (m.alarmState.attempt > ALARM_RETRIES) {
      m.alarmState.attempt = 0;
      m.alarmState.retryPending = false;
      m.alarmState.gaveUp += 1;
    } else if (m.alarmState.at === null) {
      m.alarmState.at = Date.now() + alarmBackoffMs(m.alarmState.attempt);
      m.alarmState.retryPending = true;
    }
  }
  m.check("after-alarm");
}

async function advance(m: Model, current: () => Pipeline, ms: number) {
  const target = Date.now() + ms;
  for (let guard = 0; guard < 100_000; guard += 1) {
    const due = m.alarmState.at;
    if (due === null || due > target) break;
    await vi.advanceTimersByTimeAsync(Math.max(0, due - Date.now()));
    if (m.alarmState.at === null || m.alarmState.at > Date.now()) continue;
    await fireAlarm(m, current());
  }
  await vi.advanceTimersByTimeAsync(Math.max(0, target - Date.now()));
  m.check("advance");
}

afterEach(() => {
  vi.useRealTimers();
});

describe("#908 (a) alarm semantics of the model", () => {
  it("a fired alarm is cleared; a throwing handler is retried 6 times (2 s … 64 s), then gone", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const m = runtimeModel({ bootMs: () => 1 });
    const calls: number[] = [];
    const fake = {
      alarm: async () => {
        calls.push(Date.now());
        throw new Error("boom");
      },
    } as unknown as Pipeline;
    m.alarmState.at = Date.now() + 1_000;
    await advance(m, () => fake, 10 * 60_000);
    expect(calls.length).toBe(1 + ALARM_RETRIES);
    const gaps = calls.slice(1).map((t, i) => t - (calls[i] ?? 0));
    expect(gaps).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 64_000]);
    expect(m.alarmState.at).toBeNull();
    expect(m.alarmState.gaveUp).toBe(1);
    expect(RETRY_WINDOW_MS).toBe(126_000);
  });
});

/** start → 202 at ~121 s while the boot goes on. */
async function startBooting(m: Model, pipeline: Pipeline, runId: string) {
  const first = pipeline.start({ ...SPEC, runId });
  await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
  await expect(first).resolves.toMatchObject({ status: 202 });
  expect(m.state.phase).toBe("booting");
  return (m.record()?.startedAt ?? 0) + PIPELINE_MAX_RUN_MS;
}

describe("#908 (b) intercepts belong to their own run", () => {
  it("a start refused inside the boot grace of a stopped run re-binds nothing; after a normal boot the next run re-binds every intercept to its runId", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const m = runtimeModel({ bootMs: () => 200_000, runMs: () => 60_000 });
    let pipeline = await instance(m);
    m.onSummary((runId, exitCode) => {
      void pipeline.recordSummary(runId, summary(exitCode));
    });
    const cur = () => pipeline;
    await startBooting(m, pipeline, "a");
    const ownA = m.state.launch?.own ?? [];
    expect(ownA.length).toBeGreaterThan(3);
    expect(ownA).toContain(`http ${PIPELINE_RESULT_HOST}`);
    // Open and still booting inside the grace: 409 booting (not
    // stop_required: the operator waits instead of stopping a boot).
    await expect(pipeline.start({ ...SPEC, runId: "early" })).resolves.toMatchObject({
      status: 409,
      body: { error: "booting" },
    });
    await pipeline.stop();
    // Inside the grace: 409 booting, nothing re-bound.
    await expect(pipeline.start({ ...SPEC, runId: "b" })).resolves.toMatchObject({
      status: 409,
      body: { error: "booting" },
    });
    await advance(m, cur, 60_000);
    expect(m.stats.rebinds).toBe(0);
    // The boot completes (200 s < grace): the watch destroys it.
    await advance(m, cur, 200_000);
    expect(m.state.phase).toBe("idle");
    pipeline = await instance(m);
    const b = pipeline.start({ ...SPEC, runId: "c" });
    await advance(m, cur, 250_000);
    await expect(b).resolves.toMatchObject({ status: 202 });
    expect(m.state.launch?.runId).toBe("c");
    expect(m.state.launch?.own.sort()).toEqual([...ownA].sort());
    for (const k of ownA) expect(m.bindings.get(k)?.runId).toBe("c");
    await advance(m, cur, 30 * 60_000);
    expect(m.violations).toEqual([]);
    expect(m.residuals).toEqual([]);
  });

  it("residual by design: a boot longer than the 360 s grace after an unconfirmed stop can be re-bound — the start fails, the record stays the old run, and the re-bound intercepts never forward", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const m = runtimeModel({ bootMs: () => PIPELINE_START_BOOT_GRACE_MS + 120_000 });
    const pipeline = await instance(m);
    const cur = () => pipeline;
    const ceilingA = await startBooting(m, pipeline, "a");
    await pipeline.stop();
    const startedA = m.record()?.startedAt ?? 0;
    await advance(m, cur, startedA + PIPELINE_START_BOOT_GRACE_MS + 1_000 - Date.now());
    expect(m.state.phase).toBe("booting");
    const b = pipeline.start({ ...SPEC, runId: "b" });
    await advance(m, cur, 5_000);
    await expect(b).resolves.toMatchObject({ status: 503, body: { error: "start_failed" } });
    expect(m.record()?.runId).toBe("a");
    expect(m.residuals.map((l) => l.runId)).toEqual(["a"]);
    // a's Container carries b's intercepts; b is not the stored run → locked.
    expect(m.bindings.get(`http ${PIPELINE_RESULT_HOST}`)?.runId).toBe("b");
    expect(egressPhaseFor(m.record() ?? null, "b")).toBe("locked");
    // It still has a's watch alarm and is destroyed once it comes up.
    expect(m.alarmState.at).not.toBeNull();
    expect(m.alarmState.at ?? Infinity).toBeLessThanOrEqual(ceilingA);
    await advance(m, cur, 5 * 60_000);
    expect(m.state.phase).toBe("idle");
    expect(m.violations).toEqual([]);
  });
});

describe("#908 targeted: an alarm during a start in the last 30 s before the stored run's ceiling", () => {
  it("re-arms at most at that ceiling; the Container that comes up meanwhile is destroyed at its ceiling", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    // a's boot ends when the test says so; b's intercept calls take 300 ms each.
    let interceptMs = 0;
    const m = runtimeModel({ bootMs: () => null, interceptMs: () => interceptMs });
    const pipeline = await instance(m);
    const cur = () => pipeline;
    const ceiling = await startBooting(m, pipeline, "a");
    // The watch alarm comes every 30 s after the stop (capped at the
    // ceiling): stop at a moment that puts one 15 s before the ceiling.
    const offset = (ceiling - Date.now()) % PIPELINE_SETTLE_MS;
    await vi.advanceTimersByTimeAsync((offset - 15_000 + PIPELINE_SETTLE_MS) % PIPELINE_SETTLE_MS);
    await pipeline.stop();
    await advance(m, cur, ceiling - 20_000 - Date.now());
    const due = m.alarmState.at ?? 0;
    expect(due).toBe(ceiling - 15_000);
    // A start begins 1 s before that alarm (past the grace: it proceeds).
    await vi.advanceTimersByTimeAsync(due - 1_000 - Date.now());
    interceptMs = 300;
    const b = pipeline.start({ ...SPEC, runId: "b" });
    await vi.advanceTimersByTimeAsync(0);
    // The alarm fires during the intercept registration.
    await advance(m, cur, 1_500);
    expect(m.stats.alarmsFired).toBeGreaterThan(0);
    const rearmed = m.alarmState.at;
    expect(rearmed).not.toBeNull();
    expect(rearmed ?? Infinity).toBeLessThanOrEqual(ceiling);
    // a's Container comes up while the start still runs.
    m.finishBoot();
    m.check("a-up");
    await advance(m, cur, 20_000);
    await expect(b).resolves.toMatchObject({ status: 503, body: { error: "start_failed" } });
    await advance(m, cur, ceiling + 1_000 - Date.now());
    expect(m.state.phase).toBe("idle");
    expect(m.violations).toEqual([]);
    expect(m.residuals.map((l) => l.runId)).toEqual(["a"]);
  }, 60_000);
});

describe("#908 (c) an eviction during a start aborts it", () => {
  for (const [label, afterMs] of [
    ["during the intercept registration", 1_000],
    ["while start() waits for the boot (setInactivityTimeout)", 30_000],
  ] as const)
    it(`evicted ${label}: no Container without its ceiling, the next instance stops and restarts`, async () => {
      vi.useFakeTimers({ now: 1_000_000 });
      const m = runtimeModel({
        bootMs: () => 90_000,
        runMs: () => 10 * 60_000,
        interceptMs: () => 100,
      });
      let pipeline = await instance(m);
      m.onSummary((runId, exitCode) => {
        void pipeline.recordSummary(runId, summary(exitCode));
      });
      const cur = () => pipeline;
      // Never awaited: the evicted instance's start may never settle.
      void pipeline.start({ ...SPEC, runId: "a" });
      await advance(m, cur, afterMs);
      m.evict();
      pipeline = await instance(m);
      await advance(m, cur, 2 * PIPELINE_START_STEP_TIMEOUT_MS);
      // The evicted start may still resume on its own step timer, but none
      // of its runtime calls answers any more.
      expect(m.stats.deadCalls).toBeGreaterThan(0);
      // The new instance has no StartGate set: status answers, the record
      // (if written) is closed by evidence or watched.
      await pipeline.status();
      await advance(m, cur, PIPELINE_MAX_RUN_MS + 10 * 60_000);
      expect(m.state.phase).toBe("idle");
      const r = pipeline.start({ ...SPEC, runId: "b" });
      await advance(m, cur, 3 * 60_000);
      await expect(r).resolves.toMatchObject({ status: 202 });
      await advance(m, cur, 30 * 60_000);
      expect(m.violations).toEqual([]);
    });
});

describe("#908 (d) destroy() of a running Container throws", () => {
  it("at the ceiling: the alarm retries until destroy() succeeds (overrun ≤ the retry window)", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    let fails = 3;
    const m = runtimeModel({
      bootMs: () => 5_000,
      runMs: () => 2 * PIPELINE_MAX_RUN_MS,
      destroyRunningThrows: () => fails-- > 0,
    });
    const pipeline = await instance(m);
    const cur = () => pipeline;
    const r = pipeline.start({ ...SPEC, runId: "a" });
    await advance(m, cur, 10_000);
    await expect(r).resolves.toMatchObject({ status: 202 });
    await advance(m, cur, PIPELINE_MAX_RUN_MS + 5 * 60_000);
    expect(m.state.phase).toBe("idle");
    expect(m.stats.alarmThrows).toBe(3);
    expect(m.stats.maxOverrunMs).toBeLessThanOrEqual(2_000 + 4_000 + 8_000);
    expect(m.record()?.outcome).toBe("timed_out");
    expect(m.violations).toEqual([]);
  });

  it("an operator stop that throws keeps the ceiling; the next alarm destroys the Container", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    let fails = 1;
    const m = runtimeModel({
      bootMs: () => 5_000,
      runMs: () => 2 * PIPELINE_MAX_RUN_MS,
      destroyRunningThrows: () => fails-- > 0,
    });
    const pipeline = await instance(m);
    const cur = () => pipeline;
    const r = pipeline.start({ ...SPEC, runId: "a" });
    await advance(m, cur, 10_000);
    await expect(r).resolves.toMatchObject({ status: 202 });
    await advance(m, cur, 60_000);
    await expect(pipeline.stop()).rejects.toThrow("destroy failed");
    // The record is closed `stopped` (written before destroy()), the
    // Container still runs, and its ceiling alarm is still armed.
    expect(m.state.phase).toBe("running");
    expect(m.record()?.outcome).toBe("stopped");
    expect(m.alarmState.at).toBe(ceilingOf(m));
    // A second stop destroys it (the runbook: on a 5xx stop, stop again).
    await expect(pipeline.stop()).resolves.toMatchObject({ ok: true, wasRunning: true });
    expect(m.state.phase).toBe("idle");
    expect(m.alarmState.at).toBeNull();
    expect(m.violations).toEqual([]);
  });

  it("an operator stop that throws, never repeated: the ceiling alarm destroys the Container", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    let fails = 1;
    const m = runtimeModel({
      bootMs: () => 5_000,
      runMs: () => 2 * PIPELINE_MAX_RUN_MS,
      destroyRunningThrows: () => fails-- > 0,
    });
    const pipeline = await instance(m);
    const cur = () => pipeline;
    const r = pipeline.start({ ...SPEC, runId: "a" });
    await advance(m, cur, 10_000);
    await expect(r).resolves.toMatchObject({ status: 202 });
    await expect(pipeline.stop()).rejects.toThrow("destroy failed");
    const ceiling = ceilingOf(m);
    await advance(m, cur, ceiling - 1_000 - Date.now());
    expect(m.state.phase).toBe("running");
    await advance(m, cur, 2_000);
    expect(m.state.phase).toBe("idle");
    expect(m.record()?.outcome).toBe("stopped");
    expect(m.violations).toEqual([]);
  });
});

const ceilingOf = (m: Model) => (m.record()?.startedAt ?? 0) + PIPELINE_MAX_RUN_MS;

function summary(exitCode: number): RunSummary {
  return {
    schema: RUN_SUMMARY_SCHEMA,
    exitCode,
    status: null,
    nodes: null,
    edges: null,
    gate: null,
    duration: 1,
  };
}

/** mulberry32: a small seeded PRNG (reproducible sequences). */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const logUniform = (rng: () => number, lo: number, hi: number) =>
  Math.round(lo * (hi / lo) ** rng());

interface SequenceResult {
  failures: string[];
  residuals: number;
  stats: Model["stats"];
}

async function randomSequence(seed: number, events: number): Promise<SequenceResult> {
  const rng = prng(seed);
  vi.useFakeTimers({ now: 1_000_000 });
  const m = runtimeModel({
    // Up to 15 min (< the 90-min ceiling); ~13 % outlive the 360 s grace.
    bootMs: () => logUniform(rng, 1_000, 15 * 60_000),
    runMs: () => logUniform(rng, 1_000, 2 * PIPELINE_MAX_RUN_MS),
    exitCode: () => (rng() < 0.8 ? 0 : 1),
    destroyCancelsBoot: () => rng() < 0.5,
    destroyIdleThrows: () => rng() < 0.3,
    destroyRunningThrows: () => rng() < 0.4,
    // Mostly fast; 2 % hang past the 120 s step limit.
    interceptMs: () => (rng() < 0.02 ? 200_000 : logUniform(rng, 1, 2_000)),
  });
  let pipeline = await instance(m);
  const cur = () => pipeline;
  m.onSummary((runId, exitCode) => {
    void pipeline.recordSummary(runId, summary(exitCode)).catch(() => {});
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const trace: string[] = [];
  try {
    for (let i = 0; i < events; i += 1) {
      const r = rng();
      if (r < 0.22) {
        trace.push("start");
        // An evicted instance's start never settles: not awaited.
        void pipeline.start({ ...SPEC, runId: `s${seed}-${i}` }).catch(() => {});
        await vi.advanceTimersByTimeAsync(0);
      } else if (r < 0.45) {
        trace.push("stop");
        await pipeline.stop().catch(() => trace.push("(stop threw)"));
      } else if (r < 0.58) {
        trace.push("status");
        await pipeline.status();
      } else if (r < 0.65) {
        // (c) any time, also during a start.
        trace.push("evict");
        m.evict();
        pipeline = await instance(m);
      } else {
        const ms = logUniform(rng, 1_000, 10 * 60_000);
        trace.push(`+${Math.round(ms / 1000)}s`);
        await advance(m, cur, ms);
      }
      m.check(`after ${trace.at(-1)}`);
      if (m.violations.length > 0) break;
    }
    await advance(m, cur, PIPELINE_MAX_RUN_MS + 30 * 60_000);
    if (m.state.phase !== "idle") m.violations.push(`end: still ${m.state.phase}`);
    if (m.alarmState.gaveUp > 0) m.violations.push(`alarm gave up ${m.alarmState.gaveUp}×`);
  } finally {
    log.mockRestore();
    vi.useRealTimers();
  }
  return {
    failures:
      m.violations.length === 0 ? [] : [`seed ${seed}: ${trace.join(" ")}`, ...m.violations],
    residuals: m.residuals.length,
    stats: m.stats,
  };
}

describe("#908 property: the hardened model", () => {
  it("random start/stop/status/evict(any time)/time sequences: ceiling, own-runId intercepts, no open foreign intercept", async () => {
    const failures: string[] = [];
    let residuals = 0;
    let throws = 0;
    let rebinds = 0;
    let late = 0;
    let adopted = 0;
    const SEEDS = 200;
    for (let seed = 1; seed <= SEEDS && failures.length === 0; seed += 1) {
      const r = await randomSequence(seed, 40);
      failures.push(...r.failures);
      residuals += r.residuals;
      throws += r.stats.alarmThrows;
      rebinds += r.stats.rebinds;
      late += r.stats.lateLandings;
      adopted += r.stats.residualOpen > 0 ? 1 : 0;
    }
    expect(failures.slice(0, 8)).toEqual([]);
    // The generator reaches the paths it is meant to exercise.
    expect(throws).toBeGreaterThan(0);
    expect(rebinds).toBeGreaterThan(0);
    expect(residuals).toBeGreaterThan(0);
    expect(late).toBeGreaterThan(0);
    // No seed reaches the residual's worst case (adopted by an open run).
    expect(adopted).toBe(0);
    console.info(
      `#908 property: ${SEEDS} seeds, alarm throws ${throws}, re-binds ${rebinds}, residual launches ${residuals} (adopted by an open run in ${adopted} seeds), late landings ${late}`,
    );
  }, 240_000);
});
