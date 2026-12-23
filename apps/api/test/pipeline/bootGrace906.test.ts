// #906 (PR #904 re-review, Refs #901): a Container that may still be
// booting (`running: false`, no evidence it ever ran) must stay bounded.
//  (1) stop during the boot grace destroys anyway and keeps an alarm, so a
//      Container that comes up after the stop is destroyed (counterexample:
//      boot 200 s, 202 at ~121 s, stop, boot completes);
//  (2) the boot-grace refusal is a distinct 409 `booting` with retryAfter;
//  (3) an attempt that reached the intercept registration consumes its
//      runId (tombstone), so a late intercept of it can never bind to a
//      retry with the same runId and a different spec;
//  (4) after the grace, an open run with no evidence is NOT re-bound by a
//      retry (409 `stop_required`) until the operator stopped it.

import { afterEach, describe, expect, it, vi } from "vitest";
import { PIPELINE_MAX_RUN_MS } from "../../src/pipeline/container-env.js";
import {
  PIPELINE_SETTLE_MS,
  PIPELINE_START_BOOT_GRACE_MS,
  PIPELINE_START_STEP_TIMEOUT_MS,
  type PipelineRunRecord,
  startPipelineRun,
} from "../../src/pipeline/container-run.js";
import { handlePipelineRequest, type PipelineSlotBackend } from "../../src/pipeline/routes.js";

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
 * Runtime model: `start()` launches a boot of `bootMs` that `destroy()`
 * does NOT cancel (worst case: destroy() before the Container exists is a
 * no-op); a second `start()` while one is booting or running throws;
 * `setInactivityTimeout` resolves once the Container runs.
 */
