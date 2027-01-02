// #1108 (design 57 §19.9.6, D-57-51 / 52 / 53): the internal entrypoint
// `RoutedRuns`. The real entrypoint class drives the real PipelineContainer
// class on both slots; only the platform (container, storage, R2) is a fake.
// PIPELINE_ENABLED and PIPELINE_TOKEN are absent in every test but the ones
// about the operator's routes.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROUTE_CAP_PER_MONTH } from "../../src/lib/route-ledger.js";
import {
  PIPELINE_MAX_RUN_MS,
  PIPELINE_ROUTED_MAX_RUN_MS,
  type PipelineInstanceSize,
  type PipelineRunSpec,
} from "../../src/pipeline/container-env.js";
import {
  type PipelineRunRecord,
  RUN_ID_TOMBSTONE_TTL_MS,
} from "../../src/pipeline/container-run.js";
import {
  ROUTED_LEDGER_KEY,
  ROUTED_PAIRS_PER_DAY,
  ROUTED_REQUEST_TTL_MS,
  ROUTED_SIZES,
  ROUTED_STOPS_KEY,
  ROUTED_THEME_ARGS,
  type RoutedStatus,
  routedRunIds,
} from "../../src/pipeline/routed-runs.js";
import { RUN_SUMMARY_SCHEMA, type RunSummary } from "../../src/pipeline/run-result.js";
import { judgePair } from "../../src/theme-route/pair.js";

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
const TIP = "1a".repeat(20);
const TREE = "2b".repeat(20);
const COMMIT = "3c".repeat(20);

