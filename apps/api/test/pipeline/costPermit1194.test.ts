// #1194 (design 58 §7.2): the cost permit before every Container start. The real
// PipelineContainer on both slots, the real RoutedRuns and the operator's real HTTP
// route; only the platform (container, storage, R2, namespace) is a fake.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PipelineRunSpec } from "../../src/pipeline/container-env.js";
import type { PipelineRunRecord } from "../../src/pipeline/container-run.js";
import {
  COST_CEILING_USD,
  COST_MONTH_PREFIX,
  OPEN_PERMITS_KEY,
  type PermitAsk,
  type PermitKv,
  permitSize,
  readCostPermit,
  reportPermit,
  SCHEDULED_HOLD,
  takePermit,
  viewPermits,
  WEEKLY_JOBS_ON_CLOUDFLARE,
} from "../../src/pipeline/cost-permit.js";
import { RUN_SUMMARY_SCHEMA } from "../../src/pipeline/run-result.js";

vi.mock("cloudflare:workers", () => {
  class Base {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  return { DurableObject: class extends Base {}, WorkerEntrypoint: class extends Base {} };
});

const {
  default: worker,
  PipelineContainer,
  RoutedRuns,
} = await import("../../src/pipeline/worker.js");

const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = resolve(apiRoot, "../..");
const T0 = Date.parse("2027-01-10T09:00:00Z");
const MIN = 60_000;
const MARGIN = 30_000;
const MONTH = `${COST_MONTH_PREFIX}2027-01`;
const idOf = (n: number, kind = "theme") =>
  `${kind}-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const reqOf = (n: number, kind = "theme") => ({
  request_id: idOf(n, kind),
  theme: "Secret Theme",
  tip: "1a".repeat(20),
  tree: "2b".repeat(20),
});
const op = (runId: string): PipelineRunSpec => ({
  runId,
  lane: "background",
  args: ["--theme", "Secret Theme"],
});

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const at = (ms: number) => vi.setSystemTime(T0 + ms);

// ------------------------------------------------------------ the platform

const turn = () => new Promise<void>((r) => setTimeout(r, 0));

function fakeSlot(name: string, env: unknown) {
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

function world(mode: string | undefined, over: Record<string, unknown> = {}) {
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
type World = ReturnType<typeof world>;

const memory = () => {
  const m = new Map<string, unknown>();
  return {
    get: (k: string) => structuredClone(m.get(k)),
    put: (k: string, v: unknown) => void m.set(k, structuredClone(v)),
  };
};
const ask = (id: string, over: Partial<PermitAsk> = {}): PermitAsk => ({
  id,
  kind: "operator",
  at: T0,
  size: permitSize("2cpu-4gib"),
  ms: 14 * MIN,
  ...over,
});
/** This month's numbers; an unreadable month fails the test. */
function view(kv: PermitKv, now = T0, weekly?: typeof SCHEDULED_HOLD) {
  const month = viewPermits(kv, now, weekly)[0]!;
  if ("error" in month) throw new Error(month.error);
  return month;
}
/** One settled row that leaves `below` dollars under the ceiling. */
function fill(kv: PermitKv, below: number) {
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
const summary = (exitCode: number, cpu_ms?: number) => ({
  schema: RUN_SUMMARY_SCHEMA,
  exitCode,
  status: null,
  nodes: null,
  edges: null,
  gate: null,
  duration: 1_000,
  ...(cpu_ms === undefined ? {} : { timing: { usage: { cpu_ms } } }),
});

// ------------------------------------------------------------ the switch

describe("#1194: the switch", () => {
  it("is off unless it is exactly one of the three words", () => {
    expect(readCostPermit({})).toEqual({ mode: "off", setting: "missing" });
    for (const mode of ["off", "record", "enforce"])
      expect(readCostPermit({ COST_PERMIT: mode })).toEqual({ mode, setting: "valid" });
    for (const v of ["", "on", "1", "Enforce", "record\n"])
      expect(readCostPermit({ COST_PERMIT: v })).toEqual({ mode: "off", setting: "invalid" });
  });

  it("off: not one read, write, call or stored byte of the permit, over a pair's whole life", async () => {
    const life = async (mode: string | undefined) => {
      at(0);
      const w = world(mode);
      const calls = ["costTake", "costReport", "costState"].flatMap((m) =>
        [w.s0, w.s1].map((s) => vi.spyOn(s.object, m as "costTake")),
      );
      const answers: unknown[] = [await w.routed.startSource(reqOf(1))];
      at(90_000);
      answers.push(await w.routed.start(reqOf(1)), await w.routed.status({ request_id: idOf(1) }));
      at(3 * MIN);
      await w.s0.exit(0);
      answers.push(await w.routed.stop({ request_id: idOf(1) }));
      at(4 * MIN);
      answers.push(await w.http("start", { ...op("op-1"), slot: "shadow-0" }));
      at(95 * MIN);
      await w.s0.tick();
      await w.settle();
      const dump = [w.s0, w.s1].map((s) => [Object.fromEntries(s.storage), s.state, s.starts]);
      return { w, calls, seen: JSON.stringify([answers, dump]) };
    };
    const off = await life(undefined);
    for (const c of off.calls) expect(c).not.toHaveBeenCalled();
    expect([...off.w.s0.kvCalls, ...off.w.s1.kvCalls].join()).not.toMatch(/cost/);
    expect(off.seen).not.toMatch(/cost/);
    expect([off.w.s0.background, off.w.s1.background]).toEqual([[], []]);
    expect((await life("off")).seen).toBe(off.seen);
    expect((await life("Record")).seen).toBe(off.seen);
    // `record` adds its own two keys and changes nothing else.
    const record = await life("record");
    for (const s of [record.w.s0, record.w.s1]) {
      s.storage.delete(MONTH);
      s.storage.delete(OPEN_PERMITS_KEY);
    }
    const stored = (w: World) => [w.s0, w.s1].map((s) => [Object.fromEntries(s.storage), s.starts]);
    expect(stored(record.w)).toEqual(stored(off.w));
    expect(JSON.parse(record.seen)[0]).toEqual(JSON.parse(off.seen)[0]);
  });
});

// ------------------------------------------------------------ every way to start

/** All the ways in, as a caller uses them. */
const WAYS: Record<string, (w: World) => Promise<unknown>> = {
  "operator HTTP, shadow-0": (w) => w.http("start", { ...op("op-1"), slot: "shadow-0" }),
  "operator HTTP, shadow-1": (w) => w.http("start", { ...op("op-1"), slot: "shadow-1" }),
  "visitor pair": (w) => w.routed.start(reqOf(1)),
  "visitor A first": (w) => w.routed.startSource(reqOf(1)),
  "rehearsal pair": (w) => w.routed.start(reqOf(1, "rehearsal")),
  "rehearsal A first": (w) => w.routed.startSource(reqOf(1, "rehearsal")),
};

describe("#1194: no start without a permit", () => {
  const strip = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? files(join(dir, e.name))
        : /\.[jt]sx?$/.test(e.name)
          ? [join(dir, e.name)]
          : [],
    );
  const sources = files(join(apiRoot, "src")).map(
    (f) => [relative(join(apiRoot, "src"), f), strip(readFileSync(f, "utf8"))] as const,
  );
  const uses = (re: RegExp) =>
    Object.fromEntries(
      sources
        .map(([f, src]) => [f, (src.match(re) ?? []).map((m) => m.replace(/\s+/g, ""))] as const)
        .filter(([, m]) => m.length > 0),
    );

  it("the source starts a Container in one place, after the permit; a new path fails here", () => {
    // Every `.start` in the Worker's code. `github.start` dispatches a workflow.
    // A new line here needs a permit first, and a line in WAYS.
    expect(uses(/[\w)\]]+\s*[?!]?\.\s*start\b/g)).toEqual({
      "pipeline/container-run.ts": ["container.start"],
      "pipeline/routes.ts": ["backend.start"],
      "pipeline/worker.ts": ["this.start"],
      "theme-route/after.ts": ["github.start"],
      "theme-route/drive.ts": ["runs.start"],
      "theme-route/handoff.ts": ["github.start"],
      "theme-route/site.ts": ["github.start"],
      "theme-route/visitor-deps.ts": ["github.start"],
      "theme-route/visitor.ts": ["github.start"],
    });
    expect(uses(/\[\s*["'`]start["'`]\s*\]|\{[^{}]*\bstart\b[^{}]*\}\s*=[^=>]/g)).toEqual({});
    // The Container itself is only reached in PipelineContainer.
    expect(uses(/ctx\s*[?!]?\.\s*container\b/g)).toEqual({
      "pipeline/worker.ts": ["ctx.container", "ctx.container"],
    });
    expect(uses(/@cloudflare\/containers|getContainer|startAndWaitForPorts/g)).toEqual({});
    expect(uses(/\bstartPipelineRun\s*\(/g)).toEqual({
      "pipeline/container-run.ts": ["startPipelineRun("],
      "pipeline/worker.ts": ["startPipelineRun("],
    });
    const run = sources.find(([f]) => f === "pipeline/container-run.ts")![1];
    expect(run.indexOf("permit.take(")).toBeGreaterThan(0);
    expect(run.indexOf("permit.take(")).toBeLessThan(run.indexOf("container.start("));
  });

  it("one class has a Container, and its methods that start are known", () => {
    const withContainers = readdirSync(apiRoot)
      .filter((f) => /^wrangler.*\.jsonc$/.test(f))
      .flatMap((f) => {
        const text = strip(readFileSync(join(apiRoot, f), "utf8"));
        const block = /"containers"\s*:\s*\[([\s\S]*?)\n {2}\]/.exec(text)?.[1];
        return block === undefined ? [] : [[f, block.match(/"class_name"\s*:\s*"\w+"/g)]];
      });
    expect(withContainers).toEqual([
      ["wrangler.pipeline.jsonc", ['"class_name": "PipelineContainer"']],
    ]);
    const body = (m: string) =>
      strip(String((PipelineContainer.prototype as unknown as Record<string, unknown>)[m]));
    const starters = Object.getOwnPropertyNames(PipelineContainer.prototype).filter(
      (m) => m !== "constructor" && /\bstart(PipelineRun)?\)?\(/.test(body(m)),
    );
    expect(starters.sort()).toEqual(["start", "startRouted"]);
  });

  it("no script or workflow of the repo starts one past the Worker", () => {
    const dir = join(repoRoot, ".github/workflows");
    for (const f of readdirSync(dir)) {
      const text = readFileSync(join(dir, f), "utf8").replace(/^\s*#.*$/gm, "");
      expect(text, f).not.toMatch(/api\/pipeline\/start|wrangler containers (?:start|run|create)/);
    }
  });

  it("enforce: with a full month or a broken ledger no way starts anything", async () => {
    for (const [name, go] of Object.entries(WAYS))
      for (const broken of [false, true]) {
        const w = world("enforce");
        const hosts = vi.spyOn(w.s0.object["ctx" as never]["container"], "interceptOutboundHttp");
        if (broken) w.s0.storage.set(MONTH, { v: 2 });
        else w.fillTo(0.001);
        const answer = JSON.stringify(await go(w));
        expect(answer, name).toMatch(broken ? /cost_permit_unavailable/ : /cost_ceiling/);
        expect([w.s0.starts, w.s1.starts], name).toEqual([[], []]);
        expect(hosts, name).not.toHaveBeenCalled();
        await w.settle();
        // Nothing of the refused start is left, and the run id is not used up.
        expect([w.s0.open(), w.s1.open()].flat(), name).toHaveLength(broken ? 1 : 0);
        expect([...w.s0.storage.keys(), ...w.s1.storage.keys()].join()).not.toMatch(/consumed-run/);
        expect([w.s0.record(), w.s1.record()]).toEqual([undefined, undefined]);
      }
  });

  it("enforce with room: every way asks first and starts", async () => {
    const kinds: Record<string, string[]> = {};
    for (const [name, go] of Object.entries(WAYS)) {
      const w = world("enforce");
      const order: string[] = [];
      const take = w.s0.object.costTake.bind(w.s0.object);
      vi.spyOn(w.s0.object, "costTake").mockImplementation(async (...a) => {
        order.push(`permit ${w.s0.starts.length + w.s1.starts.length}`);
        return take(...a);
      });
      await go(w);
      const started = w.s0.starts.length + w.s1.starts.length;
      expect(started, name).toBeGreaterThan(0);
      expect(order, name).toEqual([...Array(started).keys()].map((n) => `permit ${n}`));
      kinds[name] = w.rows().map((r) => r.kind);
    }
    expect(kinds).toEqual({
      "operator HTTP, shadow-0": ["operator"],
      "operator HTTP, shadow-1": ["operator"],
      "visitor pair": ["visitor", "visitor"],
      "visitor A first": ["visitor"],
      "rehearsal pair": ["rehearsal", "rehearsal"],
      "rehearsal A first": ["rehearsal"],
    });
    // The weekly jobs' share is held exactly when a way to start them exists.
    expect(WEEKLY_JOBS_ON_CLOUDFLARE).toBe(Object.values(kinds).flat().includes("scheduled"));
  });
});