function fakeRuntime(opts: { bootMs: number }) {
  const state = { running: false, launches: 0, booting: false, destroys: 0 };
  const storage = new Map<string, unknown>();
  let alarm: number | null = null;
  const calls: string[] = [];
  const container = {
    get running() {
      return state.running;
    },
    images: { base: "registry/pipeline@sha256:x" },
    start() {
      if (state.booting || state.running) throw new Error("a Container is already starting");
      state.launches += 1;
      state.booting = true;
      setTimeout(() => {
        state.booting = false;
        state.running = true;
      }, opts.bootMs);
    },
    monitor: () => new Promise<void>(() => {}),
    destroy: async () => {
      state.destroys += 1;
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
      delete: async (k: string | string[]) =>
        Array.isArray(k) ? k.filter((key) => storage.delete(key)).length : storage.delete(k),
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

/** Fires the Durable Object alarm each time it falls due, up to `ms` ahead. */
async function runAlarms(
  rt: ReturnType<typeof fakeRuntime>,
  pipeline: { alarm(): Promise<void> },
  ms: number,
) {
  const end = Date.now() + ms;
  while (rt.alarm !== null && rt.alarm <= end) {
    const at: number = rt.alarm;
    await vi.advanceTimersByTimeAsync(Math.max(0, at - Date.now()));
    await pipeline.alarm();
    if (rt.alarm === at) break; // not re-armed forward: avoid a busy loop
  }
  await vi.advanceTimersByTimeAsync(Math.max(0, end - Date.now()));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("#906 (1): stop during the boot grace keeps the Container bounded", () => {
  it("counterexample: boot 200 s, 202 at ~121 s, stop, boot completes → destroyed by the alarm", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 200_000 });
    const pipeline = await instance(rt);
    const first = pipeline.start(SPEC);
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await expect(first).resolves.toMatchObject({ status: 202 });
    expect(rt.state.running).toBe(false);
    const ceiling = (rt.record()?.startedAt ?? 0) + PIPELINE_MAX_RUN_MS;

    await expect(pipeline.stop()).resolves.toMatchObject({ ok: true, wasRunning: false });
    // destroy() is called even though `running` was false.
    expect(rt.state.destroys).toBe(1);
    expect(rt.record()).toMatchObject({ outcome: "stopped" });
    expect(rt.record()?.endedAt).toBeDefined();
    // The alarm is NOT deleted: re-armed at min(ceiling, now + settle).
    expect(rt.alarm).toBe(Math.min(ceiling, Date.now() + PIPELINE_SETTLE_MS));

    // The boot completes after the stop (destroy() did not cancel it).
    await vi.advanceTimersByTimeAsync(80_000 - 1_000);
    // Either an alarm still bounds it, or it has already been destroyed.
    const bounded = rt.alarm !== null && rt.alarm <= ceiling;
    expect(bounded || !rt.state.running).toBe(true);
    await runAlarms(rt, pipeline, 2 * PIPELINE_SETTLE_MS);
    expect(rt.state.running).toBe(false);
    expect(rt.state.destroys).toBe(2);
    expect(rt.record()?.outcome).toBe("stopped");
  });

  it("the watch re-arms until the ceiling while nothing comes up, then ends", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 10 * PIPELINE_MAX_RUN_MS });
    const pipeline = await instance(rt);
    const first = pipeline.start(SPEC);
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await expect(first).resolves.toMatchObject({ status: 202 });
    const ceiling = (rt.record()?.startedAt ?? 0) + PIPELINE_MAX_RUN_MS;
    await pipeline.stop();
    await vi.advanceTimersByTimeAsync(5 * PIPELINE_SETTLE_MS);
    await pipeline.alarm();
    expect(rt.alarm).toBe(Math.min(ceiling, Date.now() + PIPELINE_SETTLE_MS));
    await vi.advanceTimersByTimeAsync(ceiling - Date.now());
    await pipeline.alarm();
    expect(rt.alarm).toBeNull();
  });

  it("a start() rollback over a stop-during-boot record keeps its alarm", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    // #907 review: inside the boot grace such a retry is refused (409
    // booting, bootWatch907.test.ts); a boot that outlives the grace still
    // reaches start(), which throws and rolls back.
    const rt = fakeRuntime({ bootMs: 2 * PIPELINE_START_BOOT_GRACE_MS });
    const pipeline = await instance(rt);
    const first = pipeline.start(SPEC);
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await first;
    const startedAt = rt.record()?.startedAt ?? 0;
    const ceiling = startedAt + PIPELINE_MAX_RUN_MS;
    await pipeline.stop();
    const stopped = rt.record();
    await vi.advanceTimersByTimeAsync(
      startedAt + PIPELINE_START_BOOT_GRACE_MS + 1_000 - Date.now(),
    );
    // Still booting: the retry's start() throws and rolls back.
    const retry = pipeline.start({ ...SPEC, runId: "retry-after-stop" });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(retry).resolves.toMatchObject({ status: 503, body: { error: "start_failed" } });
    expect(rt.record()).toEqual(stopped);
    expect(rt.alarm).not.toBeNull();
    expect(rt.alarm).toBeLessThanOrEqual(ceiling);
  });
});

describe("#906 (2): the boot-grace refusal is 409 booting with retryAfter", () => {
  it("a retry inside the grace: booting, retryAfter = seconds left in the grace", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 200_000 });
    const pipeline = await instance(rt);
    const first = pipeline.start(SPEC);
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await first;
    const startedAt = rt.record()?.startedAt ?? 0;
    const r = await pipeline.start({ ...SPEC, runId: "retry" });
    expect(r).toEqual({
      status: 409,
      body: {
        ok: false,
        error: "booting",
        retryAfter: Math.ceil((startedAt + PIPELINE_START_BOOT_GRACE_MS - Date.now()) / 1000),
      },
    });
    expect(rt.state.launches).toBe(1);
  });

  it("the route answers it with a Retry-After header", async () => {
    const make = (): PipelineSlotBackend => ({
      start: async () => ({
        status: 409,
        body: { ok: false, error: "booting", retryAfter: 42 },
      }),
      status: async () => ({ ok: true }),
      stop: async () => ({ ok: true }),
    });
    const res = await handlePipelineRequest(
      new Request("https://x/api/pipeline/start", {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ slot: "shadow-0", runId: "r1", lane: "background", args: [] }),
      }),
      { ...ENV, PIPELINE_TOKEN: "tok" } as never,
      make,
    );
    expect(res.status).toBe(409);
    expect(res.headers.get("retry-after")).toBe("42");
    expect(await res.json()).toEqual({ ok: false, error: "booting", retryAfter: 42 });
  });
});