const idOf = (n: number, kind = "theme") =>
  `${kind}-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const reqOf = (n: number, over: Record<string, unknown> = {}) => ({
  request_id: idOf(n),
  theme: "Object Detection",
  tip: TIP,
  tree: TREE,
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["Date"] });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ------------------------------------------------------------ the platform

function fakeBucket() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(key: string, value: ArrayBuffer | Uint8Array | string, o?: { onlyIf?: Headers }) {
      if (o?.onlyIf?.get("if-none-match") === "*" && objects.has(key)) return null;
      objects.set(
        key,
        typeof value === "string"
          ? new TextEncoder().encode(value)
          : new Uint8Array(value as ArrayBuffer),
      );
      return {};
    },
    async get(key: string) {
      const bytes = objects.get(key);
      return bytes === undefined
        ? null
        : { size: bytes.byteLength, body: new Response(new Uint8Array(bytes)).body };
    },
    async head(key: string) {
      return objects.has(key) ? {} : null;
    },
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...objects.keys()].filter((k) => k.startsWith(prefix)),
    }),
  };
}

type StartOptions = {
  entrypoint: string[];
  env: Record<string, string>;
  instance: string | PipelineInstanceSize;
  enableInternet: boolean;
};

function fakeSlot(env: unknown) {
  const storage = new Map<string, unknown>();
  const state = {
    running: false,
    alarm: null as number | null,
    destroys: 0,
    failStart: false,
    /** `running` stays false after start() (a Container still booting). */
    slowBoot: false,
    /** A Container that is not up yet: destroy() does not cancel its boot. */
    failDestroy: false,
    /** A start waits here (its intercept registration). */
    hold: null as Promise<void> | null,
  };
  const starts: StartOptions[] = [];
  const pending: Promise<unknown>[] = [];
  const main: { ended: { resolve(): void; reject(e: unknown): void } | null } = { ended: null };
  const read = (k: string) => structuredClone(storage.get(k));
  const write = (k: string, v: unknown) => void storage.set(k, structuredClone(v));
  const ctx = {
    id: { toString: () => "do-id" },
    container: {
      get running() {
        return state.running;
      },
      images: { base: "registry/pipeline@sha256:x" },
      start(o: StartOptions) {
        if (state.failStart) throw new Error("no capacity");
        starts.push(o);
        state.running = !state.slowBoot;
      },
      monitor: () =>
        new Promise<void>((resolve, reject) => {
          main.ended = { resolve, reject };
        }),
      destroy: async () => {
        state.destroys += 1;
        if (state.failDestroy) throw new Error("nothing to destroy");
        state.running = false;
        main.ended?.reject(new Error("destroyed"));
      },
      setInactivityTimeout: async () => {},
      interceptOutboundHttp: async () => {
        await state.hold;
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
      setAlarm: async (at: number) => {
        state.alarm = at;
      },
      deleteAlarm: async () => {
        state.alarm = null;
      },
      kv: { get: read, put: write },
    },
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
    exports: { Egress: () => ({}), EgressDeny: {}, RunResult: () => ({}) },
  };
  const object = new PipelineContainer(ctx as never, env as never);
  return {
    storage,
    state,
    starts,
    object,
    record: () => storage.get("run") as PipelineRunRecord | undefined,
    /** The main process exits by itself. */
    async exit(code: number) {
      state.running = false;
      if (code === 0) main.ended?.resolve();
      else main.ended?.reject(Object.assign(new Error("exit"), { exitCode: code }));
      await new Promise((r) => setTimeout(r, 0));
    },
    settle: () => Promise.all(pending.splice(0)),
    /** Fires the alarm if it is due at the current time. */
    async tick() {
      if (state.alarm === null || state.alarm > Date.now()) return;
      state.alarm = null;
      await object.alarm();
    },
  };
}

function world(over: Record<string, unknown> = {}) {
  const touched: string[] = [];
  const env: Record<string, unknown> = {
    PACER_TOKEN: "pacer-test-token",
    EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
    PIPELINE_IMAGE_COMMIT: COMMIT,
    SHADOW_R2: fakeBucket(),
    ...over,
  };
  const s0 = fakeSlot(env);
  const s1 = fakeSlot(env);
  const slots: Record<string, ReturnType<typeof fakeSlot>> = { "shadow-0": s0, "shadow-1": s1 };
  env.PIPELINE = {
    idFromName: (name: string) => name,
    get: (name: string) => {
      touched.push(name);
      return slots[name]?.object;
    },
  };
  const routed = new RoutedRuns({} as never, env as never);
  return { env, s0, s1, routed, touched };
}
type World = ReturnType<typeof world>;

const summary = (exitCode: number): RunSummary => ({
  schema: RUN_SUMMARY_SCHEMA,
  exitCode,
  status: null,
  nodes: null,
  edges: null,
  gate: null,
  duration: 1_000,
});
const statusOf = async (w: World, n: number): Promise<RoutedStatus> => {
  const r = await w.routed.status({ request_id: idOf(n) });
  if (!r.ok) throw new Error(r.error);
  return r;
};
const ledger = (w: World) =>
  (w.s0.storage.get(ROUTED_LEDGER_KEY) ?? []) as Array<{ request_id: string }>;
/** The pair ends by itself and both slots are free. */
async function finishPair(w: World) {
  await w.s0.exit(0);
  await w.s1.exit(0);
}
/** The run ids' tombstones are pruned, as the next start on the slot does. */
async function forgetTombstones(w: World, n: number) {
  const { a, v } = routedRunIds(idOf(n));
  for (const s of [w.s0, w.s1]) {
    await s.object.stopRun("prune-now"); // consumes an id nobody uses
    const left = [...s.storage.keys()].filter((k) => k.endsWith(a) || k.endsWith(v));
    expect(left).toEqual([]);
    // No stored record of it either: another run used the slot since.
    s.storage.delete("run");
  }
}
const operatorSpec = (runId: string): PipelineRunSpec => ({
  runId,
  lane: "background",
  args: ["--theme", "Flash Attention"],
});

// ------------------------------------------------------------ the surface

describe("#1108: RoutedRuns has no URL; only the production Worker binds it", () => {
  it("exposes its five methods over RPC and nothing else (no fetch)", () => {
    expect(Object.getOwnPropertyNames(RoutedRuns.prototype).sort()).toEqual([
      "constructor",
      "costPermit",
      "start",
      "startSource",
      "status",
      "stop",
    ]);
  });

  it("no other wrangler config declares a route, a service binding to the pipeline Worker or the entrypoint", () => {
    const configs = [
      ...readdirSync(apiRoot).filter((f) => /^wrangler.*\.jsonc$/.test(f)),
      "test/integration/wrangler.integration.jsonc",
      "../s2-probe/wrangler.jsonc",
    ];
    expect(configs).toContain("wrangler.jsonc");
    for (const f of configs) {
      const text = readFileSync(join(apiRoot, f), "utf8").replace(/^\s*\/\/.*$/gm, "");
      // PR 5: the binding of the theme-route Workflow (wrangler-config.test.ts).
      if (f === "wrangler.jsonc") {
        expect(text.match(/RoutedRuns/g)).toHaveLength(1);
        continue;
      }
      expect(text, f).not.toMatch(/RoutedRuns/);
      expect(text, f).not.toMatch(/"service"\s*:\s*"paperpilot-pipeline"/);
      if (f === "wrangler.pipeline.jsonc") expect(text).not.toMatch(/"routes?"\s*:/);
    }
  });

  it("no source but the pipeline Worker and the theme route names it", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.ts$/.test(e.name) && /RoutedRuns|routed-runs/.test(readFileSync(p, "utf8")))
          hits.push(p.slice(apiRoot.length + 1));
      }
    };
    walk(join(apiRoot, "src"));
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits)
      expect(h).toMatch(
        /^src\/(pipeline\/|theme-route\/|(index|types|routes\/theme-rehearsal|lib\/rehearsal-ledger)\.ts$)/,
      );
    // The production Worker takes its types only, never its code.
    expect(readFileSync(join(apiRoot, "src/theme-route/pair.ts"), "utf8")).toMatch(
      /import type \{[^}]*\} from "\.\.\/pipeline\/routed-runs\.js"/,
    );
    expect(readFileSync(join(apiRoot, "src/pipeline/routes.ts"), "utf8")).not.toMatch(/routed/i);
  });

  const PATHS = [
    "/",
    "/RoutedRuns",
    "/start",
    "/api/pipeline/start",
    "/api/pipeline/status",
    "/api/pipeline/stop",
    "/api/pipeline/routed",
    "/api/pipeline/RoutedRuns/start",
    "/api/pipeline/startRouted",
  ];
  const post = (path: string, headers: Record<string, string> = {}, body: unknown = reqOf(1)) =>
    new Request(`https://paperpilot-pipeline.example.workers.dev${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const operator = { authorization: "Bearer operator-token" };

  it("the public fetch answers 404 on every path without PIPELINE_ENABLED, the right token included", async () => {
    const w = world({ PIPELINE_TOKEN: "operator-token" });
    for (const path of PATHS) {
      const res = await worker.fetch(post(path, operator), w.env as never);
      expect(res.status, path).toBe(404);
    }
    expect(w.touched).toEqual([]);
  });

  it("with PIPELINE_ENABLED the operator's routes still need the token, and no path reaches the pair", async () => {
    const w = world({ PIPELINE_ENABLED: "1", PIPELINE_TOKEN: "operator-token" });
    const refused: Record<string, string>[] = [{}, { authorization: "Bearer nope" }];
    for (const op of ["start", "status", "stop"])
      for (const headers of refused) {
        const res = await worker.fetch(post(`/api/pipeline/${op}`, headers), w.env as never);
        expect(res.status, op).toBe(401);
      }
    for (const path of PATHS) {
      const res = await worker.fetch(post(path, operator), w.env as never);
      expect(res.ok, path).toBe(false);
    }
    expect(w.touched).toEqual([]);
  });

  it("an operator's start body cannot ask for a routed run: it keeps 90 minutes", async () => {
    const w = world({ PIPELINE_ENABLED: "1", PIPELINE_TOKEN: "operator-token" });
    const body = { ...operatorSpec("op-1"), slot: "shadow-0", routed: { request_id: idOf(1) } };
    const res = await worker.fetch(post("/api/pipeline/start", operator, body), w.env as never);
    expect(res.status).toBe(202);
    expect(w.s0.record()?.routed).toBeUndefined();
    expect(w.s0.state.alarm).toBe(T0 + PIPELINE_MAX_RUN_MS);
    vi.setSystemTime(T0 + PIPELINE_ROUTED_MAX_RUN_MS + MIN);
    await w.s0.object.alarm();
    expect(w.s0.state.running).toBe(true);
    expect(ledger(w)).toEqual([]);
  });
});

// ------------------------------------------------------------ what a start runs