// ------------------------------------------------------------ the count

describe("#1194: what the ceiling counts", () => {
  const counted = (kv: PermitKv) => view(kv).counted_usd;

  it("admits what designs 57 and 58 say: $6.00, lineages with their expansion", () => {
    // Seconds and CPU seconds of A and V: #1184's averages, and 2027-01-02's rehearsal.
    const average = [
      ["2cpu-4gib", 217.7, 112],
      ["4cpu-4gib", 156, 92],
    ] as const;
    const rehearsal = [
      ["2cpu-4gib", 271.623, 19.201],
      ["4cpu-4gib", 211.387, 73.356],
    ] as const;
    // The expansion and its check: #1184's model, not yet measured in a Container.
    const expansion = [
      ["2cpu-4gib", 680.75, 300],
      ["4cpu-4gib", 72, 92],
    ] as const;
    // §7.2's worst case: 91 minutes in all, $0.39.
    const worst = { ms: 42.5 * MIN, follow: { size: permitSize("4cpu-4gib"), ms: 48.5 * MIN } };
    const admitted = (
      pair: typeof average | typeof rehearsal,
      measured: boolean,
      weekly: typeof SCHEDULED_HOLD,
    ) => {
      const kv = memory();
      let n = 0;
      while (takePermit(kv, ask(`0-${n}`, { ...worst, group: `g${n}` }), true, T0, weekly).ok) {
        for (const [i, [size, s, cpu]] of [...pair, ...expansion].entries())
          reportPermit(kv, ask(`${i}-${n}`, { size: permitSize(size), group: `g${n}` }), {
            state: "settled",
            ms: s * 1000,
            ...(measured ? { cpu_ms: cpu * 1000 } : {}),
          });
        n += 1;
      }
      expect(view(kv)).toMatchObject({ refused: 1, would_refuse: 0 });
      return n;
    };
    const table = (pair: typeof average | typeof rehearsal) => [
      admitted(pair, true, []),
      admitted(pair, true, SCHEDULED_HOLD),
      admitted(pair, false, []),
      admitted(pair, false, SCHEDULED_HOLD),
    ];
    expect(table(average)).toEqual([49, 33, 20, 14]);
    expect(table(rehearsal)).toEqual([52, 35, 18, 12]);
  });

  it("a finished run counts its measured CPU and a quarter more, never above full CPU", () => {
    const minutes = (cpu_ms?: unknown) => {
      const kv = memory();
      const news = { state: "settled", ms: 10 * MIN, ...(cpu_ms === undefined ? {} : { cpu_ms }) };
      reportPermit(kv, ask("x"), news as never);
      const { settled, cpu_unknown } = view(kv);
      return [settled.vcpu_min, cpu_unknown];
    };
    expect(minutes(4 * MIN)).toEqual([5, 0]);
    expect(minutes(19 * MIN)).toEqual([20, 0]);
    expect(minutes(20 * MIN)).toEqual([20, 0]);
    for (const bad of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, 20 * MIN + 1, "60"])
      expect(minutes(bad), String(bad)).toEqual([20, 1]);
  });

  it("holds the weekly jobs' share only once they run here; scheduled runs use it up first", () => {
    const usd = (kv: PermitKv, weekly?: typeof SCHEDULED_HOLD) => view(kv, T0, weekly).counted_usd;
    const kv = memory();
    // 360 of the 375 included vCPU minutes.
    reportPermit(kv, ask("x"), { state: "settled", ms: 180 * MIN });
    expect(WEEKLY_JOBS_ON_CLOUDFLARE).toBe(false);
    expect(usd(kv)).toBe(5);
    const held = usd(kv, SCHEDULED_HOLD);
    expect(held).toBeGreaterThan(5);
    takePermit(kv, ask("s1", { kind: "scheduled", ms: 60 * MIN }), true, T0);
    expect(usd(kv, SCHEDULED_HOLD)).toBe(held);
    // Without the hold a scheduled run counts like any other.
    expect(usd(kv)).toBeGreaterThan(5);
    takePermit(kv, ask("s2", { kind: "scheduled", ms: 180 * MIN }), true, T0);
    expect(usd(kv, SCHEDULED_HOLD)).toBeGreaterThan(held);
  });

  it("every kind draws on the same month, and stops at the ceiling to the cent", () => {
    for (const kind of ["visitor", "rehearsal", "operator", "expansion", "private"] as const) {
      // 14.5 minutes of 2 vCPU, 4 GiB, 16 GB: about $0.044.
      const one = ask("one", { kind, ms: 14.5 * MIN });
      for (const [below, ok] of [
        [0.05, true],
        [0.04, false],
      ] as const) {
        const kv = memory();
        fill(kv, below);
        expect(takePermit(kv, one, true, T0).ok, `${kind} ${below}`).toBe(ok);
      }
      const kv = memory();
      fill(kv, 0.04);
      expect(takePermit(kv, one, false, T0)).toEqual({ ok: true });
      expect(view(kv)).toMatchObject({ would_refuse: 1, refused: 0 });
    }
  });

  it("20 asks at the same moment for room for 3: 3", () => {
    const kv = memory();
    fill(kv, 0.044 * 3 + 0.02);
    const answers = [...Array(20).keys()].map((i) =>
      takePermit(kv, ask(`r${i}`, { ms: 14.5 * MIN }), true, T0),
    );
    expect(answers.filter((a) => a.ok)).toHaveLength(3);
  });

  it("a ledger it can not read, or can not trust, refuses", () => {
    for (const bad of [null, 1, { v: 2, rows: {}, refused: 0 }, { v: 1 }, { v: 1, rows: {} }]) {
      const kv = memory();
      kv.put(MONTH, bad);
      expect(() => takePermit(kv, ask("x"), true, T0), JSON.stringify(bad)).toThrow();
      expect(kv.get(MONTH)).toEqual(bad);
    }
    const kv = memory();
    kv.put(MONTH, { v: 1, refused: 0, rows: { y: { kind: "operator", state: "held", ms: 1 } } });
    expect(() => takePermit(kv, ask("x"), true, T0)).toThrow();
    for (const over of [{ ms: Number.NaN }, { ms: -1 }, { kind: "other" }, { at: Number.NaN }])
      expect(() => takePermit(memory(), ask("x", over as never), true, T0)).toThrow();
  });

  it("a month that can not be read does not hide the other", async () => {
    const w = world("record");
    await w.http("start", { ...op("op-1"), slot: "shadow-0" });
    await w.settle();
    w.s0.storage.set(`${COST_MONTH_PREFIX}2026-12`, { v: 9 });
    const months = async () => {
      const answer = await w.routed.costPermit();
      return answer.ok ? answer.months : null;
    };
    expect(await months()).toMatchObject([
      { month: "2027-01", runs: { operator: { held: 1 } } },
      { month: "2026-12", error: "unreadable" },
    ]);
    w.s0.storage.set(MONTH, "broken");
    w.s0.storage.delete(`${COST_MONTH_PREFIX}2026-12`);
    expect(await months()).toMatchObject([
      { month: "2027-01", error: "unreadable" },
      { month: "2026-12", counted_usd: 5 },
    ]);
  });

  it("the answer to the operator has numbers and fixed words only", async () => {
    const w = world("record");
    await w.routed.start(reqOf(1));
    await w.settle();
    const answer = await w.routed.costPermit();
    expect(answer).toMatchObject({ ok: true, mode: "record", setting: "valid" });
    const text = JSON.stringify(answer);
    expect(text).not.toMatch(/secret|theme-|0000-4000|shadow/i);
    expect(answer.ok && answer.months.map((m) => m.month)).toEqual(["2027-01", "2026-12"]);
    expect(answer.ok && answer.months[0]).toMatchObject({
      runs: { visitor: { held: 2, settled: 0 } },
    });
  });
});

