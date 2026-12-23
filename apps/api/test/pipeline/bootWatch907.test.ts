// #907 review (Refs #901, #906): a Container that may still be booting must
// never run without its ceiling.
//  M1  a SECOND (N-th) stop of a run stopped while unconfirmed used to find
//      `endedAt` set, take the deleteAlarmIfRun path and delete the 30 s
//      watch alarm: a Container finishing its boot afterwards had no ceiling
//      (start, 202 while booting 200 s, stop, stop again, boot completes →
//      running with alarm = null);
//  (2) a start inside the boot grace of a run stopped while unconfirmed is
//      refused (409 booting + retryAfter), so a booting Container is never
//      re-bound to a new run;
//  (3) runId tombstones are pruned (TTL and a cap);
//  (4) the alarm during a start never re-arms past the stored run's ceiling;
//  (5) property: random sequences of start / stop / alarm / status /
//      summary / boot-complete / exit / eviction keep "whenever a Container
//      is booting or running, the alarm is set ≤ its run's ceiling" and no
//      Container runs past its ceiling.

import { afterEach, describe, expect, it, vi } from "vitest";
import { PIPELINE_MAX_RUN_MS } from "../../src/pipeline/container-env.js";
import {
  PIPELINE_SETTLE_MS,
  PIPELINE_START_BOOT_GRACE_MS,
  PIPELINE_START_STEP_TIMEOUT_MS,
  type PipelineRunRecord,
  pipelineAlarm,
  RUN_ID_TOMBSTONE_KEEP,
  RUN_ID_TOMBSTONE_TTL_MS,
  tombstonesToPrune,
} from "../../src/pipeline/container-run.js";
import { RUN_SUMMARY_SCHEMA } from "../../src/pipeline/run-result.js";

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
const SPEC = {
  runId: "first-after-deploy",
  lane: "background" as const,
  args: ["--theme", "Flash Attention"],
};

interface Launch {
  id: number;
  runId: string;
  ceiling: number;
  waiters: Array<{ resolve: () => void; reject: (e: unknown) => void }>;
}

/**
 * Runtime model. `start()` launches a boot of `bootMs()`; `destroy()` of a
 * booting Container cancels the boot only when `destroyCancelsBoot()` (worst
 * case: never) and may throw when nothing runs (`destroyThrows()`); a
 * second `start()` while one is booting or running throws; once up, the
 * Container posts its summary and exits after `runMs()` (unless destroyed);
 * `monitor()` settles with the launch's end; `setInactivityTimeout`
 * resolves once the Container runs. `violations` collects every moment a
 * booting/running Container had no alarm ≤ its run's ceiling, or ran past
 * that ceiling.
 */