describe("#1108: the pair is fixed in the entrypoint", () => {
  it("starts A (candidate) on shadow-0 and V (prefetch) on shadow-1 with the fixed forms", async () => {
    const w = world();
    const ids = routedRunIds(idOf(1));
    expect(await w.routed.start(reqOf(1))).toEqual({
      ok: true,
      request_id: idOf(1),
      image_commit: COMMIT,
      a: { slot: "shadow-0", run_id: ids.a, started: true },
      v: { slot: "shadow-1", run_id: ids.v, started: true },
    });
    const [a, v] = [w.s0.starts[0]!, w.s1.starts[0]!];
    expect(a.entrypoint.slice(5)).toEqual(["--theme", "Object Detection", ...ROUTED_THEME_ARGS]);
    expect(v.entrypoint.slice(5)).toEqual([]);
    // #1150: only V, whose gate is CPU-bound, gets 4 vCPU; #1187: 4 GiB each
    // (the way back, ROUTED_SIZES, is one line: both settings are pinned here)
    expect([a.instance, v.instance]).toEqual(
      {
        "4gib": [
          { vcpu: 2, memoryMib: 4096, diskMb: 16_000 },
          { vcpu: 4, memoryMib: 4096, diskMb: 20_000 },
        ],
        standard: ["standard-3", "standard-4"],
      }[ROUTED_SIZES],
    );
    expect([a.enableInternet, v.enableInternet]).toEqual([false, false]);
    expect(a.env).toMatchObject({
      PAPERPILOT_PACER_LANE: "quick",
      PAPERPILOT_ARXIV_HTML: "on",
      PAPERPILOT_ARXIV_HTML_MAX_FETCHES: "10",
      PAPERPILOT_CROSSREF_REFERENCES: "on",
      PAPERPILOT_DBLP_VENUES: "on",
      PAPERPILOT_S2_DESCENDANT_SEARCH: "off",
      PAPERPILOT_RUN_GATE_MODE: "candidate",
      PAPERPILOT_RUN_GATE_TIP: TIP,
      PAPERPILOT_RUN_GATE_TREE: TREE,
    });
    expect(v.env).toMatchObject({
      PAPERPILOT_PACER_LANE: "background",
      PAPERPILOT_RUN_GATE_MODE: "verify",
      PAPERPILOT_RUN_GATE_CODE: "image",
      PAPERPILOT_RUN_GATE_VERIFY_PREFETCH: "on",
      PAPERPILOT_RUN_GATE_VERIFY_SOURCE: "candidate",
      PAPERPILOT_RUN_GATE_TIP: TIP,
    });
    expect(w.s1.record()?.gate).toMatchObject({ verify_run: ids.a, verify_slot: "shadow-0" });
  });

  it("builds with theme-on-demand.yml's quick arguments", () => {
    const wf = readFileSync(join(repoRoot, ".github/workflows/theme-on-demand.yml"), "utf8");
    const quick = /--theme "\$THEME_INPUT" \\\n([\s\S]*?)--result-json/.exec(wf)?.[1] ?? "";
    expect(quick.replace(/\\\n/g, " ").trim().split(/\s+/)).toEqual([...ROUTED_THEME_ARGS]);
  });

  it("refuses every extra field and every malformed value, before touching a slot", async () => {
    const w = world();
    const extra = ["args", "features", "instance", "lane", "slot", "gate", "runId", "maxRunMs"];
    const bad: unknown[] = [
      ...extra.map((k) => reqOf(1, { [k]: "x" })),
      ...["request_id", "theme", "tip", "tree"].map((k) =>
        Object.fromEntries(Object.entries(reqOf(1)).filter(([name]) => name !== k)),
      ),
      reqOf(1, { theme: "--output=/x" }),
      reqOf(1, { theme: "a\nb" }),
      reqOf(1, { theme: ["Object Detection"] }),
      reqOf(1, { tip: "develop" }),
      reqOf(1, { tree: TREE.toUpperCase() }),
      reqOf(1, { request_id: "manual" }),
      reqOf(1, { request_id: `${idOf(1)}\n` }),
      null,
      undefined,
      "x",
      [reqOf(1)],
    ];
    for (const r of bad)
      expect(await w.routed.start(r), JSON.stringify(r)).toMatchObject({
        ok: false,
        error: "invalid_request",
        retryable: false,
      });
    for (const r of [{ request_id: idOf(1), slot: "shadow-0" }, {}, null, idOf(1)])
      for (const call of [w.routed.status(r), w.routed.stop(r)])
        expect(await call).toMatchObject({ ok: false, error: "invalid_request" });
    expect(w.touched).toEqual([]);
  });

  it("a rehearsal id fits the run id limit", async () => {
    const w = world();
    const request_id = idOf(1, "rehearsal");
    expect(await w.routed.start(reqOf(1, { request_id }))).toMatchObject({ ok: true });
    expect(w.s0.record()?.runId).toHaveLength(48);
  });

  it("returns the deployed commit, and null when it is absent or not a commit", async () => {
    expect((await statusOf(world(), 1)).image_commit).toBe(COMMIT);
    for (const v of [undefined, "", "unknown", COMMIT.slice(1)])
      expect((await statusOf(world({ PIPELINE_IMAGE_COMMIT: v }), 1)).image_commit).toBeNull();
  });
});

// ------------------------------------------------------------ the ceiling

describe("#1108: 14 minutes for a routed run", () => {
  it("both Containers are destroyed at 14 minutes, not before", async () => {
    const w = world();
    await w.routed.start(reqOf(1));
    expect(PIPELINE_ROUTED_MAX_RUN_MS).toBe(14 * MIN);
    expect(w.s0.state.alarm).toBe(T0 + 14 * MIN);
    for (let t = T0; t < T0 + 14 * MIN; t += 30_000) {
      vi.setSystemTime(t);
      await w.s0.tick();
      await w.s1.tick();
      expect(w.s1.state.alarm).toBeLessThanOrEqual(T0 + 14 * MIN);
    }
    expect([w.s0.state.running, w.s1.state.running]).toEqual([true, true]);
    vi.setSystemTime(T0 + 14 * MIN);
    await w.s0.tick();
    await w.s1.tick();
    expect([w.s0.state.running, w.s1.state.running]).toEqual([false, false]);
    const s = await statusOf(w, 1);
    expect(s.a.run?.outcome).toBe("timed_out");
    expect(s.v.run?.outcome).toBe("timed_out");
  });

  it("#1150: a month of pairs that all run to the ceiling at full CPU stays within $1.5", async () => {
    // vCPU, GiB, GB (containers/platform/limits/) at $ per vCPU-, GiB- and GB-second
    // (containers/platform/pricing/, read 2027-01-01; the included usage is not deducted).
    const sizes: Record<string, [number, number, number]> = {
      "standard-3": [2, 8, 16],
      "standard-4": [4, 12, 20],
    };
    const w = world();
    await w.routed.start(reqOf(1));
    const perSecond = [w.s0, w.s1].map((s) => {
      const { instance } = s.starts[0]!;
      const [vcpu, gib, gb] =
        typeof instance === "string"
          ? sizes[instance]!
          : [instance.vcpu, instance.memoryMib / 1024, instance.diskMb / 1000];
      return vcpu * 0.00002 + gib * 0.0000025 + gb * 0.00000007;
    });
    const seconds = PIPELINE_ROUTED_MAX_RUN_MS / 1000;
    // #1187: one pair at worst.
    const pair = { "4gib": 0.12, standard: 0.146 }[ROUTED_SIZES];
    expect(seconds * (perSecond[0]! + perSecond[1]!)).toBeLessThanOrEqual(pair);
    const month = ROUTE_CAP_PER_MONTH * seconds * (perSecond[0]! + perSecond[1]!);
    expect(ROUTE_CAP_PER_MONTH).toBe(10);
    expect(month).toBeLessThanOrEqual(1.5);
  });
});