// ------------------------------------------------------------ one run's life

describe("#1194: held at the worst case, settled when the stop is confirmed", () => {
  it("a pair: A and V held with A, then both settled at their measured time", async () => {
    const w = world("enforce");
    await w.routed.startSource(reqOf(1));
    const held = view({ get: (k) => w.s0.storage.get(k), put: () => {} }, Date.now());
    at(90_000);
    await w.routed.start(reqOf(1));
    const both = view({ get: (k) => w.s0.storage.get(k), put: () => {} }, Date.now());
    expect(w.rows().map((r) => [r.state, r.ms])).toEqual([
      ["held", 14 * MIN + MARGIN],
      ["held", 14 * MIN + MARGIN],
    ]);
    // V's start changed nothing in the count: its share was there.
    expect(both.counted_usd).toBe(held.counted_usd);
    at(4 * MIN);
    await w.s0.exit(0);
    at(5 * MIN);
    await w.s1.exit(0);
    await w.settle();
    expect(w.rows().map((r) => [r.state, r.ms])).toEqual([
      ["settled", 4 * MIN],
      ["settled", 3.5 * MIN],
    ]);
    expect([w.s0.open(), w.s1.open()]).toEqual([[], []]);
  });

  it("accepted work is not cut in half: V starts although the month filled up after A", async () => {
    // Nobody else gets V's share while A runs: $0.33 would fit without it.
    const x = world("enforce");
    x.fillTo(0.4);
    expect(await x.routed.startSource(reqOf(1))).toMatchObject({ ok: true });
    expect(await x.http("start", { ...op("op-1"), slot: "shadow-1" })).toMatchObject({
      status: 429,
      body: { error: "cost_ceiling" },
    });
    const w = world("enforce");
    w.fillTo(0.13);
    expect(await w.routed.startSource(reqOf(1))).toMatchObject({ ok: true });
    at(90_000);
    expect(await w.routed.start(reqOf(1))).toMatchObject({ ok: true, v: { started: true } });
  });

  it("V's share is free again 30 minutes after A, when V can not start any more", () => {
    const kv = memory();
    fill(kv, 0.13);
    const size = permitSize("4cpu-4gib");
    const a = ask("a", { kind: "visitor", group: "g", follow: { size, ms: 14 * MIN } });
    expect(takePermit(kv, a, true, T0).ok).toBe(true);
    reportPermit(kv, a, { state: "settled", ms: MIN });
    const other = (id: string, t: number) => ask(id, { at: t, ms: 20 * MIN });
    expect(takePermit(kv, other("b", T0 + 30 * MIN), true, T0 + 30 * MIN).ok).toBe(false);
    expect(takePermit(kv, other("c", T0 + 31 * MIN), true, T0 + 31 * MIN).ok).toBe(true);
  });

  it("an operator's run is held for its 90 minutes and measured when stopped", async () => {
    const w = world("record");
    await w.http("start", { ...op("op-1"), slot: "shadow-1" });
    await w.settle();
    expect(w.rows()).toMatchObject([{ kind: "operator", state: "held", ms: 90 * MIN + MARGIN }]);
    at(10 * MIN);
    await w.http("stop", { slot: "shadow-1" });
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "settled", ms: 10 * MIN }]);
  });

  it("a run that ended itself settles at its CPU; a stopped one at full CPU", async () => {
    for (const stopped of [false, true]) {
      const w = world("record");
      await w.http("start", { ...op("op-1"), slot: "shadow-1" });
      await w.settle();
      expect(w.rows()[0]).not.toHaveProperty("cpu_ms");
      at(5 * MIN);
      await w.s1.object.recordSummary("op-1", summary(0, 2 * MIN) as never);
      if (stopped) await w.http("stop", { slot: "shadow-1" });
      else await w.s1.exit(0);
      await w.settle();
      expect(w.rows()).toMatchObject([{ state: "settled", ms: 5 * MIN }]);
      expect(w.rows()[0]!.cpu_ms).toBe(stopped ? undefined : 2 * MIN);
      at(0);
    }
  });

  it("looking at a run that goes on writes nothing", async () => {
    const w = world("record");
    await w.http("start", { ...op("op-1"), slot: "shadow-1" });
    await w.settle();
    const before = w.s1.kvPuts.length;
    for (let i = 1; i <= 5; i += 1) {
      at(i * MIN);
      await w.http("status", { slot: "shadow-1" });
      await w.settle();
    }
    expect(w.s1.kvPuts.slice(before)).toEqual([]);
    await w.s1.exit(0);
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "settled", ms: 5 * MIN }]);
  });

  it("the ceiling's alarm ends and settles a run nobody looks at", async () => {
    const w = world("record");
    await w.routed.startSource(reqOf(1));
    await w.settle();
    at(14 * MIN + 2_000);
    await w.s0.tick();
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "settled", ms: 14 * MIN + 2_000 }]);
  });

  it("the month a run started in pays for all of it, V's too", async () => {
    vi.setSystemTime(Date.parse("2027-01-31T23:59:30Z"));
    const w = world("enforce");
    await w.routed.startSource(reqOf(1));
    vi.setSystemTime(Date.parse("2027-02-01T00:01:00Z"));
    await w.routed.start(reqOf(1));
    await w.s0.exit(0);
    vi.setSystemTime(Date.parse("2027-02-01T00:04:00Z"));
    await w.s1.exit(0);
    await w.settle();
    expect(w.rows().map((r) => [r.state, r.ms])).toEqual([
      ["settled", 1.5 * MIN],
      ["settled", 3 * MIN],
    ]);
    expect(w.s0.storage.has(`${COST_MONTH_PREFIX}2027-02`)).toBe(false);
    // The next request is February's.
    expect(await w.routed.startSource(reqOf(2))).toMatchObject({ ok: true });
    expect(w.rows(`${COST_MONTH_PREFIX}2027-02`)).toHaveLength(1);
    expect(w.rows()).toHaveLength(2);
  });
});

