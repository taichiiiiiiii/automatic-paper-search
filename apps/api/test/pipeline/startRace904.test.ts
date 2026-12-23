// PR #904 review (#901 follow-up): with the start outside
// blockConcurrencyWhile, a start can answer 202 while its Container is
// still booting (`running: false`; setInactivityTimeout bounded at 120 s).
// Counterexample: first boot 200 s, the operator's retry 202-at-121-s sees
// `running: false`, overwrites the record, its `container.start()` throws
// and the rollback deleted the ceiling alarm and closed the first run as
// `unknown` — the Container then came up at 200 s with no ceiling. These
// tests pin: the retry is refused while the first run may still be
// booting; the rollback never removes an open run's ceiling; an abandoned
// intercept registration stops; the R2 checks are bounded; the alarm
// during a start re-arms; and the Egress props built by start().

import { afterEach, describe, expect, it, vi } from "vitest";
import { PIPELINE_MAX_RUN_MS } from "../../src/pipeline/container-env.js";
import {
  PIPELINE_SETTLE_MS,
  PIPELINE_START_BOOT_GRACE_MS,
  PIPELINE_START_STEP_TIMEOUT_MS,
  type PipelineRunRecord,
  pipelineAlarm,
  startPipelineRun,
} from "../../src/pipeline/container-run.js";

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

/**
 * Runtime model: `start()` launches a boot of `bootMs`; a second `start()`
 * while one is booting or running throws (the runtime refuses it);
 * `setInactivityTimeout` resolves once the Container runs.
 */