describe("#1108: a Container that comes up late is still destroyed", () => {
  /** Runs both slots' alarms from now to `until`, `step` apart. */
  async function run(w: World, until: number, poll = false, step = 30_000) {
    while (Date.now() < until) {
      vi.setSystemTime(Math.min(until, Date.now() + step));
      if (poll) await statusOf(w, 1);
      for (const s of [w.s0, w.s1]) await s.tick();
    }
  }
  const slow = () => {
    const w = world();
    for (const s of [w.s0, w.s1]) Object.assign(s.state, { slowBoot: true, failDestroy: true });
    return w;
  };
  async function comesUp(w: World) {
    for (const s of [w.s0, w.s1]) {
      const { destroys } = s.state;
      Object.assign(s.state, { running: true, failDestroy: false });
      expect(s.state.alarm).toBeLessThanOrEqual(Date.now() + 30_000);
      vi.setSystemTime(s.state.alarm!);
      await s.tick();
      expect([s.state.running, s.state.destroys]).toEqual([false, destroys + 1]);
      expect(s.state.alarm).toBeNull();
    }
  }

  it.each([false, true])("after the 14-minute ceiling (status polled: %s)", async (poll) => {
    const w = slow();
    await w.routed.start(reqOf(1));
    await run(w, T0 + 14 * MIN, poll);
    // The ceiling ended the run and tried to destroy it, and goes on looking.
    const s = await statusOf(w, 1);
    for (const r of [s.a, s.v])
      expect(r).toMatchObject({
        busy: false,
        run: { outcome: "timed_out", endedAt: T0 + 14 * MIN },
      });
    expect([w.s0.state.destroys, w.s1.state.destroys]).toEqual([1, 1]);
    await run(w, T0 + 25 * MIN, poll);
    await comesUp(w);
    expect((await statusOf(w, 1)).a.run?.outcome).toBe("timed_out");
  });

  it("a poll at the ceiling, before the late alarm, does not end the watch", async () => {
    const w = slow();
    await w.routed.start(reqOf(1));
    vi.setSystemTime(T0 + 14 * MIN + 5_000);
    expect((await statusOf(w, 1)).a.run?.outcome).toBeNull();
    for (const s of [w.s0, w.s1]) await s.tick();
    expect((await statusOf(w, 1)).a.run?.outcome).toBe("timed_out");
    await run(w, T0 + 25 * MIN);
    await comesUp(w);
  });

  it("after a stop at 5 minutes, past the ceiling, and after a second stop", async () => {
    const w = slow();
    await w.routed.start(reqOf(1));
    await run(w, T0 + 5 * MIN);
    await w.routed.stop({ request_id: idOf(1) });
    await run(w, T0 + 25 * MIN);
    expect(await w.routed.stop({ request_id: idOf(1) })).toMatchObject({ ok: true });
    expect([w.s0.state.alarm, w.s1.state.alarm]).toEqual([
      Date.now() + 30_000,
      Date.now() + 30_000,
    ]);
    await run(w, T0 + 40 * MIN);
    await comesUp(w);
    expect((await statusOf(w, 1)).a.run?.outcome).toBe("stopped");
  });

  it("the watch ends at the operator's ceiling, one last look included", async () => {
    for (const late of [false, true]) {
      const w = slow();
      await w.routed.start(reqOf(1));
      await run(w, T0 + PIPELINE_MAX_RUN_MS - 1);
      expect([w.s0.state.alarm, w.s1.state.alarm]).toEqual([
        T0 + PIPELINE_MAX_RUN_MS,
        T0 + PIPELINE_MAX_RUN_MS,
      ]);
      if (late) await comesUp(w);
      else {
        await run(w, T0 + PIPELINE_MAX_RUN_MS);
        expect([w.s0.state.alarm, w.s1.state.alarm]).toEqual([null, null]);
      }
      vi.setSystemTime(T0);
    }
  });

  it("does not keep the slot: the next pair starts, and a refused start keeps the watch", async () => {
    const w = slow();
    await w.routed.start(reqOf(1));
    await run(w, T0 + 21 * MIN);
    w.s0.state.failStart = true; // the first Container is booting, start() throws
    expect(await w.routed.start(reqOf(2))).toMatchObject({ reason: "start_failed" });
    expect(w.s0.record()?.runId).toBe(routedRunIds(idOf(1)).a);
    expect(w.s0.state.alarm).toBe(Date.now() + 30_000);
    w.s0.state.failStart = false;
    for (const s of [w.s0, w.s1]) s.state.slowBoot = false;
    expect(await w.routed.start(reqOf(3))).toMatchObject({ ok: true, a: { started: true } });
    expect(w.s0.state.alarm).toBe(Date.now() + 14 * MIN);
  });

  it("the next pair's alarms after a watched run do not stop its Containers", async () => {
    const w = slow();
    await w.routed.start(reqOf(1));
    await run(w, T0 + 21 * MIN); // timed out, never seen running, still watched
    expect(w.s0.record()).toMatchObject({ outcome: "timed_out" });
    for (const s of [w.s0, w.s1]) Object.assign(s.state, { slowBoot: false, failDestroy: false });
    const at = Date.now();
    const before = [w.s0.state.destroys, w.s1.state.destroys];
    expect(await w.routed.start(reqOf(2))).toMatchObject({ ok: true });
    // The first run's 30-second watch would have looked many times by then.
    for (const s of [w.s0, w.s1]) await s.object.alarm();
    await run(w, at + 14 * MIN - 1);
    for (const s of [w.s0, w.s1]) {
      expect(s.state.running).toBe(true);
      expect(s.record()?.endedAt).toBeUndefined();
    }
    expect([w.s0.state.destroys, w.s1.state.destroys]).toEqual(before);
  });

  it("an alarm during the next start waits for it at the usual pace", async () => {
    const w = slow();
    await w.routed.start(reqOf(1));
    await run(w, T0 + 25 * MIN);
    let release = () => {};
    w.s0.state.hold = new Promise((r) => {
      release = r;
    });
    const starting = w.routed.start(reqOf(2));
    while ((await statusOf(w, 2)).a.starting !== "this") await Promise.resolve();
    await w.s0.object.alarm();
    expect(w.s0.state.alarm).toBe(Date.now() + 30_000);
    release();
    await starting;
  });

  it("an operator's run is what it was: nothing seen by its ceiling = unknown", async () => {
    const w = slow();
    await w.s0.object.start(operatorSpec("op-1"));
    vi.setSystemTime(T0 + PIPELINE_MAX_RUN_MS);
    await w.s0.tick();
    expect(w.s0.record()).toMatchObject({ outcome: "unknown" });
    expect([w.s0.state.destroys, w.s0.state.alarm]).toEqual([0, null]);
  });
});