// ------------------------------------------------------------ crash and repeat

describe("#1194: crashes, repeats and mixed versions", () => {
  it("a start that fails after its permit gives it back", async () => {
    for (const broken of ["failStart", "failIntercept"] as const)
      for (const mode of ["record", "enforce"]) {
        const w = world(mode);
        w.s0.state[broken] = true;
        expect(await w.http("start", { ...op("op-1"), slot: "shadow-0" })).toMatchObject({
          status: 503,
        });
        await w.settle();
        expect(w.rows(), broken).toMatchObject([{ state: "released", ms: 0 }]);
        expect(w.s0.open()).toEqual([]);
      }
  });

  it("evicted between the permit and the launch: released at the next look", async () => {
    const w = world("enforce");
    // The instance is gone while it registers intercepts: its call never answers.
    const { container } = w.s1.object["ctx" as never] as {
      container: { interceptOutboundHttp(): Promise<void> };
    };
    vi.spyOn(container, "interceptOutboundHttp").mockReturnValue(new Promise(() => {}));
    void w.http("start", { ...op("op-1"), slot: "shadow-1" });
    for (let i = 0; i < 5; i += 1) await turn();
    expect(w.rows()).toMatchObject([{ state: "held" }]);
    w.s1.evict();
    await w.http("status", { slot: "shadow-1" });
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "released", ms: 0 }]);
  });

  it("started, then evicted: stays held until the end is seen, then the summary's alarm settles it", async () => {
    const w = world("record");
    await w.routed.startSource(reqOf(1));
    await w.settle();
    w.s0.evict();
    await w.routed.status({ request_id: idOf(1) });
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "held" }]);
    at(3 * MIN);
    await w.s0.object.recordSummary(`a-${idOf(1)}`, summary(0) as never);
    w.s0.state.running = false;
    w.s0.evict();
    at(3 * MIN + 30_000);
    await w.s0.tick();
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "settled", ms: 3.5 * MIN }]);
  });

  it("the ledger is away when a run ends: kept, and told at the next look; told twice, counted once", async () => {
    const w = world("record");
    await w.http("start", { ...op("op-1"), slot: "shadow-1" });
    await w.settle();
    const report = vi.spyOn(w.s0.object, "costReport");
    report.mockRejectedValueOnce(new Error("reset"));
    at(5 * MIN);
    await w.s1.exit(0);
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "held" }]);
    expect(w.s1.open()).toHaveLength(1);
    // The answer is lost after the ledger wrote it.
    const real = PipelineContainer.prototype.costReport.bind(w.s0.object);
    report.mockImplementationOnce(async (...a) => {
      await real(...a);
      throw new Error("lost");
    });
    at(50 * MIN);
    for (let i = 0; i < 2; i += 1) {
      await w.http("status", { slot: "shadow-1" });
      await w.settle();
    }
    expect(report).toHaveBeenCalledTimes(3);
    expect(w.rows()).toMatchObject([{ state: "settled", ms: 5 * MIN }]);
    expect(w.s1.open()).toEqual([]);
  });

  it("L1: a permit the ledger never accepts does not keep back the later ones", async () => {
    const DEC = `${COST_MONTH_PREFIX}2026-12`;
    vi.setSystemTime(Date.parse("2026-12-20T09:00:00Z"));
    const w = world("record");
    await w.http("start", { ...op("op-1"), slot: "shadow-1" });
    await w.settle();
    w.s0.storage.set(DEC, { v: 9 });
    await w.s1.exit(0);
    await w.settle();
    at(0);
    for (const n of [2, 3]) {
      await w.http("start", { ...op(`op-${n}`), slot: "shadow-1" });
      at(n * 5 * MIN);
      await w.s1.exit(0);
      await w.settle();
    }
    expect(w.rows().map((r) => r.state)).toEqual(["settled", "settled"]);
    // December's is kept and still said to be unreported.
    expect(w.s1.open()).toHaveLength(1);
    expect(lines.join()).toMatch(/not reported \(cost ledger unreadable\)/);
    expect(w.s0.storage.get(DEC)).toEqual({ v: 9 });
  });

  it("L2: enforce reports what finished before it asks for room", async () => {
    const w = world("enforce");
    // Room for one operator's run at its worst ($0.33), not for two.
    w.fillTo(0.35);
    expect((await w.http("start", { ...op("op-1"), slot: "shadow-1" })).status).toBe(202);
    const report = vi.spyOn(w.s0.object, "costReport").mockRejectedValueOnce(new Error("reset"));
    at(MIN);
    await w.s1.exit(0);
    await w.settle();
    expect(w.rows().filter((r) => r.state === "held")).toHaveLength(1);
    const order: string[] = [];
    const take = w.s0.object.costTake.bind(w.s0.object);
    report.mockImplementation(async (...a) => {
      order.push(a[1].state);
      await PipelineContainer.prototype.costReport.apply(w.s0.object, a);
    });
    vi.spyOn(w.s0.object, "costTake").mockImplementation(async (...a) => {
      order.push("take");
      return take(...a);
    });
    expect((await w.http("start", { ...op("op-2"), slot: "shadow-1" })).status).toBe(202);
    expect(order).toEqual(["settled", "take"]);
  });

  it("L3: a run that outlives its ceiling with only the alarm looking is counted in full", async () => {
    const w = world("record");
    await w.http("start", { ...op("op-1"), slot: "shadow-1" });
    await w.settle();
    w.s1.state.failDestroy = true;
    for (const minute of [91, 130]) {
      at(minute * MIN);
      // The runtime calls a failed alarm again.
      await expect(w.s1.object.alarm()).rejects.toThrow("not destroyed");
      await w.settle();
    }
    expect(w.rows()).toMatchObject([{ state: "held", ms: 130 * MIN + MARGIN }]);
    w.s1.state.failDestroy = false;
    await w.s1.object.alarm();
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "settled", ms: 130 * MIN }]);
  });

  it("L4: a recorded end does not settle a Container that is still running", async () => {
    const w = world("record");
    await w.http("start", { ...op("op-1"), slot: "shadow-1" });
    await w.settle();
    at(5 * MIN);
    await w.s1.object.recordSummary("op-1", summary(0, MIN) as never);
    await w.s1.loseMonitor();
    await w.settle();
    expect(w.s1.record()).toMatchObject({ outcome: "failed", endedAt: T0 + 5 * MIN });
    expect(w.rows()).toMatchObject([{ state: "held" }]);
    at(20 * MIN);
    await w.http("status", { slot: "shadow-1" });
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "held" }]);
    w.s1.state.running = false;
    at(60 * MIN);
    await w.http("status", { slot: "shadow-1" });
    await w.settle();
    // Counted to where it was last seen running, not to the recorded end.
    expect(w.rows()).toMatchObject([{ state: "settled", ms: 20 * MIN }]);
    // What it did after its measurement is not known.
    expect(w.rows()[0]).not.toHaveProperty("cpu_ms");
  });

  it("settled and released are final, whatever arrives later and in whatever order", () => {
    const kv = memory();
    const x = ask("x");
    reportPermit(kv, x, { state: "settled", ms: MIN });
    const once = kv.get(MONTH);
    for (const news of [
      { state: "settled", ms: 9 * MIN },
      { state: "released", ms: 0 },
      { state: "held", ms: 99 * MIN },
    ] as const)
      reportPermit(kv, x, news);
    // The ask itself, late.
    expect(takePermit(kv, x, true, T0)).toEqual({ ok: false, error: "permit_closed" });
    expect(kv.get(MONTH)).toEqual(once);
    takePermit(kv, ask("y"), true, T0);
    const held = kv.get(MONTH);
    expect(takePermit(kv, ask("y"), true, T0)).toEqual({ ok: true });
    expect(kv.get(MONTH)).toEqual(held);
  });

  it("a stop that is not confirmed keeps the permit held, and time beyond it is added", async () => {
    const w = world("record");
    await w.http("start", { ...op("op-1"), slot: "shadow-1" });
    await w.settle();
    w.s1.state.failDestroy = true;
    at(10 * MIN);
    expect((await w.http("stop", { slot: "shadow-1" })).status).toBe(503);
    await w.http("status", { slot: "shadow-1" });
    await w.settle();
    expect(w.s1.record()?.outcome).toBe("stopped");
    expect(w.rows()).toMatchObject([{ state: "held", ms: 90 * MIN + MARGIN }]);
    at(120 * MIN);
    await w.http("status", { slot: "shadow-1" });
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "held", ms: 120 * MIN + MARGIN }]);
    w.s1.state.failDestroy = false;
    at(121 * MIN);
    await w.http("stop", { slot: "shadow-1" });
    await w.settle();
    expect(w.rows().map((r) => r.state)).toEqual(["settled"]);
    expect(w.rows()[0]!.ms).toBeGreaterThanOrEqual(120.5 * MIN);
  });

  it("stopped before it was seen to run: held while it may still boot, then the worst case", async () => {
    const w = world("record");
    Object.assign(w.s1.state, { slowBoot: true, failDestroy: true });
    await w.http("start", { ...op("op-1"), slot: "shadow-1" });
    at(MIN);
    await w.http("stop", { slot: "shadow-1" });
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "held" }]);
    at(91 * MIN);
    await w.http("status", { slot: "shadow-1" });
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "settled", ms: 90 * MIN + MARGIN }]);
  });

  it("the same request again: one permit per run, across a lost answer too", async () => {
    const w = world("enforce");
    for (let i = 0; i < 3; i += 1) await w.routed.start(reqOf(1));
    expect(w.rows()).toHaveLength(2);
    const x = world("enforce");
    await Promise.all([x.routed.start(reqOf(1)), x.routed.start(reqOf(1))]);
    await x.routed.start(reqOf(1));
    await x.settle();
    expect(x.rows().filter((r) => r.state === "held")).toHaveLength(2);
    expect([x.s0.starts.length, x.s1.starts.length]).toEqual([1, 1]);
  });

  it("enforce: no answer from the ledger refuses V for now, and the same request can try again", async () => {
    const w = world("enforce");
    await w.routed.startSource(reqOf(1));
    vi.spyOn(w.s0.object, "costTake").mockRejectedValueOnce(new Error("reset"));
    at(90_000);
    expect(await w.routed.start(reqOf(1))).toMatchObject({
      error: "v_not_started",
      reason: "cost_permit_unavailable",
      retryable: true,
      a_started: true,
    });
    await w.settle();
    expect(await w.routed.start(reqOf(1))).toMatchObject({ ok: true, v: { started: true } });
    expect(w.rows().filter((r) => r.state === "held")).toHaveLength(2);
  });

  it("enforce: an ask whose answer was lost is given back", async () => {
    const w = world("enforce");
    const real = w.s0.object.costTake.bind(w.s0.object);
    vi.spyOn(w.s0.object, "costTake").mockImplementationOnce(async (...a) => {
      await real(...a);
      throw new Error("lost");
    });
    expect(await w.http("start", { ...op("op-1"), slot: "shadow-1" })).toMatchObject({
      status: 503,
    });
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "released" }]);
  });

  it("record: a ledger that fails, hangs or is unreadable neither delays nor changes a start", async () => {
    const breaks: Record<string, (w: World) => void> = {
      fails: (w) => void vi.spyOn(w.s0.object, "costTake").mockRejectedValue(new Error("down")),
      hangs: (w) =>
        void vi.spyOn(w.s0.object, "costTake").mockReturnValue(new Promise(() => {}) as never),
      unreadable: (w) => void w.s0.storage.set(MONTH, "broken"),
      "own list unreadable": (w) => {
        w.s0.storage.set(OPEN_PERMITS_KEY, "broken");
        w.s1.storage.set(OPEN_PERMITS_KEY, "broken");
      },
      "no waitUntil": (w) => {
        for (const s of [w.s0, w.s1])
          vi.spyOn(
            s.object["ctx" as never] as { waitUntil(): void },
            "waitUntil",
          ).mockImplementation(() => {
            throw new Error("no");
          });
      },
    };
    for (const [name, breakIt] of Object.entries(breaks)) {
      const w = world("record");
      breakIt(w);
      expect(await w.routed.start(reqOf(1)), name).toMatchObject({
        ok: true,
        a: { started: true },
        v: { started: true },
      });
      expect(await w.routed.stop({ request_id: idOf(1) }), name).toMatchObject({ ok: true });
      await turn();
    }
    // Over the ceiling as well.
    const w = world("record");
    w.fillTo(0.001);
    expect(await w.routed.start(reqOf(1))).toMatchObject({ ok: true });
    await w.settle();
    expect(w.rows().filter((r) => r.over)).not.toHaveLength(0);
  });

  it("switched off during a run, and on again: what was not seen counts as the worst case", async () => {
    const w = world("record");
    await w.http("start", { ...op("op-1"), slot: "shadow-1" });
    await w.http("status", { slot: "shadow-1" }); // seen running
    await w.settle();
    // The switch's change is a new version: no instance survives it.
    const turnTo = (mode: string) => {
      w.env.COST_PERMIT = mode;
      w.s1.evict();
    };
    turnTo("off");
    at(5 * MIN);
    await w.s1.exit(0);
    expect((await w.http("start", { ...op("op-2"), slot: "shadow-1" })).status).toBe(202);
    at(8 * MIN);
    await w.s1.exit(0);
    await w.settle();
    expect(w.rows()).toMatchObject([{ state: "held" }]);
    turnTo("record");
    await w.http("start", { ...op("op-3"), slot: "shadow-1" });
    await w.settle();
    expect(w.rows().map((r) => [r.state, r.ms])).toEqual([
      ["settled", 90 * MIN + MARGIN],
      ["held", 90 * MIN + MARGIN],
    ]);
  });

  it("shadow-0 still runs the version before this one: record starts, enforce does not", async () => {
    for (const [mode, status] of [
      ["record", 202],
      ["enforce", 503],
    ] as const) {
      const w = world(mode);
      Object.assign(w.s0.object, { costTake: undefined, costReport: undefined });
      expect((await w.http("start", { ...op("op-1"), slot: "shadow-1" })).status).toBe(status);
      await w.settle();
      expect(w.s1.starts).toHaveLength(status === 202 ? 1 : 0);
      // The new version comes up and the run is counted after all.
      w.s0.evict();
      at(2 * MIN);
      await w.s1.exit(0);
      await w.http("status", { slot: "shadow-1" });
      await w.settle();
      expect(w.rows().map((r) => r.state)).toEqual([status === 202 ? "settled" : "released"]);
    }
  });
});