function fakeRuntime(opts: {
  bootMs: () => number;
  runMs?: () => number;
  exitCode?: () => number;
  destroyCancelsBoot?: () => boolean;
  destroyThrows?: () => boolean;
  onUp?: (launch: Launch) => void;
}) {
  const state = {
    phase: "idle" as "idle" | "booting" | "running",
    launches: 0,
    destroys: 0,
    launch: null as Launch | null,
  };
  const storage = new Map<string, unknown>();
  let alarm: number | null = null;
  const calls: string[] = [];
  const violations: string[] = [];
  const end = (launch: Launch, ok: boolean, error?: unknown) => {
    if (state.launch !== launch) return;
    state.phase = "idle";
    state.launch = null;
    for (const w of launch.waiters) ok ? w.resolve() : w.reject(error);
  };
  const check = (where: string) => {
    const l = state.launch;
    if (l === null || state.phase === "idle") return;
    const now = Date.now();
    if (alarm === null || alarm > l.ceiling)
      violations.push(
        `${where} t=${now}: ${state.phase} ${l.runId} ceiling=${l.ceiling} alarm=${alarm}`,
      );
    if (state.phase === "running" && now > l.ceiling)
      violations.push(`${where} t=${now}: ${l.runId} running past its ceiling ${l.ceiling}`);
  };
  const container = {
    get running() {
      return state.phase === "running";
    },
    images: { base: "registry/pipeline@sha256:x" },
    start() {
      if (state.phase !== "idle") throw new Error("a Container is already starting");
      const rec = storage.get("run") as PipelineRunRecord | undefined;
      state.launches += 1;
      const launch: Launch = {
        id: state.launches,
        runId: rec?.runId ?? "?",
        ceiling: (rec?.startedAt ?? Date.now()) + PIPELINE_MAX_RUN_MS,
        waiters: [],
      };
      state.launch = launch;
      state.phase = "booting";
      setTimeout(() => {
        if (state.launch !== launch || state.phase !== "booting") return;
        state.phase = "running";
        check("boot-complete");
        opts.onUp?.(launch);
        if (opts.runMs === undefined) return;
        const runMs = opts.runMs();
        const code = opts.exitCode?.() ?? 0;
        setTimeout(
          () => {
            if (state.launch === launch && state.phase === "running") summaryHook(launch, code);
          },
          Math.max(0, runMs - 500),
        );
        setTimeout(() => {
          if (state.launch !== launch || state.phase !== "running") return;
          end(launch, code === 0, Object.assign(new Error("exit"), { exitCode: code }));
        }, runMs);
      }, opts.bootMs());
    },
    monitor: () =>
      new Promise<void>((resolve, reject) => {
        if (state.launch === null) reject(new Error("not running"));
        else state.launch.waiters.push({ resolve, reject });
      }),
    destroy: async () => {
      state.destroys += 1;
      const l = state.launch;
      if (state.phase === "running" && l !== null) {
        end(l, false, new Error("destroyed"));
        return;
      }
      if (state.phase === "booting" && l !== null && (opts.destroyCancelsBoot?.() ?? false)) {
        end(l, false, new Error("destroyed while booting"));
        return;
      }
      if (opts.destroyThrows?.() ?? false) throw new Error("no container to destroy");
    },
    setInactivityTimeout: (_ms: number) =>
      new Promise<void>((resolve) => {
        const poll = () => (state.phase === "running" ? resolve() : setTimeout(poll, 100));
        poll();
      }),
    interceptOutboundHttp: async (h: string) => {
      calls.push(`http ${h}`);
    },
    interceptOutboundHttps: async (h: string) => {
      calls.push(`https ${h}`);
    },
    interceptAllOutboundHttp: async () => {
      calls.push("all");
    },
  };
  let summaryHook: (launch: Launch, exitCode: number) => void = () => {};
  const exports = {
    Egress: vi.fn((_o: { props: Record<string, string> }) => ({}) as never),
    EgressDeny: {},
    RunResult: vi.fn((_o: { props: Record<string, string> }) => ({}) as never),
  };
  const ctx = {
    container,
    id: { toString: () => "do-id" },
    storage: {
      get: async (k: string) => storage.get(k),
      put: async (k: string, v: unknown) => {
        storage.set(k, v);
      },
      delete: async (k: string | string[]) => {
        if (Array.isArray(k)) {
          if (k.length > 128) throw new Error("delete: at most 128 keys");
          let n = 0;
          for (const key of k) if (storage.delete(key)) n += 1;
          return n;
        }
        return storage.delete(k);
      },
      list: async (o: { prefix?: string }) =>
        new Map([...storage].filter(([k]) => k.startsWith(o.prefix ?? ""))),
      setAlarm: async (at: number) => {
        alarm = at;
      },
      deleteAlarm: async () => {
        alarm = null;
      },
    },
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
    waitUntil: () => {},
    exports,
  };
  const store = {
    get: async () => (storage.get("run") as PipelineRunRecord | undefined) ?? null,
    put: (r: PipelineRunRecord) => ctx.storage.put("run", r),
    clear: async () => {
      await ctx.storage.delete("run");
    },
    setAlarm: (at: number) => ctx.storage.setAlarm(at),
    deleteAlarm: () => ctx.storage.deleteAlarm(),
  };
  return {
    state,
    ctx,
    store,
    calls,
    storage,
    violations,
    check,
    record: () => storage.get("run") as PipelineRunRecord | undefined,
    get alarm() {
      return alarm;
    },
    onSummary(fn: (launch: Launch, exitCode: number) => void) {
      summaryHook = fn;
    },
  };
}

type Runtime = ReturnType<typeof fakeRuntime>;

async function instance(rt: Runtime) {
  const { PipelineContainer } = await import("../../src/pipeline/worker.js");
  return new PipelineContainer(rt.ctx as never, ENV as never);
}