// ------------------------------------------------------------ the day's cap

describe("#1108: 10 pairs a UTC day, counted before the start", () => {
  async function fill(w: World, count: number) {
    for (let n = 1; n <= count; n += 1) {
      expect(await w.routed.start(reqOf(n)), String(n)).toMatchObject({ ok: true });
      await finishPair(w);
    }
  }

  it("refuses the 11th without starting anything, and opens again the next UTC day", async () => {
    expect(ROUTED_PAIRS_PER_DAY).toBe(10);
    const w = world();
    await fill(w, 10);
    expect(await w.routed.start(reqOf(11))).toMatchObject({
      ok: false,
      error: "daily_limit",
      retryable: false,
    });
    expect([w.s0.starts.length, w.s1.starts.length]).toEqual([10, 10]);
    expect(await statusOf(w, 11)).toMatchObject({ known: false, pairs_today: 10 });
    vi.setSystemTime(Date.parse("2027-01-11T00:00:00Z"));
    expect(await w.routed.start(reqOf(11))).toMatchObject({ ok: true });
    expect((await statusOf(w, 11)).pairs_today).toBe(1);
  });

  it("the cap holds in the slot's object itself, whatever the entrypoint read before", async () => {
    const w = world();
    await fill(w, 10);
    vi.spyOn(w.s0.object, "routedLedger").mockResolvedValue({
      entry: null,
      stopped: false,
      pairs_today: 0,
    });
    expect(await w.routed.start(reqOf(11))).toMatchObject({ ok: false, error: "daily_limit" });
    expect(w.s0.starts).toHaveLength(10);
  });

  it("a repeated request counts once, across midnight too, and starts nothing twice", async () => {
    const w = world();
    vi.setSystemTime(Date.parse("2027-01-10T23:59:00Z"));
    await w.routed.start(reqOf(1));
    vi.setSystemTime(Date.parse("2027-01-11T00:01:00Z"));
    for (let i = 0; i < 3; i += 1)
      expect(await w.routed.start(reqOf(1))).toMatchObject({
        ok: true,
        a: { started: false },
        v: { started: false },
      });
    expect(ledger(w)).toHaveLength(1);
    expect((await statusOf(w, 1)).pairs_today).toBe(0);
    expect([w.s0.starts.length, w.s1.starts.length]).toEqual([1, 1]);
  });

  it("is written before the Container starts: a failed start stays counted", async () => {
    const w = world();
    w.s0.state.failStart = true;
    expect(await w.routed.start(reqOf(1))).toMatchObject({
      ok: false,
      error: "a_not_started",
      reason: "start_failed",
      retryable: false,
    });
    expect(ledger(w)).toHaveLength(1);
    expect(w.s1.starts).toHaveLength(0);
  });

  it("a start refused before it ran can be repeated, and is still one count", async () => {
    const w = world();
    const bucket = w.env.SHADOW_R2 as ReturnType<typeof fakeBucket>;
    vi.spyOn(bucket, "list").mockRejectedValueOnce(new Error("r2 down"));
    expect(await w.routed.start(reqOf(1))).toMatchObject({
      ok: false,
      error: "a_not_started",
      reason: "shadow_check_failed",
      retryable: true,
    });
    expect(ledger(w)).toHaveLength(1);
    expect(await w.routed.start(reqOf(1))).toMatchObject({ ok: true, a: { started: true } });
    expect(ledger(w)).toHaveLength(1);
  });

  it("an unreadable count starts nothing", async () => {
    const w = world();
    w.s0.storage.set(ROUTED_LEDGER_KEY, { broken: true });
    expect(await w.routed.start(reqOf(1))).toMatchObject({ ok: false, error: "unavailable" });
    expect([w.s0.starts.length, w.s1.starts.length]).toEqual([0, 0]);
  });

  it("the same request with another theme, tip or tree is refused", async () => {
    const w = world();
    await w.routed.start(reqOf(1));
    for (const over of [{ theme: "Other Theme" }, { tip: TREE }, { tree: TIP }])
      expect(await w.routed.start(reqOf(1, over))).toMatchObject({
        ok: false,
        error: "request_mismatch",
      });
  });
});

describe("#1108: a request may start for 30 minutes after its count", () => {
  it("an old request is refused after its tombstones are gone, without a start or a count", async () => {
    // The hole: the run ids are free again long before the count is forgotten.
    expect(ROUTED_REQUEST_TTL_MS).toBe(30 * MIN);
    expect(ROUTED_REQUEST_TTL_MS).toBeLessThan(RUN_ID_TOMBSTONE_TTL_MS);
    const w = world();
    w.s0.state.failStart = true; // counted, and no R2 object remembers the run id
    await w.routed.start(reqOf(1));
    w.s0.state.failStart = false;
    vi.setSystemTime(T0 + 4 * 60 * MIN);
    await forgetTombstones(w, 1);
    const expired = { ok: false, error: "request_expired", retryable: false };
    expect(await w.routed.start(reqOf(1))).toMatchObject(expired);
    // The slot's object refuses it too, whatever the entrypoint read before.
    const read = vi.spyOn(w.s0.object, "routedLedger");
    read.mockResolvedValueOnce({ entry: null, stopped: false, pairs_today: 0 });
    expect(await w.routed.start(reqOf(1))).toMatchObject(expired);
    expect([w.s0.starts.length, w.s1.starts.length]).toEqual([0, 0]);
    expect(ledger(w)).toHaveLength(1);
  });

  it("the last repeat is at 30 minutes; a stop and a mismatch are named first", async () => {
    const w = world();
    const bucket = w.env.SHADOW_R2 as ReturnType<typeof fakeBucket>;
    vi.spyOn(bucket, "list").mockRejectedValueOnce(new Error("r2 down"));
    await w.routed.start(reqOf(1)); // counted, not started, run id not used
    vi.setSystemTime(T0 + 30 * MIN + 1);
    expect(await w.routed.start(reqOf(1))).toMatchObject({ error: "request_expired" });
    expect(await w.routed.start(reqOf(1, { tip: TREE }))).toMatchObject({
      error: "request_mismatch",
    });
    vi.setSystemTime(T0 + 30 * MIN);
    expect(await w.routed.start(reqOf(1))).toMatchObject({ ok: true, a: { started: true } });
    // Past the limit with A still there: the caller is told to stop it.
    vi.setSystemTime(T0 + 31 * MIN);
    expect(await w.routed.start(reqOf(1))).toMatchObject({
      error: "request_expired",
      retryable: false,
      a_started: true,
    });
    await w.routed.stop({ request_id: idOf(1) });
    vi.setSystemTime(T0 + 60 * MIN);
    expect(await w.routed.start(reqOf(1))).toMatchObject({ error: "request_stopped" });
  });
});

