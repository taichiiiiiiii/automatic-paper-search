// The pipeline Worker's two slots in memory: the real PipelineContainer, RoutedRuns and
// operator route over a fake container, storage, R2 and namespace (#1194, #1203).
// A test file that imports this mocks `cloudflare:workers`.

import type { PipelineRunRecord } from "../../src/pipeline/container-run.js";
import {
  COST_CEILING_USD,
  COST_MONTH_PREFIX,
  OPEN_PERMITS_KEY,
  type PermitAsk,
  type PermitKv,
  permitSize,
  reportPermit,
  type SCHEDULED_HOLD,
  viewPermits,
} from "../../src/pipeline/cost-permit.js";
import worker, { PipelineContainer, RoutedRuns } from "../../src/pipeline/worker.js";

export const T0 = Date.parse("2027-01-10T09:00:00Z");
export const MIN = 60_000;
export const MONTH = `${COST_MONTH_PREFIX}2027-01`;

export const turn = () => new Promise<void>((r) => setTimeout(r, 0));

export function fakeSlot(name: string, env: unknown) {
  const storage = new Map<string, unknown>();
  const state = {
    running: false,
    alarm: null as number | null,
    failStart: false,
    failIntercept: false,
    slowBoot: false,
    failDestroy: false,
    failKv: false,
  };
  const starts: unknown[] = [];
  const background: Promise<unknown>[] = [];
  /** Every use of the synchronous storage, by key. */
  const kvCalls: string[] = [];
  const kvPuts: string[] = [];
  let main: { resolve(): void; reject(e: unknown): void } | null = null;
  const read = (k: string) => structuredClone(storage.get(k));
  const write = (k: string, v: unknown) => void storage.set(k, structuredClone(v));
  const kv = {
    get: (k: string) => {
      kvCalls.push(k);
      if (state.failKv) throw new Error("storage down");
      return read(k);
    },
    put: (k: string, v: unknown) => {
      kvCalls.push(k);
      kvPuts.push(k);
      if (state.failKv) throw new Error("storage down");
      write(k, v);
    },
    delete: (k: string) => storage.delete(k),
  };
  const ctx = {
    id: { toString: () => `id-${name}` },
    container: {
      get running() {
        return state.running;
      },
      images: { base: "registry/pipeline@sha256:x" },
      start(o: unknown) {
        if (state.failStart) throw new Error("no capacity");
        starts.push(o);
        state.running = !state.slowBoot;
      },
      monitor: () =>
        new Promise<void>((resolve, reject) => {
          main = { resolve, reject };
        }),
      destroy: async () => {
        if (state.failDestroy) throw new Error("not destroyed");
        state.running = false;
        main?.reject(new Error("destroyed"));
      },
      setInactivityTimeout: async () => {},
      interceptOutboundHttp: async () => {
        if (state.failIntercept) throw new Error("no intercept");
      },
      interceptOutboundHttps: async () => {},
      interceptAllOutboundHttp: async () => {},
    },
    storage: {
      get: async (k: string) => read(k),
      put: async (k: string, v: unknown) => write(k, v),
      delete: async (k: string | string[]) => {
        for (const x of [k].flat()) storage.delete(x);
      },
      list: async (o: { prefix: string }) =>
        new Map([...storage].filter(([k]) => k.startsWith(o.prefix))),
      setAlarm: async (t: number) => {
        state.alarm = t;
      },
      deleteAlarm: async () => {
        state.alarm = null;
      },
      kv,
    },
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
    waitUntil: (p: Promise<unknown>) => void background.push(p),
    exports: { Egress: () => ({}), EgressDeny: {}, RunResult: () => ({}) },
  };
  const make = () => new PipelineContainer(ctx as never, env as never);
  const slot = {
    storage,
    state,
    starts,
    background,
    kvCalls,
    kvPuts,
    object: make(),
    record: () => storage.get("run") as PipelineRunRecord | undefined,
    open: () => (storage.get(OPEN_PERMITS_KEY) ?? []) as unknown[],
    /** A new instance over the same storage; the old one's monitor is gone. */
    evict() {
      main = null;
      slot.object = make();
    },
    async exit(code = 0) {
      state.running = false;
      if (code === 0) main?.resolve();
      else main?.reject(Object.assign(new Error("exit"), { exitCode: code }));
      await turn();
    },
    /** monitor() fails; the Container goes on. */
    async loseMonitor() {
      main?.reject(new Error("monitor lost"));
      await turn();
    },
    async tick() {
      if (state.alarm === null || state.alarm > Date.now()) return;
      state.alarm = null;
      await slot.object.alarm();
    },
  };
  return slot;
}