function fakeRuntime(opts: { bootMs: number }) {
  const state = { running: false, launches: 0 };
  const storage = new Map<string, unknown>();
  let alarm: number | null = null;
  const calls: string[] = [];
  const container = {
    get running() {
      return state.running;
    },
    images: { base: "registry/pipeline@sha256:x" },
    start() {
      state.launches += 1;
      if (state.launches > 1) throw new Error("a Container is already starting");
      setTimeout(() => {
        state.running = true;
      }, opts.bootMs);
    },
    monitor: () => new Promise<void>(() => {}),
    destroy: async () => {
      state.running = false;
    },
    setInactivityTimeout: (_ms: number) =>
      new Promise<void>((resolve) => {
        const poll = () => (state.running ? resolve() : setTimeout(poll, 100));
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
      delete: async (k: string) => storage.delete(k),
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
    exports,
    record: () => storage.get("run") as PipelineRunRecord | undefined,
    get alarm() {
      return alarm;
    },
  };
}

async function instance(rt: ReturnType<typeof fakeRuntime>) {
  const { PipelineContainer } = await import("../../src/pipeline/worker.js");
  return new PipelineContainer(rt.ctx as never, ENV as never);
}

const entrypoints = {
  egressFor: () => ({}) as never,
  deny: {} as never,
  runResult: () => ({}) as never,
};

afterEach(() => {
  vi.useRealTimers();
});

describe("#904 review: a retry while the first Container is still booting", () => {
  it("counterexample bootMs=200 s: first 202 at ~121 s running=false, the retry is refused, the Container keeps its ceiling", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 200_000 });
    const pipeline = await instance(rt);
    const first = pipeline.start(SPEC);
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await expect(first).resolves.toMatchObject({ status: 202 });
    expect(rt.state.running).toBe(false);
    const firstStartedAt = rt.record()?.startedAt ?? 0;
    const ceiling = firstStartedAt + PIPELINE_MAX_RUN_MS;
    expect(rt.alarm).toBe(ceiling);
    // The operator sees running=false and retries with a fresh runId.
    const second = pipeline.start({ ...SPEC, runId: "retry-after-202" });
    await vi.advanceTimersByTimeAsync(1_000);
    // #906: a distinct 409 `booting` (with retryAfter), not `starting`.
    await expect(second).resolves.toMatchObject({ status: 409, body: { error: "booting" } });
    // Before the fix: the retry overwrote the record, start() threw, the
    // rollback deleted the alarm and closed the first run as unknown.
    expect(rt.state.launches).toBe(1);
    expect(rt.record()?.runId).toBe(SPEC.runId);
    expect(rt.record()?.endedAt).toBeUndefined();
    expect(rt.alarm).toBe(ceiling);
    // The first Container comes up at 200 s — with its ceiling alarm.
    await vi.advanceTimersByTimeAsync(80_000);
    expect(rt.state.running).toBe(true);
    expect(rt.alarm).not.toBeNull();
    expect(rt.alarm).toBeLessThanOrEqual(ceiling);
  });

  it("an open record without evidence older than the ceiling no longer blocks a start", async () => {
    // #906: past the boot grace but before the ceiling it is refused
    // (`stop_required`, bootGrace906.test.ts); past the ceiling it is not.
    let t = 1_000_000;
    const rt = fakeRuntime({ bootMs: 1 });
    await rt.store.put({ runId: "lost", lane: "background", startedAt: t });
    t += Math.max(PIPELINE_START_BOOT_GRACE_MS, PIPELINE_MAX_RUN_MS) + 1;
    vi.useFakeTimers({ now: t });
    const p = startPipelineRun(
      {
        container: rt.ctx.container,
        entrypoints,
        store: rt.store,
        env: ENV as never,
        gate: { starting: false },
        now: Date.now,
      },
      SPEC,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(p).resolves.toMatchObject({ status: 202 });
  });

  it("an open record that has been seen running (or has its summary) does not block: start() decides", async () => {
    const rt = fakeRuntime({ bootMs: 1 });
    const now = 5_000_000;
    await rt.store.put({
      runId: "ended-unobserved",
      lane: "background",
      startedAt: now - 1_000,
      runningSeenAt: now - 500,
    });
    vi.useFakeTimers({ now });
    const p = startPipelineRun(
      {
        container: rt.ctx.container,
        entrypoints,
        store: rt.store,
        env: ENV as never,
        gate: { starting: false },
        now: Date.now,
      },
      SPEC,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(p).resolves.toMatchObject({ status: 202 });
  });
});

describe("#904 review: container.start() throw rollback with an open previous run", () => {
  it("re-arms the previous run's alarm (min(ceiling, now + settle)) and keeps it open", async () => {
    const rt = fakeRuntime({ bootMs: 1 });
    rt.state.launches = 1; // the next start() throws
    const now = 9_000_000;
    const previous: PipelineRunRecord = {
      runId: "prev",
      lane: "background",
      startedAt: now - 1_000_000,
      runningSeenAt: now - 900_000,
    };
    await rt.store.put(previous);
    await rt.store.setAlarm(previous.startedAt + PIPELINE_MAX_RUN_MS);
    const r = await startPipelineRun(
      {
        container: rt.ctx.container,
        entrypoints,
        store: rt.store,
        env: ENV as never,
        gate: { starting: false },
        now: () => now,
      },
      SPEC,
    );
    expect(r).toMatchObject({ status: 503, body: { error: "start_failed" } });
    expect(rt.record()).toEqual(previous);
    expect(rt.alarm).toBe(
      Math.min(previous.startedAt + PIPELINE_MAX_RUN_MS, now + PIPELINE_SETTLE_MS),
    );
  });

  it("never later than the previous run's ceiling", async () => {
    const rt = fakeRuntime({ bootMs: 1 });
    rt.state.launches = 1;
    const now = 9_000_000;
    const previous: PipelineRunRecord = {
      runId: "prev",
      lane: "background",
      startedAt: now - PIPELINE_MAX_RUN_MS + 5_000,
      runningSeenAt: now - 1_000,
    };
    await rt.store.put(previous);
    await startPipelineRun(
      {
        container: rt.ctx.container,
        entrypoints,
        store: rt.store,
        env: ENV as never,
        gate: { starting: false },
        now: () => now,
      },
      SPEC,
    );
    expect(rt.alarm).toBe(previous.startedAt + PIPELINE_MAX_RUN_MS);
    expect(rt.record()?.endedAt).toBeUndefined();
  });
});

describe("#904 review: an abandoned intercept registration stops", () => {
  it("no intercept call of the timed-out registration runs after its timeout", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 1 });
    let release: (() => void) | undefined;
    let hung = false;
    rt.ctx.container.interceptOutboundHttps = (h: string) => {
      rt.calls.push(`https ${h}`);
      if (!hung) {
        hung = true;
        return new Promise<void>((r) => {
          release = r;
        });
      }
      return Promise.resolve();
    };
    const p = startPipelineRun(
      {
        container: rt.ctx.container,
        entrypoints,
        store: rt.store,
        env: ENV as never,
        gate: { starting: false },
        now: Date.now,
      },
      SPEC,
    );
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await expect(p).resolves.toMatchObject({ status: 503, body: { error: "intercept_failed" } });
    const atTimeout = rt.calls.length;
    // The hung runtime call finally answers: the old registration must not
    // go on registering (it would interleave with a retry's intercepts).
    release?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(rt.calls.length).toBe(atTimeout);
    expect(rt.calls).not.toContain("all");
  });
});