// ------------------------------------------------------------ half a pair

describe("#1108: A started and V did not", () => {
  it("a repeat starts only V, without a second count", async () => {
    const w = world();
    // Once: the next call reaches the real method again.
    vi.spyOn(w.s1.object, "startRouted").mockRejectedValueOnce(new Error("reset"));
    expect(await w.routed.start(reqOf(1))).toMatchObject({
      ok: false,
      error: "unavailable",
      retryable: true,
      a_started: true,
    });
    expect([w.s0.starts.length, w.s1.starts.length]).toEqual([1, 0]);
    vi.setSystemTime(T0 + MIN);
    expect(await w.routed.start(reqOf(1))).toMatchObject({
      ok: true,
      a: { started: false },
      v: { started: true },
    });
    expect([w.s0.starts.length, w.s1.starts.length]).toEqual([1, 1]);
    expect(ledger(w)).toHaveLength(1);
  });

  it("V's slot taken after A started: busy, and worth another call", async () => {
    // By a start that got in between, then by a run that is simply there.
    const w = world();
    vi.spyOn(w.s1.object, "startRouted").mockResolvedValueOnce({ ok: false, error: "busy" });
    const busy = { ok: false, error: "busy", slot: "shadow-1", retryable: true, a_started: true };
    expect(await w.routed.start(reqOf(1))).toMatchObject(busy);
    await w.s1.object.start(operatorSpec("op-1"));
    expect(await w.routed.start(reqOf(1))).toMatchObject(busy);
    await w.s1.exit(0);
    expect(await w.routed.start(reqOf(1))).toMatchObject({
      ok: true,
      a: { started: false },
      v: { started: true },
    });
    expect(ledger(w)).toHaveLength(1);
  });

  it("does not start V for an A that already failed", async () => {
    const w = world();
    vi.spyOn(w.s1.object, "startRouted").mockRejectedValueOnce(new Error("reset"));
    await w.routed.start(reqOf(1));
    await w.s0.exit(5);
    expect(await w.routed.start(reqOf(1))).toMatchObject({
      ok: false,
      error: "source_ended",
      reason: "failed",
    });
    expect(w.s1.starts).toHaveLength(0);
  });
});

// ------------------------------------------------------------ A first

describe("#1187: startSource starts A alone, start adds V", () => {
  it("A first, counted once; V by the same request 90 seconds later, with its own ceiling", async () => {
    const w = world();
    const ids = routedRunIds(idOf(1));
    const parts = (a: boolean, v: boolean) => ({
      ok: true,
      a: { run_id: ids.a, started: a },
      v: { run_id: ids.v, started: v },
    });
    expect(await w.routed.startSource(reqOf(1))).toMatchObject(parts(true, false));
    expect(await w.routed.startSource(reqOf(1))).toMatchObject(parts(false, false));
    expect([w.s0.starts.length, w.s1.starts.length]).toEqual([1, 0]);
    expect((await statusOf(w, 1)).v).toMatchObject({ holds: "none", busy: false, run: null });
    vi.setSystemTime(T0 + 90_000);
    expect(await w.routed.start(reqOf(1))).toMatchObject(parts(false, true));
    expect(await w.routed.start(reqOf(1))).toMatchObject(parts(false, false));
    expect([w.s0.starts.length, w.s1.starts.length]).toEqual([1, 1]);
    expect(ledger(w)).toHaveLength(1);
    expect(w.s0.state.alarm).toBe(T0 + 14 * MIN);
    // V's own 14 minutes, when A can not tell it anything any more.
    w.s1.object.verifySourceFor = async () => ({ ok: false, error: "verify_waiting" }) as never;
    vi.setSystemTime(T0 + 90_000 + 14 * MIN);
    await w.s1.tick();
    expect(w.s1.state.running).toBe(false);
    expect((await statusOf(w, 1)).v.run?.outcome).toBe("timed_out");
  });

  it("checks the same things: the body, both slots, the count, a stop", async () => {
    const w = world();
    expect(await w.routed.startSource(reqOf(1, { instance: "x" }))).toMatchObject({
      error: "invalid_request",
    });
    await w.s1.object.start(operatorSpec("op-1"));
    expect(await w.routed.startSource(reqOf(1))).toMatchObject({ error: "busy", slot: "shadow-1" });
    expect(w.s0.starts).toHaveLength(0);
    expect(ledger(w)).toEqual([]);

    const x = world();
    await x.routed.startSource(reqOf(2));
    // Another request gets neither slot while A runs alone.
    expect(await x.routed.start(reqOf(3))).toMatchObject({ error: "busy" });
    expect(await x.routed.stop({ request_id: idOf(2) })).toMatchObject({
      ok: true,
      a: "stopped",
      v: "not_held",
    });
    // V's start, late: never.
    expect(await x.routed.start(reqOf(2))).toMatchObject({ error: "request_stopped" });
    expect([x.s0.starts.length, x.s1.starts.length]).toEqual([1, 0]);
  });

  it("A ended first: V still starts after a good end, never after a bad one", async () => {
    for (const [code, v] of [
      [0, 1],
      [137, 0],
    ] as const) {
      const w = world();
      await w.routed.startSource(reqOf(1));
      await w.s0.exit(code);
      expect(await w.routed.start(reqOf(1))).toMatchObject(
        v ? { ok: true, v: { started: true } } : { ok: false, error: "source_ended" },
      );
      expect(w.s1.starts).toHaveLength(v);
    }
  });

  it("a run killed for memory: failed, exit code 137, its numbers in the status", async () => {
    const w = world();
    const { a } = routedRunIds(idOf(1));
    await w.routed.startSource(reqOf(1));
    const usage = { memory_peak_mib: 4096, memory_limit_mib: 4096, cpu_ms: 90_000, oom_kills: 1 };
    await w.s0.object.recordSummary(a, { ...summary(137), timing: { usage } });
    await w.s0.settle();
    await w.s0.exit(137);
    const s = await statusOf(w, 1);
    expect(s.a.run).toMatchObject({ outcome: "failed", exitCode: 137 });
    expect(s.a.summary?.usage).toEqual(usage);
    expect(judgePair(s, false)).toEqual({
      kind: "failed",
      reason: "a_failed",
      detail: "a_out_of_memory",
    });
  });
});