/** Advances `ms`, firing the alarm each time it falls due (like the runtime). */
async function advance(rt: Runtime, pipeline: { alarm(): Promise<void> }, ms: number) {
  const target = Date.now() + ms;
  for (let guard = 0; guard < 100_000; guard += 1) {
    const due = rt.alarm;
    if (due === null || due > target) break;
    await vi.advanceTimersByTimeAsync(Math.max(0, due - Date.now()));
    rt.check("before-alarm");
    await pipeline.alarm();
    rt.check("after-alarm");
  }
  await vi.advanceTimersByTimeAsync(Math.max(0, target - Date.now()));
  rt.check("advance");
}

/** start → 202 at ~121 s while the boot (`bootMs`) goes on. */
async function startBooting(rt: Runtime, pipeline: Awaited<ReturnType<typeof instance>>) {
  const first = pipeline.start(SPEC);
  await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
  await expect(first).resolves.toMatchObject({ status: 202 });
  expect(rt.state.phase).toBe("booting");
  return (rt.record()?.startedAt ?? 0) + PIPELINE_MAX_RUN_MS;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("#907 M1: a second stop keeps the boot watch", () => {
  it("counterexample: start, 202 while booting 200 s, stop, stop again, boot completes → destroyed", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: () => 200_000 });
    const pipeline = await instance(rt);
    const ceiling = await startBooting(rt, pipeline);
    await expect(pipeline.stop()).resolves.toMatchObject({ ok: true, wasRunning: false });
    const afterFirst = rt.record();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pipeline.stop()).resolves.toMatchObject({ ok: true, wasRunning: false });
    // The second stop destroys again (best effort) and keeps the record as
    // the first stop wrote it…
    expect(rt.state.destroys).toBe(2);
    expect(rt.record()).toEqual(afterFirst);
    // …and the watch alarm stays armed (before: deleted → null).
    expect(rt.alarm).toBe(Math.min(ceiling, Date.now() + PIPELINE_SETTLE_MS));
    // The boot completes after both stops.
    await advance(rt, pipeline, 200_000);
    expect(rt.violations).toEqual([]);
    expect(rt.state.phase).toBe("idle");
    expect(rt.record()?.outcome).toBe("stopped");
  });

  it("N stops (here 6, some after the watch re-armed) are idempotent", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: () => 300_000, destroyThrows: () => true });
    const pipeline = await instance(rt);
    const ceiling = await startBooting(rt, pipeline);
    await pipeline.stop();
    const afterFirst = rt.record();
    for (let i = 0; i < 5; i += 1) {
      await advance(rt, pipeline, 17_000);
      // destroy() throws while nothing runs: still ok, still watched.
      await expect(pipeline.stop()).resolves.toMatchObject({ ok: true, wasRunning: false });
      expect(rt.record()).toEqual(afterFirst);
      expect(rt.alarm).not.toBeNull();
      expect(rt.alarm).toBeLessThanOrEqual(Math.min(ceiling, Date.now() + PIPELINE_SETTLE_MS));
    }
    await advance(rt, pipeline, 300_000);
    expect(rt.violations).toEqual([]);
    expect(rt.state.phase).toBe("idle");
  });

  it("a stop after the Container came up destroys it and only then ends the watch", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: () => 200_000 });
    const pipeline = await instance(rt);
    await startBooting(rt, pipeline);
    await pipeline.stop();
    // Comes up between two watch alarms; the operator stops again first.
    await vi.advanceTimersByTimeAsync(80_000 - 1_000 + 1);
    expect(rt.state.phase).toBe("running");
    await expect(pipeline.stop()).resolves.toMatchObject({ ok: true, wasRunning: true });
    expect(rt.state.phase).toBe("idle");
    expect(rt.alarm).toBeNull();
  });
});