describe("#906 (3): a failed attempt consumes its runId", () => {
  it("intercept_failed, then the same runId with another spec: 409 run_id_used", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 1 });
    const pipeline = await instance(rt);
    const realHttps = rt.ctx.container.interceptOutboundHttps;
    let hung = true;
    rt.ctx.container.interceptOutboundHttps = (h: string) =>
      hung ? new Promise<void>(() => {}) : realHttps(h);
    const p = pipeline.start(SPEC);
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await expect(p).resolves.toMatchObject({ status: 503, body: { error: "intercept_failed" } });
    hung = false;
    const same = pipeline.start({ ...SPEC, args: ["--theme", "LoRA"] });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(same).resolves.toEqual({
      status: 409,
      body: { ok: false, error: "run_id_used" },
    });
    expect(rt.state.launches).toBe(0);
    // A fresh runId goes through.
    const fresh = pipeline.start({ ...SPEC, runId: "fresh" });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(fresh).resolves.toMatchObject({ status: 202 });
  });

  it("start_failed rollback consumes the runId too", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 1 });
    const pipeline = await instance(rt);
    rt.state.booting = true; // the runtime refuses the next start()
    await expect(pipeline.start(SPEC)).resolves.toMatchObject({
      status: 503,
      body: { error: "start_failed" },
    });
    rt.state.booting = false;
    await expect(pipeline.start(SPEC)).resolves.toEqual({
      status: 409,
      body: { ok: false, error: "run_id_used" },
    });
  });
});

describe("#906 (4): after the grace, an unconfirmed open run is not re-bound", () => {
  it("open, no evidence, past the grace, before the ceiling: 409 stop_required, nothing registered; after stop a start goes through", async () => {
    const t0 = 1_000_000;
    vi.useFakeTimers({ now: t0 + PIPELINE_START_BOOT_GRACE_MS + 1_000 });
    const rt = fakeRuntime({ bootMs: 1 });
    await rt.store.put({ runId: "lost-boot", lane: "background", startedAt: t0 });
    await rt.store.setAlarm(t0 + PIPELINE_MAX_RUN_MS);
    const pipeline = await instance(rt);
    const r = pipeline.start({ ...SPEC, runId: "after-grace" });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(r).resolves.toEqual({
      status: 409,
      body: { ok: false, error: "stop_required" },
    });
    // The still-booting Container's intercepts were not touched.
    expect(rt.calls).toEqual([]);
    expect(rt.state.launches).toBe(0);
    expect(rt.record()?.runId).toBe("lost-boot");
    // The operator stops it (destroy() is called), then starts again.
    await expect(pipeline.stop()).resolves.toMatchObject({ ok: true });
    expect(rt.state.destroys).toBe(1);
    const again = pipeline.start({ ...SPEC, runId: "after-stop" });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(again).resolves.toMatchObject({ status: 202 });
  });

  it("the same record past its ceiling no longer blocks", async () => {
    const t0 = 1_000_000;
    vi.useFakeTimers({ now: t0 + PIPELINE_MAX_RUN_MS + 1 });
    const rt = fakeRuntime({ bootMs: 1 });
    await rt.store.put({ runId: "lost-boot", lane: "background", startedAt: t0 });
    const p = startPipelineRun(
      {
        container: rt.ctx.container,
        entrypoints: {
          egressFor: () => ({}) as never,
          deny: {} as never,
          runResult: () => ({}) as never,
        },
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