// ------------------------------------------------------------ one at a time

describe("#1108: a second request while the slots are used", () => {
  it("is refused as busy, is not counted, and the first pair keeps running", async () => {
    const w = world();
    await w.routed.start(reqOf(1));
    expect(await w.routed.start(reqOf(2))).toMatchObject({
      ok: false,
      error: "busy",
      retryable: false,
    });
    expect([w.s0.state.running, w.s1.state.running]).toEqual([true, true]);
    expect([w.s0.state.destroys, w.s1.state.destroys]).toEqual([0, 0]);
    expect(ledger(w).map((e) => e.request_id)).toEqual([idOf(1)]);
    const s = await statusOf(w, 2);
    expect(s.a).toMatchObject({ holds: "other", busy: true, run: null });
    expect(JSON.stringify(s)).not.toContain(idOf(1));
  });

  it("two requests at the same moment: one pair, one count", async () => {
    const w = world();
    const both = await Promise.all([w.routed.start(reqOf(1)), w.routed.start(reqOf(2))]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.find((r) => !r.ok)).toMatchObject({ error: "busy" });
    expect(ledger(w)).toHaveLength(1);
    expect([w.s0.starts.length, w.s1.starts.length]).toEqual([1, 1]);
    expect(w.s1.record()?.routed).toEqual(w.s0.record()?.routed);
  });

  it("an operator's run on either slot refuses the pair before A starts", async () => {
    for (const slot of ["s0", "s1"] as const) {
      const w = world();
      expect((await w[slot].object.start(operatorSpec("op-1"))).status).toBe(202);
      expect(await w.routed.start(reqOf(1)), slot).toMatchObject({ ok: false, error: "busy" });
      expect(w.s0.starts.length + w.s1.starts.length).toBe(1);
      expect(w[slot].state.running).toBe(true);
      expect(ledger(w)).toEqual([]);
    }
  });
});

// ------------------------------------------------------------ stop

describe("#1108: stop names its run", () => {
  it("stops both of its own runs", async () => {
    const w = world();
    await w.routed.start(reqOf(1));
    expect(await w.routed.stop({ request_id: idOf(1) })).toEqual({
      ok: true,
      request_id: idOf(1),
      a: "stopped",
      v: "stopped",
    });
    expect([w.s0.state.running, w.s1.state.running]).toEqual([false, false]);
  });

  it("a late cleanup of the first request leaves the next one's Containers and alarms alone", async () => {
    const w = world();
    await w.routed.start(reqOf(1));
    await finishPair(w);
    vi.setSystemTime(T0 + 5 * MIN);
    await w.routed.start(reqOf(2));
    const look = () => [w.s0, w.s1].map((s) => [structuredClone(s.record()), s.state.alarm]);
    const before = look();
    expect(await w.routed.stop({ request_id: idOf(1) })).toEqual({
      ok: true,
      request_id: idOf(1),
      a: "not_held",
      v: "not_held",
    });
    expect([w.s0.state.running, w.s1.state.running]).toEqual([true, true]);
    expect([w.s0.state.destroys, w.s1.state.destroys]).toEqual([0, 0]);
    expect(look()).toEqual(before);
    expect((await statusOf(w, 2)).stopped).toBe(false);
  });

  it("does not touch an operator's run", async () => {
    const w = world();
    await w.s0.object.start(operatorSpec("op-1"));
    expect(await w.routed.stop({ request_id: idOf(1) })).toMatchObject({ ok: true, a: "not_held" });
    expect(w.s0.state.running).toBe(true);
  });

  it("a stopped request never starts again, a start still on its way included", async () => {
    const w = world();
    await w.routed.start(reqOf(1));
    await w.routed.stop({ request_id: idOf(1) });
    expect(await w.routed.start(reqOf(1))).toMatchObject({ ok: false, error: "request_stopped" });
    // Request 2's stop arrives before its start does.
    await w.routed.stop({ request_id: idOf(2) });
    expect(await w.routed.start(reqOf(2))).toMatchObject({
      ok: false,
      error: "request_stopped",
      retryable: false,
    });
    expect(await statusOf(w, 2)).toMatchObject({ known: false, stopped: true });
    expect([w.s0.starts.length, w.s1.starts.length]).toEqual([1, 1]);
    expect(ledger(w)).toHaveLength(1);
  });

  it("a stop before the count outlives the run id's tombstone, for 7 days", async () => {
    const w = world();
    await w.routed.stop({ request_id: idOf(1) });
    await w.routed.stop({ request_id: idOf(1) });
    expect(w.s0.storage.get(ROUTED_STOPS_KEY)).toEqual([{ request_id: idOf(1), at: T0 }]);
    vi.setSystemTime(T0 + 4 * 60 * MIN);
    await forgetTombstones(w, 1);
    expect(await w.routed.start(reqOf(1))).toMatchObject({ error: "request_stopped" });
    // The slot's object refuses it too, whatever the entrypoint read before.
    const read = vi.spyOn(w.s0.object, "routedLedger");
    read.mockResolvedValueOnce({ entry: null, stopped: false, pairs_today: 0 });
    expect(await w.routed.start(reqOf(1))).toMatchObject({ error: "request_stopped" });
    vi.setSystemTime(T0 + 7 * 24 * 60 * MIN - 1);
    expect(await w.routed.start(reqOf(1))).toMatchObject({ error: "request_stopped" });
    expect(w.s0.starts).toHaveLength(0);
    // Only that request, and the marker does not stay for ever.
    expect(await w.routed.start(reqOf(2))).toMatchObject({ ok: true });
    vi.setSystemTime(T0 + 7 * 24 * 60 * MIN);
    expect((await statusOf(w, 1)).stopped).toBe(false);
    await w.routed.stop({ request_id: idOf(3) });
    expect(w.s0.storage.get(ROUTED_STOPS_KEY)).toMatchObject([{ request_id: idOf(3) }]);
  });

  it("unreadable stops start nothing, and still stop the Containers", async () => {
    const w = world();
    w.s0.storage.set(ROUTED_STOPS_KEY, { broken: true });
    expect(await w.routed.start(reqOf(1))).toMatchObject({ ok: false, error: "unavailable" });
    expect(w.s0.starts).toHaveLength(0);
    w.s0.storage.delete(ROUTED_STOPS_KEY);
    await w.routed.start(reqOf(1));
    w.s0.storage.set(ROUTED_STOPS_KEY, { broken: true });
    await w.routed.stop({ request_id: idOf(1) });
    expect([w.s0.state.running, w.s1.state.running]).toEqual([false, false]);
  });

  it("a stop during A's start asks to be repeated, and V never starts", async () => {
    const w = world();
    let release = () => {};
    w.s0.state.hold = new Promise((r) => {
      release = r;
    });
    const starting = w.routed.start(reqOf(1));
    while ((await statusOf(w, 1)).a.starting !== "this") await Promise.resolve();
    expect(await w.routed.start(reqOf(1))).toMatchObject({ error: "starting", retryable: true });
    expect(await w.routed.stop({ request_id: idOf(1) })).toMatchObject({
      ok: false,
      error: "stop_incomplete",
      retryable: true,
      a: "starting",
      v: "not_held",
    });
    release();
    expect(await starting).toMatchObject({
      ok: false,
      error: "v_not_started",
      reason: "run_id_used",
      a_started: true,
    });
    expect(await w.routed.stop({ request_id: idOf(1) })).toMatchObject({ ok: true, a: "stopped" });
    expect([w.s0.state.running, w.s1.starts.length]).toEqual([false, 0]);
  });

  it("says so when one slot could not be stopped, and still stops the other", async () => {
    const w = world();
    await w.routed.start(reqOf(1));
    vi.spyOn(w.s0.object, "stopRun").mockRejectedValueOnce(new Error("reset"));
    expect(await w.routed.stop({ request_id: idOf(1) })).toMatchObject({
      ok: false,
      error: "stop_incomplete",
      retryable: true,
      a: "failed",
      v: "stopped",
    });
    expect(await w.routed.stop({ request_id: idOf(1) })).toMatchObject({ ok: true });
    expect(w.s0.state.running).toBe(false);
  });

  it("the operator's stop still takes the slot, whoever holds it", async () => {
    const w = world();
    await w.routed.start(reqOf(1));
    expect(await w.s0.object.stop()).toEqual({ ok: true, wasRunning: true });
    expect(w.s0.state.running).toBe(false);
  });
});