describe("#907 (2): a start inside the boot grace of a stopped-unconfirmed run is refused", () => {
  it("409 booting + retryAfter, nothing registered or written; after the grace it may go through", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: () => 200_000 });
    const pipeline = await instance(rt);
    await startBooting(rt, pipeline);
    const startedAt = rt.record()?.startedAt ?? 0;
    await pipeline.stop();
    const stopped = rt.record();
    const alarm = rt.alarm;
    const calls = rt.calls.length;
    const r = await pipeline.start({ ...SPEC, runId: "retry-after-stop" });
    expect(r).toEqual({
      status: 409,
      body: {
        ok: false,
        error: "booting",
        retryAfter: Math.ceil((startedAt + PIPELINE_START_BOOT_GRACE_MS - Date.now()) / 1000),
      },
    });
    // The booting Container is not re-bound: no intercept, record, alarm or start().
    expect(rt.calls.length).toBe(calls);
    expect(rt.record()).toEqual(stopped);
    expect(rt.alarm).toBe(alarm);
    expect(rt.state.launches).toBe(1);
    // Past the grace (the watch destroyed the late boot meanwhile) a start goes through.
    await advance(rt, pipeline, startedAt + PIPELINE_START_BOOT_GRACE_MS + 1_000 - Date.now());
    expect(rt.state.phase).toBe("idle");
    const later = pipeline.start({ ...SPEC, runId: "after-grace" });
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await expect(later).resolves.toMatchObject({ status: 202 });
    expect(rt.violations).toEqual([]);
  });
});

describe("#907 (3): runId tombstones are bounded", () => {
  it("tombstonesToPrune: expired and non-time values go, then all but the newest KEEP", () => {
    const now = 10 * RUN_ID_TOMBSTONE_TTL_MS;
    const entries: Array<[string, unknown]> = [
      ["consumed-run:old", now - RUN_ID_TOMBSTONE_TTL_MS - 1],
      ["consumed-run:edge", now - RUN_ID_TOMBSTONE_TTL_MS],
      ["consumed-run:legacy", true],
      ["consumed-run:new", now],
    ];
    expect(tombstonesToPrune(entries, now).sort()).toEqual([
      "consumed-run:legacy",
      "consumed-run:old",
    ]);
    const many: Array<[string, number]> = Array.from({ length: 5 }, (_, i) => [`k${i}`, now - i]);
    expect(tombstonesToPrune(many, now, 3).sort()).toEqual(["k3", "k4"]);
    expect(RUN_ID_TOMBSTONE_TTL_MS).toBeGreaterThan(PIPELINE_MAX_RUN_MS);
  });

  it("the Durable Object keeps at most KEEP tombstones and drops expired ones, newest kept", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: () => 1 });
    const pipeline = await instance(rt);
    const store = (
      pipeline as unknown as {
        store(): Required<import("../../src/pipeline/container-run.js").RunStore>;
      }
    ).store();
    const tomb = () => [...rt.storage.keys()].filter((k) => k.startsWith("consumed-run:"));
    await store.consumeRunId("first");
    await vi.advanceTimersByTimeAsync(RUN_ID_TOMBSTONE_TTL_MS + 1);
    await store.consumeRunId("second");
    expect(await store.runIdConsumed("first")).toBe(false);
    expect(await store.runIdConsumed("second")).toBe(true);
    for (let i = 0; i < RUN_ID_TOMBSTONE_KEEP + 150; i += 1) {
      await vi.advanceTimersByTimeAsync(1);
      await store.consumeRunId(`r${i}`);
    }
    expect(tomb().length).toBe(RUN_ID_TOMBSTONE_KEEP);
    expect(await store.runIdConsumed(`r${RUN_ID_TOMBSTONE_KEEP + 149}`)).toBe(true);
    expect(await store.runIdConsumed("r0")).toBe(false);
  });

  it("a failed prune never fails the consume", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: () => 1 });
    (rt.ctx.storage as { list: unknown }).list = async () => {
      throw new Error("list down");
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const pipeline = await instance(rt);
    const store = (
      pipeline as unknown as {
        store(): Required<import("../../src/pipeline/container-run.js").RunStore>;
      }
    ).store();
    await expect(store.consumeRunId("x")).resolves.toBeUndefined();
    expect(await store.runIdConsumed("x")).toBe(true);
    expect(log.mock.calls.some(([l]) => String(l).includes("tombstone prune failed"))).toBe(true);
    log.mockRestore();
  });
});

