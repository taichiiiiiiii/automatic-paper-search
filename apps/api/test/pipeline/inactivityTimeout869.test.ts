// #869: a Container left unpolled was SIGTERMed (exit 143) ~20 s after the
// first /status. The inactivity timeout belongs to the Durable Object
// INSTANCE; the instance that started the run set it, a restarted one
// (evicted while nobody called it) did not, so the runtime stopped the
// Container soon after that instance went idle. Every new instance must set
// it again when the Container is already running (Cloudflare's documented
// constructor pattern).

import { describe, expect, it, vi } from "vitest";
import { PIPELINE_MAX_RUN_MS } from "../../src/pipeline/container-env.js";
import { resumeInactivityTimeout } from "../../src/pipeline/container-run.js";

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

/**
 * A small model of the runtime rule (Durable Object Container API docs,
 * `setInactivityTimeout`): the Container keeps running while the CURRENT
 * instance is active or within the timeout THAT instance set; an instance
 * that set none lets the runtime stop the Container shortly after it goes
 * idle. The Container's state survives an instance restart; the timeout
 * does not.
 */
function fakeRuntime() {
  const state = { running: false, sigterm: false };
  const calls: string[] = [];
  let instanceTimeout: number | null = null;
  const container = {
    get running() {
      return state.running;
    },
    images: { base: "registry/pipeline@sha256:x" },
    start() {
      state.running = true;
    },
    monitor: () => new Promise<void>(() => {}),
    destroy: async () => {
      state.running = false;
    },
    setInactivityTimeout: async (ms: number) => {
      calls.push(`timeout:${ms}`);
      instanceTimeout = ms;
    },
    interceptOutboundHttp: async () => {},
    interceptOutboundHttps: async () => {},
    interceptAllOutboundHttp: async () => {},
  };
  const storage = new Map<string, unknown>();
  let alarm: number | null = null;
  const pending: Promise<unknown>[] = [];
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
      const p = fn();
      pending.push(p);
      return p;
    },
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
    exports: {
      Egress: () => ({}),
      EgressDeny: {},
      RunResult: () => ({}),
    },
  };
  return {
    state,
    calls,
    ctx,
    get alarm() {
      return alarm;
    },
    /** The instance is evicted: the next call builds a new one with no
     * timeout (the Container keeps running). */
    evict() {
      instanceTimeout = null;
    },
    /** The current instance has gone idle: without its own timeout the
     * runtime stops the Container (the SIGTERM of #869). */
    idle() {
      if (state.running && instanceTimeout === null) {
        state.running = false;
        state.sigterm = true;
      }
    },
    settle: () => Promise.all(pending.splice(0)),
  };
}

describe("resumeInactivityTimeout (#869)", () => {
  it("sets the run's timeout on a running Container", async () => {
    const calls: number[] = [];
    const ok = await resumeInactivityTimeout({
      container: {
        running: true,
        setInactivityTimeout: async (ms) => {
          calls.push(ms);
        },
      },
    });
    expect(ok).toBe(true);
    expect(calls).toEqual([PIPELINE_MAX_RUN_MS]);
  });

  it("does nothing when no Container runs", async () => {
    const calls: number[] = [];
    const ok = await resumeInactivityTimeout({
      container: {
        running: false,
        setInactivityTimeout: async (ms) => {
          calls.push(ms);
        },
      },
    });
    expect(ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("never throws: a failure is logged (the ceiling alarm still applies)", async () => {
    const lines: string[] = [];
    const ok = await resumeInactivityTimeout({
      container: {
        running: true,
        setInactivityTimeout: async () => {
          throw new Error("boom");
        },
      },
      log: (l) => lines.push(l),
    });
    expect(ok).toBe(false);
    expect(lines.join("\n")).toMatch(/setInactivityTimeout on a running Container failed \(boom\)/);
  });
});

describe("PipelineContainer after an instance restart (#869)", () => {
  /** A run whose Container the first instance started (its own timeout
   * set), then that instance is gone. */
  async function startRun() {
    const { PipelineContainer } = await import("../../src/pipeline/worker.js");
    const rt = fakeRuntime();
    const env = { PIPELINE_ENABLED: "1" } as never;
    rt.ctx.container.start();
    await rt.ctx.container.setInactivityTimeout(PIPELINE_MAX_RUN_MS);
    rt.calls.length = 0;
    return { PipelineContainer, rt, env };
  }

  it("a new instance built while the Container runs sets the timeout before any request", async () => {
    const { PipelineContainer, rt, env } = await startRun();
    rt.evict();
    // The first /status after the unpolled window builds a new instance.
    const second = new PipelineContainer(rt.ctx as never, env);
    await rt.settle();
    expect(rt.calls).toEqual([`timeout:${PIPELINE_MAX_RUN_MS}`]);
    await second.status();
    rt.idle();
    expect(rt.state.sigterm).toBe(false);
    expect(rt.state.running).toBe(true);
  });

  it("status, alarm and the summary re-apply it too (idempotent)", async () => {
    const { PipelineContainer, rt, env } = await startRun();
    rt.evict();
    const inst = new PipelineContainer(rt.ctx as never, env);
    await rt.settle();
    rt.calls.length = 0;
    await inst.status();
    expect(rt.calls).toEqual([`timeout:${PIPELINE_MAX_RUN_MS}`]);
    rt.calls.length = 0;
    rt.evict();
    await inst.alarm();
    expect(rt.calls[0]).toBe(`timeout:${PIPELINE_MAX_RUN_MS}`);
    rt.idle();
    expect(rt.state.sigterm).toBe(false);
  });

  it("a new instance with no Container running sets nothing", async () => {
    const { PipelineContainer } = await import("../../src/pipeline/worker.js");
    const rt = fakeRuntime();
    new PipelineContainer(rt.ctx as never, {} as never);
    await rt.settle();
    expect(rt.calls).toEqual([]);
  });

  it("the model reproduces #869 when the new instance sets no timeout", () => {
    const rt = fakeRuntime();
    rt.ctx.container.start();
    rt.evict();
    rt.idle();
    expect(rt.state.sigterm).toBe(true);
  });
});