// ------------------------------------------------------------ reading the end

describe("#1108: how a caller sees that a pair ended", () => {
  /** V's wrapper polls, is refused, posts its summary and exits 2. */
  async function vGivesUp(w: World) {
    const v = routedRunIds(idOf(1)).v;
    const answer = await w.s1.object.verifySourceFor(v);
    await w.s1.object.recordSummary(v, {
      ...summary(2),
      gate_verdict: {
        verdict: "error",
        mode: "publish",
        failures: 0,
        attributed: 0,
        first_failed: null,
        changed: null,
        tree: null,
        files_sha256: null,
        ms: 60_000,
        reason: "verify_source_failed",
        tarball_bytes: null,
        unpacked_bytes: null,
        fetch_ms: null,
        restore_ms: null,
        gate_ms: null,
      },
    });
    await w.s1.settle();
    await w.s1.exit(2);
    return answer;
  }

  it("A stopped: candidate.state stays pending and release.reason misleads; outcome and verifyWait.error tell", async () => {
    const w = world();
    await w.routed.start(reqOf(1));
    vi.setSystemTime(T0 + MIN);
    // A alone is stopped.
    await w.s0.object.stop();
    expect(await vGivesUp(w)).toMatchObject({ ok: false, error: "verify_source_not_passed" });
    const s = await statusOf(w, 1);
    // The two misleading fields, as they are.
    expect(s.a.candidate).toMatchObject({ state: "pending", reason: null });
    expect(s.v.release).toMatchObject({ state: "skipped", reason: "verify_marker_missing" });
    // What to read instead.
    expect(s.a.run).toMatchObject({ outcome: "stopped", exitCode: null, endedAt: T0 + MIN });
    expect(s.v.verifyWait?.error).toBe("verify_source_not_passed");
    expect(s.v.run).toMatchObject({ outcome: "failed", exitCode: 2 });
  });

  it("A finished without a candidate: source_reason carries A's reason", async () => {
    const w = world();
    await w.routed.start(reqOf(1));
    vi.setSystemTime(T0 + MIN);
    // The CLI succeeded, but no kernel report arrived: no candidate is written.
    await w.s0.object.recordSummary(routedRunIds(idOf(1)).a, summary(0));
    await w.s0.settle();
    await w.s0.exit(0);
    await vGivesUp(w);
    const s = await statusOf(w, 1);
    expect(s.a.run).toMatchObject({ outcome: "exited", exitCode: 0 });
    expect(s.a.candidate).toMatchObject({ state: "skipped", reason: "int8_kernel_unrecorded" });
    expect(s.v.verifyWait).toMatchObject({
      error: "verify_source_candidate_skipped",
      source_reason: "int8_kernel_unrecorded",
    });
  });

  it("a running pair, and slots nobody used", async () => {
    const w = world();
    expect(await statusOf(w, 1)).toMatchObject({
      known: false,
      stopped: false,
      a: { holds: "none", busy: false, run: null, verifyWait: null },
      v: { holds: "none", busy: false, run: null },
    });
    await w.routed.start(reqOf(1));
    expect(await statusOf(w, 1)).toMatchObject({
      known: true,
      pairs_today: 1,
      pairs_per_day: 10,
      a: { holds: "this", running: true, run: { outcome: null }, release: null },
      v: { holds: "this", running: true, verifyWait: { polls: 0 }, candidate: null },
    });
  });

  it("answers unavailable, not a throw, when a slot does not answer", async () => {
    const w = world();
    vi.spyOn(w.s1.object, "routedView").mockRejectedValue(new Error("reset"));
    const unbound = new RoutedRuns({} as never, {} as never);
    for (const r of [
      await w.routed.status({ request_id: idOf(1) }),
      await w.routed.start(reqOf(1)),
      await unbound.status({ request_id: idOf(1) }),
      await unbound.start(reqOf(1)),
    ])
      expect(r).toMatchObject({ ok: false, error: "unavailable", retryable: true });
    expect(w.s0.starts).toHaveLength(0);
  });
});