describe("#907 (4): the alarm during a start never re-arms past the stored run's ceiling", () => {
  it("open run 10 s before its ceiling, start in progress → alarm ≤ ceiling", async () => {
    const t0 = 1_000_000;
    vi.useFakeTimers({ now: t0 + PIPELINE_MAX_RUN_MS - 10_000 });
    let alarm: number | null = null;
    const record: PipelineRunRecord = { runId: "open", lane: "background", startedAt: t0 };
    await pipelineAlarm({
      container: { running: true } as never,
      store: {
        get: async () => record,
        put: async () => {},
        clear: async () => {},
        setAlarm: async (at) => {
          alarm = at;
        },
        deleteAlarm: async () => {
          alarm = null;
        },
      },
      gate: { starting: true },
      now: Date.now,
    });
    expect(alarm).toBe(t0 + PIPELINE_MAX_RUN_MS);
  });

  it("an ended run does not bound it (no 1 s loop)", async () => {
    vi.useFakeTimers({ now: 10 * PIPELINE_MAX_RUN_MS });
    let alarm: number | null = null;
    await pipelineAlarm({
      container: { running: false } as never,
      store: {
        get: async () => ({ runId: "old", lane: "background", startedAt: 0, endedAt: 1 }),
        put: async () => {},
        clear: async () => {},
        setAlarm: async (at) => {
          alarm = at;
        },
        deleteAlarm: async () => {},
      },
      gate: { starting: true },
      now: Date.now,
    });
    expect(alarm).toBe(Date.now() + PIPELINE_SETTLE_MS);
  });
});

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

/** log-uniform in [lo, hi] ms. */
const logUniform = (rng: () => number, lo: number, hi: number) =>
  Math.round(lo * (hi / lo) ** rng());

async function randomSequence(seed: number, events: number): Promise<string[]> {
  const rng = prng(seed);
  vi.useFakeTimers({ now: 1_000_000 });
  const rt = fakeRuntime({
    // Boots up to 15 min (< the 90-min ceiling): a boot that outlives the
    // ceiling is outside what the ceiling can promise.
    bootMs: () => logUniform(rng, 1_000, 15 * 60_000),
    // Some runs exceed the ceiling (the alarm must destroy them).
    runMs: () => logUniform(rng, 1_000, 2 * PIPELINE_MAX_RUN_MS),
    exitCode: () => (rng() < 0.8 ? 0 : 1),
    destroyCancelsBoot: () => rng() < 0.5,
    destroyThrows: () => rng() < 0.3,
  });
  let pipeline = await instance(rt);
  rt.onSummary((launch, exitCode) => {
    void pipeline.recordSummary(launch.runId, {
      schema: RUN_SUMMARY_SCHEMA,
      exitCode,
      status: null,
      nodes: null,
      edges: null,
      gate: null,
      duration: 1,
    });
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const pending: Array<Promise<unknown>> = [];
  let inFlight = 0;
  const trace: string[] = [];
  try {
    for (let i = 0; i < events; i += 1) {
      const r = rng();
      if (r < 0.22) {
        trace.push("start");
        inFlight += 1;
        pending.push(
          pipeline.start({ ...SPEC, runId: `s${seed}-${i}` }).finally(() => {
            inFlight -= 1;
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
      } else if (r < 0.47) {
        trace.push("stop");
        await pipeline.stop();
      } else if (r < 0.62) {
        trace.push("status");
        await pipeline.status();
      } else if (r < 0.67 && inFlight === 0) {
        // A new Durable Object instance (eviction, deploy): no gate, no monitor().
        trace.push("evict");
        pipeline = await instance(rt);
      } else {
        const ms = logUniform(rng, 1_000, 10 * 60_000);
        trace.push(`+${Math.round(ms / 1000)}s`);
        await advance(rt, pipeline, ms);
      }
      rt.check(`after ${trace.at(-1)}`);
      if (rt.violations.length > 0) break;
    }
    // Long enough for every boot, run and ceiling to play out.
    await advance(rt, pipeline, PIPELINE_MAX_RUN_MS + 30 * 60_000);
    await Promise.allSettled(pending);
    if (rt.state.phase !== "idle") rt.violations.push(`end: still ${rt.state.phase}`);
  } finally {
    log.mockRestore();
    vi.useRealTimers();
  }
  return rt.violations.length === 0 ? [] : [`seed ${seed}: ${trace.join(" ")}`, ...rt.violations];
}

describe("#907 (5) property: no Container without a ceiling", () => {
  it("random start/stop/alarm/status/summary/boot/exit/evict sequences keep the alarm ≤ ceiling while a Container boots or runs", async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 160 && failures.length === 0; seed += 1)
      failures.push(...(await randomSequence(seed, 36)));
    expect(failures.slice(0, 6)).toEqual([]);
  }, 120_000);
});