export function world(mode: string | undefined, over: Record<string, unknown> = {}) {
  const env: Record<string, unknown> = {
    PACER_TOKEN: "pacer-test-token",
    EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
    SHADOW_R2: {
      list: async () => ({ objects: [] }),
      put: async () => ({}),
      get: async () => null,
    },
    PIPELINE_ENABLED: "1",
    PIPELINE_TOKEN: "operator-token",
    ...(mode === undefined ? {} : { COST_PERMIT: mode }),
    ...over,
  };
  const s0 = fakeSlot("shadow-0", env);
  const s1 = fakeSlot("shadow-1", env);
  const slots: Record<string, ReturnType<typeof fakeSlot>> = { "shadow-0": s0, "shadow-1": s1 };
  env.PIPELINE = {
    idFromName: (name: string) => ({ name, toString: () => `id-${name}` }),
    // A stub answers later, with a copy, and has the methods its version has.
    get: ({ name }: { name: string }) =>
      new Proxy(
        {},
        {
          get: (_t, method: string) =>
            method === "then"
              ? undefined
              : async (...args: unknown[]) => {
                  await null;
                  const object = slots[name]!.object as unknown as Record<string, unknown>;
                  const fn = object[method];
                  if (typeof fn !== "function") throw new TypeError(`no method ${method}`);
                  return structuredClone(await fn.apply(object, structuredClone(args)));
                },
        },
      ),
  };
  const routed = new RoutedRuns({} as never, env as never);
  const http = async (path: string, body: unknown) => {
    const res = await worker.fetch(
      new Request(`https://p.example/api/pipeline/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer operator-token" },
        body: JSON.stringify(body),
      }),
      env as never,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  /** Everything nobody waits for, until nothing new appears. */
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) {
      await Promise.all([...s0.background.splice(0), ...s1.background.splice(0)]);
      await turn();
    }
  };
  type Row = {
    kind: string;
    state: string;
    ms: number;
    at: number;
    over?: true;
    cpu_ms?: number;
  };
  const rows = (key = MONTH) =>
    Object.values((s0.storage.get(key) as { rows: Record<string, Row> } | undefined)?.rows ?? {});
  /** Fills the month up to `usd` below the ceiling with one old finished run. */
  const fillTo = (below: number) => {
    const kv = s0.object["ctx" as never] as { storage: { kv: PermitKv } };
    fill(kv.storage.kv, below);
  };
  return { env, s0, s1, routed, http, settle, rows, fillTo };
}
export type World = ReturnType<typeof world>;

export const memory = () => {
  const m = new Map<string, unknown>();
  return {
    get: (k: string) => structuredClone(m.get(k)),
    put: (k: string, v: unknown) => void m.set(k, structuredClone(v)),
  };
};
export const ask = (id: string, over: Partial<PermitAsk> = {}): PermitAsk => ({
  id,
  kind: "operator",
  at: T0,
  size: permitSize("2cpu-4gib"),
  ms: 14 * MIN,
  ...over,
});
/** This month's numbers; an unreadable month fails the test. */
export function view(kv: PermitKv, now = T0, weekly?: typeof SCHEDULED_HOLD) {
  const month = viewPermits(kv, now, weekly)[0]!;
  if ("error" in month) throw new Error(month.error);
  return month;
}
/** One settled row that leaves `below` dollars under the ceiling. */
export function fill(kv: PermitKv, below: number) {
  const counted = (ms: number) => {
    const copy = memory();
    reportPermit(copy, ask("fill", { at: T0 }), { state: "settled", ms });
    return view(copy).counted_usd;
  };
  let [lo, hi] = [0, 1e9];
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + hi) / 2;
    if (counted(mid) < COST_CEILING_USD - below) lo = mid;
    else hi = mid;
  }
  reportPermit(kv, ask("fill", { at: T0 }), { state: "settled", ms: lo });
}
