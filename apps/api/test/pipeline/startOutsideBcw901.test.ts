// #901: the first start after a deploy answered 503 after 30 s. The whole
// start ran inside blockConcurrencyWhile, and after `container.start()` it
// awaited `setInactivityTimeout`, which waits on the new image's first
// boot. Past blockConcurrencyWhile's 30 s the runtime reset the Durable
// Object: the Container never came up and the run record was left open.
// The start now runs outside blockConcurrencyWhile (the StartGate
// serialises it) and every runtime call of it is bounded.

import { afterEach, describe, expect, it, vi } from "vitest";
import { PIPELINE_MAX_RUN_MS } from "../../src/pipeline/container-env.js";
import {
  PIPELINE_START_STEP_TIMEOUT_MS,
  type PipelineRunRecord,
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
/** blockConcurrencyWhile's documented limit. */
const BCW_LIMIT_MS = 30_000;

/**
 * A runtime model: `blockConcurrencyWhile` resets the object (rejects, and
 * the pending Container launch is lost) when its callback runs over 30 s;
 * `setInactivityTimeout` after `start()` resolves only once the Container
 * has booted, which takes `bootMs` (a new image's first boot after a
 * deploy). The record and the alarm live in storage (they survive a reset).
 */
function fakeRuntime(opts: { bootMs: number; interceptMs?: number }) {
  const state = { running: false, launched: false, reset: false, bcwCalls: 0 };
  const storage = new Map<string, unknown>();
  let alarm: number | null = null;
  const container = {
    get running() {
      return state.running;
    },
    images: { base: "registry/pipeline@sha256:x" },
    start() {
      state.launched = true;
      setTimeout(() => {
        if (!state.reset) state.running = true;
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
    interceptOutboundHttp: () =>
      new Promise<void>((r) => setTimeout(r, (opts.interceptMs ?? 0) / 40)),
    interceptOutboundHttps: () =>
      new Promise<void>((r) => setTimeout(r, (opts.interceptMs ?? 0) / 40)),
    interceptAllOutboundHttp: async () => {},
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
    blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => {
      state.bcwCalls += 1;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          state.reset = true;
          reject(
            new Error(
              "A call to blockConcurrencyWhile() in a Durable Object waited for too long. The call was canceled and the Durable Object was reset.",
            ),
          );
        }, BCW_LIMIT_MS);
        fn().then(
          (v) => {
            clearTimeout(timer);
            if (!state.reset) resolve(v);
          },
          (e) => {
            clearTimeout(timer);
            reject(e);
          },
        );
      });
    },
    waitUntil: () => {},
    exports: { Egress: () => ({}), EgressDeny: {}, RunResult: () => ({}) },
  };
  return {
    state,
    ctx,
    record: () => storage.get("run") as PipelineRunRecord | undefined,
    get alarm() {
      return alarm;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

async function instance(rt: ReturnType<typeof fakeRuntime>) {
  const { PipelineContainer } = await import("../../src/pipeline/worker.js");
  return new PipelineContainer(rt.ctx as never, ENV as never);
}

describe("start after a deploy (#901)", () => {
  it("a first boot over 30 s still starts the run: 202, Container up, record open, ceiling set", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 45_000 });
    const pipeline = await instance(rt);
    const started = pipeline.start(SPEC);
    const outcome = started.then(
      (r) => ({ ok: true as const, r }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    const res = await outcome;
    // Before #901: rejected with the blockConcurrencyWhile reset at 30 s
    // (the route answers 503 pipeline_unavailable), the Container never
    // came up, and the record stayed open.
    expect(res.ok).toBe(true);
    expect(res.ok && res.r).toMatchObject({ status: 202, body: { ok: true, runId: SPEC.runId } });
    expect(rt.state.reset).toBe(false);
    expect(rt.state.running).toBe(true);
    expect(rt.state.bcwCalls).toBe(0);
    expect(rt.record()).toMatchObject({ runId: SPEC.runId });
    expect(rt.record()?.endedAt).toBeUndefined();
    expect(rt.alarm).toBe((rt.record()?.startedAt ?? 0) + PIPELINE_MAX_RUN_MS);
  });

  it("while the slow start waits, a second start and stop are refused, the alarm re-arms and /status closes nothing", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 45_000 });
    const pipeline = await instance(rt);
    const first = pipeline.start(SPEC);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rt.state.launched).toBe(true);
    await expect(pipeline.start({ ...SPEC, runId: "second" })).resolves.toMatchObject({
      status: 409,
      body: { error: "starting" },
    });
    await expect(pipeline.stop()).resolves.toMatchObject({ ok: false, error: "starting" });
    // #904 review: the alarm re-arms (now + settle) instead of throwing.
    await expect(pipeline.alarm()).resolves.toBeUndefined();
    const st = pipeline.status();
    await vi.advanceTimersByTimeAsync(100);
    await st;
    expect(rt.record()?.endedAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(40_000);
    await expect(first).resolves.toMatchObject({ status: 202 });
    expect(rt.record()?.runId).toBe(SPEC.runId);
    // The gate is released afterwards: a later start sees the running one.
    await expect(pipeline.start({ ...SPEC, runId: "third" })).resolves.toMatchObject({
      status: 409,
      body: { error: "already_running" },
    });
  });

  it("an inactivity timeout that never answers is bounded: 202 after the step limit, logged, gate released", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 1_000 });
    rt.ctx.container.setInactivityTimeout = () => new Promise<void>(() => {});
    const lines: string[] = [];
    const gate = { starting: false };
    const store = {
      get: async () => (rt.record() as PipelineRunRecord | undefined) ?? null,
      put: (r: PipelineRunRecord) => rt.ctx.storage.put("run", r),
      clear: async () => {
        await rt.ctx.storage.delete("run");
      },
      setAlarm: (at: number) => rt.ctx.storage.setAlarm(at),
      deleteAlarm: () => rt.ctx.storage.deleteAlarm(),
    };
    const p = startPipelineRun(
      {
        container: rt.ctx.container,
        entrypoints: {
          egressFor: () => ({}) as never,
          deny: {} as never,
          runResult: () => ({}) as never,
        },
        store,
        env: ENV as never,
        gate,
        now: Date.now,
        log: (l) => lines.push(l),
      },
      SPEC,
    );
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await expect(p).resolves.toMatchObject({ status: 202 });
    expect(gate.starting).toBe(false);
    expect(lines.join("\n")).toMatch(
      /setInactivityTimeout failed after start \(setInactivityTimeout took over 120000 ms\)/,
    );
    expect(lines.join("\n")).toMatch(/started run first-after-deploy .* in \d+ms: checks=/);
    expect(rt.alarm).toBe((rt.record()?.startedAt ?? 0) + PIPELINE_MAX_RUN_MS);
  });

  it("intercepts that never register: 503 intercept_failed, nothing written, no Container, gate released", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 1_000 });
    rt.ctx.container.interceptOutboundHttps = () => new Promise<void>(() => {});
    const pipeline = await instance(rt);
    const p = pipeline.start(SPEC);
    await vi.advanceTimersByTimeAsync(PIPELINE_START_STEP_TIMEOUT_MS + 1_000);
    await expect(p).resolves.toMatchObject({ status: 503, body: { error: "intercept_failed" } });
    expect(rt.record()).toBeUndefined();
    expect(rt.alarm).toBeNull();
    expect(rt.state.launched).toBe(false);
    // Not stuck "starting": the operator's retry goes through.
    rt.ctx.container.interceptOutboundHttps = async () => {};
    const retry = pipeline.start({ ...SPEC, runId: "retry" });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(retry).resolves.toMatchObject({ status: 202 });
  });

  it("the model reproduces #901 when the start runs inside blockConcurrencyWhile", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const rt = fakeRuntime({ bootMs: 45_000 });
    const pipeline = await instance(rt);
    const inBcw = rt.ctx
      .blockConcurrencyWhile(() => pipeline.start(SPEC))
      .then(
        () => "answered",
        (e: Error) => e.message,
      );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await inBcw).toMatch(/blockConcurrencyWhile\(\) .* waited for too long/);
    expect(rt.state.reset).toBe(true);
    expect(rt.state.running).toBe(false);
    expect(rt.record()?.endedAt).toBeUndefined();
  });
});