describe("#904 review: the R2 checks of a start are bounded", () => {
  it("a runId listing that never answers: 503 shadow_check_failed, gate released", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 1 });
    const gate = { starting: false };
    const p = startPipelineRun(
      {
        container: rt.ctx.container,
        entrypoints,
        store: rt.store,
        env: ENV as never,
        gate,
        now: Date.now,
        bucket: { list: () => new Promise(() => {}) } as never,
      },
      SPEC,
    );
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await expect(p).resolves.toMatchObject({ status: 503, body: { error: "shadow_check_failed" } });
    expect(gate.starting).toBe(false);
    expect(rt.record()).toBeUndefined();
  });

  it("a snapshot head that never answers: 503 snapshot_check_failed, gate released", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 1 });
    const gate = { starting: false };
    const p = startPipelineRun(
      {
        container: rt.ctx.container,
        entrypoints,
        store: rt.store,
        env: ENV as never,
        gate,
        now: Date.now,
        bucket: {
          list: async () => ({ objects: [] }),
          head: () => new Promise(() => {}),
        } as never,
      },
      { ...SPEC, snapshot: "snapshots/flash-attention/acc6-20261223/" },
    );
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await expect(p).resolves.toMatchObject({
      status: 503,
      body: { error: "snapshot_check_failed" },
    });
    expect(gate.starting).toBe(false);
  });
});

describe("#904 review: the alarm during a start", () => {
  it("re-arms now + settle and returns instead of throwing", async () => {
    const rt = fakeRuntime({ bootMs: 1 });
    expect(
      await pipelineAlarm({
        container: rt.ctx.container,
        store: rt.store,
        gate: { starting: true },
        now: () => 7_000,
      }),
    ).toEqual({ ok: true, rescheduled: true });
    expect(rt.alarm).toBe(7_000 + PIPELINE_SETTLE_MS);
  });

  it("the worker's alarm() resolves during a start", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 45_000 });
    const pipeline = await instance(rt);
    const first = pipeline.start(SPEC);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pipeline.alarm()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(40_000);
    await expect(first).resolves.toMatchObject({ status: 202 });
    // The start's own ceiling alarm (written after) or the re-armed one;
    // either way the Container has an alarm no later than its ceiling.
    expect(rt.alarm).not.toBeNull();
    expect(rt.alarm).toBeLessThanOrEqual((rt.record()?.startedAt ?? 0) + PIPELINE_MAX_RUN_MS);
  });
});

describe("#904 merge: Egress props built by start() (#900 egressFor(host, runId))", () => {
  it("every Egress intercept carries registeredHost, doId and the run's runId", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 1 });
    const pipeline = await instance(rt);
    const p = pipeline.start(SPEC);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(p).resolves.toMatchObject({ status: 202 });
    const egressCalls = rt.exports.Egress.mock.calls.map(([o]) => o);
    expect(egressCalls.length).toBeGreaterThan(0);
    const hosts = rt.calls.filter((c) => c.startsWith("https ") && c !== "https *");
    expect(egressCalls.length).toBe(hosts.length);
    for (const [i, o] of egressCalls.entries()) {
      expect(o).toEqual({
        props: { registeredHost: hosts[i]?.slice(6), doId: "do-id", runId: SPEC.runId },
      });
    }
    expect(rt.exports.RunResult).toHaveBeenCalledWith({
      props: { doId: "do-id", runId: SPEC.runId },
    });
  });
});
