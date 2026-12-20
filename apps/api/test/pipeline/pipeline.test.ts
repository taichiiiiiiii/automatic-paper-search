// #816 (stage 2 PR4, design 56 §1.3/§1.4/§4.1): the pipeline Worker's
// wiring — Container env, intercept registration, start/stop, routes, the
// egress entrypoint — and that the production Worker is untouched.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  EGRESS_PACED_HOSTS,
  EGRESS_PACER_RESERVATION_HEADER as PIPELINE_RESERVATION_HEADER,
} from "../../../pipeline/src/lineage/shared/egressReservation.js";
import { Pacer, type PacerBackend } from "../../src/durable/pacer-object.js";
import {
  buildEgressPolicy,
  EGRESS_KEY_PLACEHOLDER,
  EGRESS_PACER_RESERVATION_HEADER,
  egressInterceptHosts,
  pacerHookFromBackend,
  STATIC_EGRESS_RULES,
} from "../../src/egress/index.js";
import {
  PIPELINE_IMAGE_ENTRYPOINT,
  PIPELINE_MAX_RUN_MS,
  PIPELINE_SLOTS,
  PIPELINE_THEME_CLI,
  type PipelineEnv,
  type PipelineRunSpec,
  parseRunSpec,
  pipelineContainerEnv,
  pipelineEntrypoint,
} from "../../src/pipeline/container-env.js";
import {
  type ContainerControl,
  deleteAlarmIfRun,
  type PipelineRunRecord,
  type RunStore,
  registerEgressIntercepts,
  type StartResult,
  startPipelineRun,
  stopPipelineRun,
} from "../../src/pipeline/container-run.js";
import { egressPacerBackend, handleEgressRequest } from "../../src/pipeline/egress-entry.js";
import { handlePipelineRequest, type PipelineSlotBackend } from "../../src/pipeline/routes.js";
import { parseJsonc } from "../helpers/jsonc.js";

const here = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(here, "../..");
const repoRoot = resolve(apiRoot, "../..");
const readJsonc = (p: string) =>
  parseJsonc(readFileSync(join(apiRoot, p), "utf8")) as Record<string, unknown>;

const PACER_ORIGIN = "https://paperpilot-themes.example.workers.dev";
const SECRETS = {
  EGRESS_S2_API_KEY: "s2-secret-AAAA1111",
  EGRESS_OPENALEX_API_KEY: "oa-secret-BBBB2222",
  EGRESS_GROQ_API_KEY: "groq-secret-CCCC3333",
  EGRESS_GITHUB_TOKEN: "gh-secret-DDDD4444",
  PACER_TOKEN: "pacer-secret-EEEE5555",
};
const FULL_ENV: PipelineEnv = { ...SECRETS, EGRESS_PACER_ORIGIN: PACER_ORIGIN };
const SPEC: PipelineRunSpec = {
  runId: "shadow-1",
  lane: "background",
  args: ["--theme", "Flash Attention", "--output", "/app/out/lineage.json"],
};

describe("production is unchanged (Workers Builds deploys wrangler.jsonc on merge)", () => {
  const production = readJsonc("wrangler.jsonc");

  it("declares no Container, no pipeline binding, no new class", () => {
    expect(production.containers).toBeUndefined();
    expect(JSON.stringify(production)).not.toMatch(/PipelineContainer|PIPELINE|EGRESS_|Egress/);
    expect(production.main).toBe("src/index.ts");
    expect(production.name).toBe("paperpilot-themes");
  });

  it("the production entry does not import the pipeline Worker", () => {
    const entry = readFileSync(join(apiRoot, "src/index.ts"), "utf8");
    const app = readFileSync(join(apiRoot, "src/app.ts"), "utf8");
    expect(entry).not.toMatch(/pipeline\//);
    expect(app).not.toMatch(/pipeline\//);
  });
});

describe("wrangler.pipeline.jsonc (separate Worker, explicit deploy only)", () => {
  const cfg = readJsonc("wrangler.pipeline.jsonc");

  it("is its own Worker with the pipeline entry and no cron", () => {
    expect(cfg.name).toBe("paperpilot-pipeline");
    expect(cfg.main).toBe("src/pipeline/worker.ts");
    expect(cfg.triggers).toEqual({ crons: [] });
    expect(String(cfg.compatibility_date) >= "2025-11-17").toBe(true); // ctx.exports
    expect(cfg.vars).toEqual({}); // flags are secrets: a redeploy cannot flip them
  });

  it("uses the durable_object policy with the pipeline Dockerfile (repo root context)", () => {
    const containers = cfg.containers as Array<Record<string, unknown>>;
    expect(containers).toEqual([
      {
        class_name: "PipelineContainer",
        scheduling_policy: "durable_object",
        images: {
          base: { dockerfile: "../../docker/pipeline/Dockerfile", build_context: "../.." },
        },
      },
    ]);
    expect(existsSync(join(apiRoot, "../../docker/pipeline/Dockerfile"))).toBe(true);
    // container-image.yml builds with the repo root as context too
    const wf = readFileSync(join(repoRoot, ".github/workflows/container-image.yml"), "utf8");
    expect(wf).toContain("docker build -f docker/pipeline/Dockerfile");
  });

  it("binds its container DO and the production Pacer cross-script, migrating only its own class", () => {
    expect((cfg.durable_objects as { bindings: unknown[] }).bindings).toEqual([
      { name: "PIPELINE", class_name: "PipelineContainer" },
      { name: "PACER", class_name: "Pacer", script_name: "paperpilot-themes" },
    ]);
    expect(cfg.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["PipelineContainer"] }]);
  });

  it("the worker module exports exactly the classes the config and intercepts name", () => {
    const src = readFileSync(join(apiRoot, "src/pipeline/worker.ts"), "utf8");
    for (const cls of ["Egress", "EgressDeny", "PipelineContainer"])
      expect(src).toMatch(new RegExp(`export class ${cls} extends`));
  });
});

describe("image contract", () => {
  it("the Container command starts with the image's CA entrypoint", () => {
    const dockerfile = readFileSync(join(repoRoot, "docker/pipeline/Dockerfile"), "utf8");
    expect(dockerfile).toContain(`ENTRYPOINT ["${PIPELINE_IMAGE_ENTRYPOINT}"]`);
    const cmd = pipelineEntrypoint(SPEC);
    expect(cmd.slice(0, 5)).toEqual([
      PIPELINE_IMAGE_ENTRYPOINT,
      "node",
      "--import",
      "tsx",
      PIPELINE_THEME_CLI,
    ]);
    expect(cmd.slice(5)).toEqual(SPEC.args);
    expect(existsSync(join(repoRoot, PIPELINE_THEME_CLI))).toBe(true);
  });

  it("#817 L1: the command is the image's default CMD plus arguments — node --import tsx, never the pnpm/corepack shim", () => {
    // pnpm in the image is corepack's shim: as USER node with
    // enableInternet:false it would try to download pnpm and the run
    // would die before the CLI loads.
    const dockerfile = readFileSync(join(repoRoot, "docker/pipeline/Dockerfile"), "utf8");
    const cmdLine = dockerfile.split("\n").find((l) => l.startsWith("CMD "));
    expect(cmdLine).toBeDefined();
    const imageCmd = JSON.parse((cmdLine as string).slice(4)) as string[];
    const cmd = pipelineEntrypoint({ ...SPEC, args: [] });
    expect(cmd).toEqual([PIPELINE_IMAGE_ENTRYPOINT, ...imageCmd]);
    for (const shim of ["pnpm", "npx", "corepack", "yarn", "npm"])
      expect(pipelineEntrypoint(SPEC)).not.toContain(shim);
    expect(dockerfile).toMatch(/^USER node$/m);
  });

  it("the pipeline's paced hosts and header equal the intercept's pacer rules", () => {
    expect(PIPELINE_RESERVATION_HEADER).toBe(EGRESS_PACER_RESERVATION_HEADER);
    const fromPolicy = Object.fromEntries(
      STATIC_EGRESS_RULES.filter((r) => r.pacer).map((r) => [
        r.host,
        {
          resource: r.pacer?.resource,
          when: r.pacer?.when,
          ...(r.pacer?.when === "keyed" ? { keyHeader: r.key?.header } : {}),
        },
      ]),
    );
    expect(EGRESS_PACED_HOSTS).toEqual(fromPolicy);
  });
});

describe("pipelineContainerEnv", () => {
  it("holds placeholders only, never a secret value", () => {
    const r = pipelineContainerEnv({ ...FULL_ENV, EGRESS_PACER_ENABLED: "1" }, SPEC);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.env).toEqual({
      PAPERPILOT_PACER_URL: PACER_ORIGIN,
      PAPERPILOT_PACER_TOKEN: EGRESS_KEY_PLACEHOLDER,
      PAPERPILOT_PACER_LANE: "background",
      PAPERPILOT_PACER_RUN_ID: "cf-shadow-1",
      PAPERPILOT_EGRESS_PACER_HEADER: "1",
      PAPERPILOT_S2_API_KEY: EGRESS_KEY_PLACEHOLDER,
      PAPERPILOT_OPENALEX_API_KEY: EGRESS_KEY_PLACEHOLDER,
      PAPERPILOT_GROQ_API_KEY: EGRESS_KEY_PLACEHOLDER,
      PAPERPILOT_GITHUB_TOKEN: EGRESS_KEY_PLACEHOLDER,
    });
    const text = JSON.stringify(r.env);
    for (const v of Object.values(SECRETS)) expect(text).not.toContain(v);
  });

  it("sets a key placeholder only when its Worker secret exists, and the header only with EGRESS_PACER_ENABLED", () => {
    const r = pipelineContainerEnv(
      { PACER_TOKEN: SECRETS.PACER_TOKEN, EGRESS_PACER_ORIGIN: PACER_ORIGIN },
      { ...SPEC, lane: "quick" },
    );
    expect(r.ok && Object.keys(r.env).sort()).toEqual([
      "PAPERPILOT_PACER_LANE",
      "PAPERPILOT_PACER_RUN_ID",
      "PAPERPILOT_PACER_TOKEN",
      "PAPERPILOT_PACER_URL",
    ]);
    expect(r.ok && r.env.PAPERPILOT_PACER_LANE).toBe("quick");
  });

  it("fails closed without the global Pacer (origin or token)", () => {
    expect(pipelineContainerEnv({ ...FULL_ENV, EGRESS_PACER_ORIGIN: undefined }, SPEC)).toEqual({
      ok: false,
      error: "pacer_origin_missing",
    });
    expect(
      pipelineContainerEnv({ ...FULL_ENV, EGRESS_PACER_ORIGIN: "http://x.example" }, SPEC),
    ).toEqual({ ok: false, error: "pacer_origin_missing" });
    expect(pipelineContainerEnv({ ...FULL_ENV, PACER_TOKEN: undefined }, SPEC)).toEqual({
      ok: false,
      error: "pacer_token_missing",
    });
  });
});

describe("parseRunSpec", () => {
  it("accepts a valid spec and defaults the lane to background", () => {
    expect(parseRunSpec({ runId: "a_1-B", args: ["--theme", "日本語 OK"] })).toEqual({
      ok: true,
      spec: { runId: "a_1-B", lane: "background", args: ["--theme", "日本語 OK"] },
    });
  });

  it.each([
    [null, "invalid_body"],
    [{ runId: "", args: [] }, "invalid_run_id"],
    [{ runId: "a b", args: [] }, "invalid_run_id"],
    [{ runId: "x".repeat(49), args: [] }, "invalid_run_id"],
    [{ runId: "a", lane: "fast", args: [] }, "invalid_lane"],
    [{ runId: "a", args: "x" }, "invalid_args"],
    [{ runId: "a", args: [1] }, "invalid_args"],
    [{ runId: "a", args: ["a\nb"] }, "invalid_args"],
    [{ runId: "a", args: ["x".repeat(513)] }, "invalid_args"],
    [{ runId: "a", args: Array(65).fill("x") }, "invalid_args"],
  ])("refuses %j", (body, error) => {
    expect(parseRunSpec(body)).toEqual({ ok: false, error });
  });
});

type Call = [string, ...unknown[]];

function fakeContainer(
  images: Record<string, string> = { base: "registry.cloudflare.com/x@sha256:1" },
) {
  const calls: Call[] = [];
  let running = false;
  let exit: (() => void) | null = null;
  let crash: ((e: unknown) => void) | null = null;
  const c: ContainerControl & {
    calls: Call[];
    exit: () => void;
    onStart?: () => void;
  } = {
    calls,
    get running() {
      return running;
    },
    images,
    start(options) {
      calls.push(["start", options]);
      c.onStart?.();
      running = true;
    },
    monitor: () =>
      new Promise<void>((r, reject) => {
        exit = () => {
          running = false;
          r();
        };
        crash = reject;
      }),
    // Like the runtime: destroy() makes monitor() reject, and the
    // destroy promise settles only later.
    destroy: async (error?: unknown) => {
      calls.push(["destroy"]);
      running = false;
      crash?.(error);
      await new Promise((r) => setTimeout(r, 0));
    },
    setInactivityTimeout: async (ms) => {
      calls.push(["inactivity", ms]);
    },
    interceptOutboundHttp: async (addr, b) => {
      calls.push(["http", addr, b]);
    },
    interceptOutboundHttps: async (addr, b) => {
      calls.push(["https", addr, b]);
    },
    interceptAllOutboundHttp: async (b) => {
      calls.push(["all-http", b]);
    },
    exit: () => exit?.(),
  };
  return c;
}

function memoryStore() {
  let record: PipelineRunRecord | null = null;
  const alarms: Array<number | null> = [];
  const store: RunStore & { alarms: typeof alarms; peek: () => PipelineRunRecord | null } = {
    get: async () => record,
    put: async (r) => {
      record = { ...r };
    },
    clear: async () => {
      record = null;
    },
    setAlarm: async (at) => {
      alarms.push(at);
    },
    deleteAlarm: async () => {
      alarms.push(null);
    },
    alarms,
    peek: () => record,
  };
  return store;
}

const entrypoints = {
  egressFor: (host: string) => ({ registeredHost: host }) as unknown as Fetcher,
  deny: { deny: true } as unknown as Fetcher,
};

describe("registerEgressIntercepts", () => {
  it("registers every allow-listed host (https + http, own registeredHost) before the catch-all deny", async () => {
    const c = fakeContainer();
    const hosts = egressInterceptHosts(buildEgressPolicy(PACER_ORIGIN));
    await registerEgressIntercepts(c, entrypoints, hosts);
    const specific = c.calls.slice(0, hosts.length * 2);
    expect(specific.map((x) => x.slice(0, 2))).toEqual(
      hosts.flatMap((h) => [
        ["https", h],
        ["http", h],
      ]),
    );
    for (const [, host, binding] of specific) expect(binding).toEqual({ registeredHost: host });
    expect(c.calls.slice(hosts.length * 2)).toEqual([
      ["https", "*", entrypoints.deny],
      ["all-http", entrypoints.deny],
    ]);
    expect(hosts).toContain("paperpilot-themes.example.workers.dev");
    expect(hosts).not.toContain("*");
  });
});

describe("startPipelineRun / stopPipelineRun", () => {
  const now = () => 1_000;

  it("registers intercepts, then starts without Internet through the CA entrypoint, with a hard ceiling", async () => {
    const c = fakeContainer();
    const store = memoryStore();
    const r = await startPipelineRun(
      { container: c, gate: { starting: false }, entrypoints, store, env: FULL_ENV, now },
      SPEC,
    );
    expect(r).toEqual({ status: 202, body: { ok: true, runId: "shadow-1", startedAt: 1_000 } });
    const startAt = c.calls.findIndex((x) => x[0] === "start");
    const lastIntercept = c.calls.map((x) => x[0]).lastIndexOf("all-http");
    expect(lastIntercept).toBeLessThan(startAt); // HTTPS intercepts before start (CA file)
    const options = c.calls[startAt]?.[1] as Record<string, unknown>;
    expect(options.enableInternet).toBe(false);
    expect(options.image).toBe("registry.cloudflare.com/x@sha256:1");
    expect(options.instance).toBe("standard-1");
    expect((options.entrypoint as string[])[0]).toBe(PIPELINE_IMAGE_ENTRYPOINT);
    expect(JSON.stringify(options)).not.toMatch(/secret-/);
    expect(c.calls.slice(startAt + 1)).toEqual([["inactivity", PIPELINE_MAX_RUN_MS]]);
    expect(store.alarms).toEqual([1_000 + PIPELINE_MAX_RUN_MS]);
    expect(store.peek()).toEqual({ runId: "shadow-1", lane: "background", startedAt: 1_000 });
    c.exit();
    await new Promise((r2) => setTimeout(r2, 0));
    expect(store.peek()?.outcome).toBe("exited");
    expect(store.alarms.at(-1)).toBeNull();
  });

  it("refuses a second start, a missing image, and a missing Pacer — starting nothing", async () => {
    const running = fakeContainer();
    running.start({} as never);
    const s = memoryStore();
    expect(
      (
        await startPipelineRun(
          {
            container: running,
            gate: { starting: false },
            entrypoints,
            store: s,
            env: FULL_ENV,
            now,
          },
          SPEC,
        )
      ).status,
    ).toBe(409);
    const noImage = fakeContainer({});
    const r = await startPipelineRun(
      { container: noImage, gate: { starting: false }, entrypoints, store: s, env: FULL_ENV, now },
      SPEC,
    );
    expect(r).toEqual({ status: 503, body: { ok: false, error: "image_missing" } });
    const noPacer = fakeContainer();
    const r2 = await startPipelineRun(
      {
        container: noPacer,
        gate: { starting: false },
        entrypoints,
        store: s,
        env: { ...SECRETS },
        now,
      },
      SPEC,
    );
    expect(r2).toEqual({ status: 503, body: { ok: false, error: "pacer_origin_missing" } });
    expect(noImage.calls).toEqual([]);
    expect(noPacer.calls).toEqual([]);
  });

  it("the ceiling alarm destroys a running Container (timed_out); stop marks stopped", async () => {
    const c = fakeContainer();
    const store = memoryStore();
    await startPipelineRun(
      { container: c, gate: { starting: false }, entrypoints, store, env: FULL_ENV, now },
      SPEC,
    );
    expect(
      await stopPipelineRun(
        { container: c, gate: { starting: false }, store, now: () => 5_000 },
        "timed_out",
      ),
    ).toEqual({
      ok: true,
      wasRunning: true,
    });
    expect(c.calls.at(-1)).toEqual(["destroy"]);
    expect(store.peek()).toMatchObject({ endedAt: 5_000, outcome: "timed_out" });
    // already ended → an alarm is not a timeout
    const c2 = fakeContainer();
    const s2 = memoryStore();
    await s2.put({ runId: "r", lane: "quick", startedAt: 1 });
    await stopPipelineRun(
      { container: c2, gate: { starting: false }, store: s2, now: () => 9 },
      "timed_out",
    );
    expect(s2.peek()).toMatchObject({ outcome: "exited" });
    expect(c2.calls).toEqual([]);
  });

  it("#817 L2: the record and the ceiling alarm exist before start(); a failing start() rolls both back", async () => {
    const c = fakeContainer();
    const store = memoryStore();
    let seenAtStart: { record: PipelineRunRecord | null; alarms: Array<number | null> } | null =
      null;
    c.onStart = () => {
      seenAtStart = { record: store.peek(), alarms: [...store.alarms] };
    };
    await startPipelineRun(
      { container: c, entrypoints, store, env: FULL_ENV, gate: { starting: false }, now },
      SPEC,
    );
    expect(seenAtStart).toEqual({
      record: { runId: "shadow-1", lane: "background", startedAt: 1_000 },
      alarms: [1_000 + PIPELINE_MAX_RUN_MS],
    });

    // start() throws: no alarm left, the previous record restored.
    const previous: PipelineRunRecord = {
      runId: "old",
      lane: "quick",
      startedAt: 1,
      endedAt: 2,
      outcome: "exited",
    };
    const bad = fakeContainer();
    bad.onStart = () => {
      throw new Error("no capacity");
    };
    const s2 = memoryStore();
    await s2.put(previous);
    expect(
      await startPipelineRun(
        { container: bad, entrypoints, store: s2, env: FULL_ENV, gate: { starting: false }, now },
        SPEC,
      ),
    ).toEqual({ status: 503, body: { ok: false, error: "start_failed" } });
    expect(s2.peek()).toEqual(previous);
    expect(s2.alarms).toEqual([1_000 + PIPELINE_MAX_RUN_MS, null]);
    expect(bad.calls.some((x) => x[0] === "inactivity")).toBe(false);

    // ...and with no previous record, none is left behind.
    const bad2 = fakeContainer();
    bad2.onStart = () => {
      throw new Error("no capacity");
    };
    const s3 = memoryStore();
    await startPipelineRun(
      { container: bad2, entrypoints, store: s3, env: FULL_ENV, gate: { starting: false }, now },
      SPEC,
    );
    expect(s3.peek()).toBeNull();
    expect(s3.alarms.at(-1)).toBeNull();
  });

  it("#817 L3: concurrent starts on one object start ONE Container; stop during a start is refused", async () => {
    const c = fakeContainer();
    const store = memoryStore();
    const gate = { starting: false };
    const deps = { container: c, entrypoints, store, env: FULL_ENV, gate, now };
    const first = startPipelineRun(deps, SPEC);
    const second = startPipelineRun(deps, { ...SPEC, runId: "shadow-2" });
    const stopDuring = stopPipelineRun({ container: c, store, gate, now }, "stopped");
    const [a, b, st] = await Promise.all([first, second, stopDuring]);
    expect(a.status).toBe(202);
    expect(b).toEqual({ status: 409, body: { ok: false, error: "starting" } });
    expect(st).toEqual({ ok: false, error: "starting" });
    expect(c.calls.filter((x) => x[0] === "start")).toHaveLength(1);
    expect(store.peek()).toEqual({ runId: "shadow-1", lane: "background", startedAt: 1_000 });
    expect(gate.starting).toBe(false);
    // after the start: a new start is 409 already_running, stop works
    expect((await startPipelineRun(deps, SPEC)).body).toEqual({
      ok: false,
      error: "already_running",
    });
    expect(await stopPipelineRun({ container: c, store, gate, now }, "stopped")).toEqual({
      ok: true,
      wasRunning: true,
    });
    // a start that fails releases the gate
    const g2 = { starting: false };
    await startPipelineRun({ ...deps, container: fakeContainer({}), gate: g2 }, SPEC);
    expect(g2.starting).toBe(false);
  });

  it("#817 L4: the ceiling alarm's timed_out wins over monitor()'s rejection caused by destroy()", async () => {
    const c = fakeContainer();
    const store = memoryStore();
    const gate = { starting: false };
    await startPipelineRun({ container: c, entrypoints, store, env: FULL_ENV, gate, now }, SPEC);
    await stopPipelineRun({ container: c, store, gate, now: () => 5_000 }, "timed_out");
    await new Promise((r) => setTimeout(r, 5));
    expect(store.peek()).toMatchObject({ endedAt: 5_000, outcome: "timed_out" });
    expect(store.alarms.at(-1)).toBeNull();

    const c2 = fakeContainer();
    const s2 = memoryStore();
    await startPipelineRun(
      { container: c2, entrypoints, store: s2, env: FULL_ENV, gate, now },
      SPEC,
    );
    await stopPipelineRun({ container: c2, store: s2, gate, now: () => 6_000 }, "stopped");
    await new Promise((r) => setTimeout(r, 5));
    expect(s2.peek()).toMatchObject({ endedAt: 6_000, outcome: "stopped" });
  });
});

describe("#819: #817 re-review follow-ups", () => {
  const now = () => 1_000;

  it("stop/alarm race: a start that lands while destroy() awaits keeps its ceiling alarm", async () => {
    const c = fakeContainer();
    const store = memoryStore();
    const gate = { starting: false };
    await startPipelineRun({ container: c, entrypoints, store, env: FULL_ENV, gate, now }, SPEC);
    const destroy = c.destroy;
    let second: StartResult | null = null;
    c.destroy = async (error?: unknown) => {
      await destroy(error);
      // The Durable Object's input gate is open while destroy() awaits:
      // a new start runs to completion here.
      second = await startPipelineRun(
        { container: c, entrypoints, store, env: FULL_ENV, gate, now: () => 2_000 },
        { ...SPEC, runId: "shadow-2" },
      );
    };
    const stopped = await stopPipelineRun(
      { container: c, store, gate, now: () => 1_500 },
      "stopped",
    );
    expect(stopped).toEqual({ ok: true, wasRunning: true });
    expect(second).toMatchObject({ status: 202 });
    await new Promise((r) => setTimeout(r, 5));
    expect(store.peek()).toEqual({ runId: "shadow-2", lane: "background", startedAt: 2_000 });
    // The new run's ceiling is the last alarm operation (not deleted).
    expect(store.alarms.at(-1)).toBe(2_000 + PIPELINE_MAX_RUN_MS);
  });

  it("the monitor() callback of an old run never deletes a newer run's alarm", async () => {
    const store = memoryStore();
    await store.put({ runId: "new", lane: "quick", startedAt: 5 });
    await store.setAlarm(99);
    await deleteAlarmIfRun(store, "old");
    expect(store.alarms).toEqual([99]);
    await deleteAlarmIfRun(store, "new");
    expect(store.alarms).toEqual([99, null]);
  });

  it("L2 rollback: a previous record without endedAt is closed as exited, not restored as running", async () => {
    const bad = fakeContainer();
    bad.onStart = () => {
      throw new Error("no capacity");
    };
    const s = memoryStore();
    await s.put({ runId: "old", lane: "quick", startedAt: 1 });
    const r = await startPipelineRun(
      { container: bad, entrypoints, store: s, env: FULL_ENV, gate: { starting: false }, now },
      SPEC,
    );
    expect(r).toEqual({ status: 503, body: { ok: false, error: "start_failed" } });
    expect(s.peek()).toEqual({
      runId: "old",
      lane: "quick",
      startedAt: 1,
      endedAt: 1_000,
      outcome: "exited",
    });
    expect(s.alarms.at(-1)).toBeNull();
  });

  it("a throw after container.start() is logged, not propagated (the run keeps its record and ceiling)", async () => {
    for (const breakIt of ["inactivity", "monitor"] as const) {
      const c = fakeContainer();
      if (breakIt === "inactivity")
        c.setInactivityTimeout = async () => {
          throw new Error("rpc reset");
        };
      else
        c.monitor = () => {
          throw new Error("monitor unavailable");
        };
      const store = memoryStore();
      const lines: string[] = [];
      const r = await startPipelineRun(
        {
          container: c,
          entrypoints,
          store,
          env: FULL_ENV,
          gate: { starting: false },
          now,
          log: (l) => lines.push(l),
        },
        SPEC,
      );
      expect(r).toEqual({ status: 202, body: { ok: true, runId: "shadow-1", startedAt: 1_000 } });
      expect(c.running).toBe(true);
      expect(store.peek()).toEqual({ runId: "shadow-1", lane: "background", startedAt: 1_000 });
      expect(store.alarms).toEqual([1_000 + PIPELINE_MAX_RUN_MS]);
      expect(lines.some((l) => l.includes("after start") && l.includes("shadow-1"))).toBe(true);
    }
  });
});

describe("/api/pipeline routes", () => {
  const TOKEN = "pipeline-token-QQQQ7777";
  function backend() {
    const seen: string[] = [];
    const specs: PipelineRunSpec[] = [];
    const make = (slot: string): PipelineSlotBackend => ({
      start: async (spec) => {
        seen.push(`start:${slot}`);
        specs.push(spec);
        return { status: 202, body: { ok: true } };
      },
      status: async () => {
        seen.push(`status:${slot}`);
        return { ok: true, running: false };
      },
      stop: async () => {
        seen.push(`stop:${slot}`);
        return { ok: true };
      },
    });
    return { seen, specs, make };
  }
  const req = (path: string, body: unknown, token: string | null = TOKEN, method = "POST") =>
    new Request(`https://paperpilot-pipeline.example.workers.dev${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    });
  const ENV: PipelineEnv = { PIPELINE_ENABLED: "1", PIPELINE_TOKEN: TOKEN };

  it("is a plain 404 everywhere unless PIPELINE_ENABLED is exactly 1", async () => {
    for (const flag of [undefined, "", "0", "true", " 1"]) {
      const b = backend();
      const res = await handlePipelineRequest(
        req("/api/pipeline/start", { slot: "shadow-0", ...SPEC }),
        { ...ENV, PIPELINE_ENABLED: flag },
        b.make,
      );
      expect(res.status).toBe(404);
      expect(b.seen).toEqual([]);
    }
  });

  it("needs a configured token (503) and the right bearer (401)", async () => {
    const b = backend();
    const body = { slot: "shadow-0" };
    expect(
      (
        await handlePipelineRequest(
          req("/api/pipeline/status", body),
          { PIPELINE_ENABLED: "1" },
          b.make,
        )
      ).status,
    ).toBe(503);
    expect(
      (await handlePipelineRequest(req("/api/pipeline/status", body, null), ENV, b.make)).status,
    ).toBe(401);
    const wrong = await handlePipelineRequest(
      req("/api/pipeline/status", body, "nope"),
      ENV,
      b.make,
    );
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).not.toContain(TOKEN);
    expect(b.seen).toEqual([]);
  });

  it("accepts only the fixed slots (the instance ceiling) and valid specs", async () => {
    const b = backend();
    for (const slot of ["shadow-2", "x", 0, null]) {
      const res = await handlePipelineRequest(
        req("/api/pipeline/start", { ...SPEC, slot }),
        ENV,
        b.make,
      );
      expect(res.status).toBe(400);
    }
    const bad = await handlePipelineRequest(
      req("/api/pipeline/start", { slot: "shadow-0", runId: "a b", args: [] }),
      ENV,
      b.make,
    );
    expect(await bad.json()).toEqual({ ok: false, error: "invalid_run_id" });
    expect(b.seen).toEqual([]);
    expect(PIPELINE_SLOTS).toEqual(["shadow-0", "shadow-1"]);
  });

  it("routes start / status / stop to the slot's Durable Object", async () => {
    const b = backend();
    const start = await handlePipelineRequest(
      req("/api/pipeline/start", { slot: "shadow-1", ...SPEC }),
      ENV,
      b.make,
    );
    expect(start.status).toBe(202);
    await handlePipelineRequest(req("/api/pipeline/status", { slot: "shadow-1" }), ENV, b.make);
    await handlePipelineRequest(req("/api/pipeline/stop", { slot: "shadow-0" }), ENV, b.make);
    expect(b.seen).toEqual(["start:shadow-1", "status:shadow-1", "stop:shadow-0"]);
    expect(b.specs).toEqual([SPEC]);
    const get = await handlePipelineRequest(
      req("/api/pipeline/status", null, TOKEN, "GET"),
      ENV,
      b.make,
    );
    expect(get.status).toBe(405);
    const unknown = await handlePipelineRequest(req("/api/pipeline/exec", {}), ENV, b.make);
    expect(unknown.status).toBe(404);
  });

  it("#819: stop during a start answers 409 starting (retry), not 200", async () => {
    const b = backend();
    const make = (slot: string): PipelineSlotBackend => ({
      ...b.make(slot),
      stop: async () => ({ ok: false, error: "starting" }),
    });
    const res = await handlePipelineRequest(
      req("/api/pipeline/stop", { slot: "shadow-0" }),
      ENV,
      make,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: "starting" });
  });
});

describe("egress entrypoint", () => {
  const T0 = 1_800_000_000_000;
  function realPacer(clock: { now: number }) {
    const data = new Map<string, unknown>();
    const state = {
      storage: {
        get: async (key: string) => structuredClone(data.get(key)),
        put: async (key: string, value: unknown) => {
          data.set(key, structuredClone(value));
        },
      },
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
    } as unknown as DurableObjectState;
    const pacer = new Pacer(state, {}, () => clock.now);
    const backend: PacerBackend = (op, body) =>
      pacer.fetch(
        new Request(`https://pacer.internal/${op}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    return backend;
  }
  const upstream = async (r: Request) => {
    sent.push(r);
    return new Response("{}", { status: 200 });
  };
  let sent: Request[] = [];

  it("refuses a request without a registered host (no props)", async () => {
    sent = [];
    for (const props of [undefined, null, {}, { registeredHost: "" }, { registeredHost: 3 }]) {
      const res = await handleEgressRequest(
        new Request("https://api.crossref.org/works"),
        FULL_ENV,
        props,
        upstream,
      );
      expect(res.status).toBe(403);
    }
    expect(sent).toEqual([]);
  });

  it("forwards an allow-listed request with the Worker's key (pacer hook off by default)", async () => {
    sent = [];
    const logs: unknown[] = [];
    const res = await handleEgressRequest(
      new Request("https://api.openalex.org/works?filter=x", {
        headers: { authorization: `Bearer ${EGRESS_KEY_PLACEHOLDER}` },
      }),
      FULL_ENV,
      { registeredHost: "api.openalex.org" },
      upstream,
      (e) => logs.push(e),
    );
    expect(res.status).toBe(200);
    expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${SECRETS.EGRESS_OPENALEX_API_KEY}`);
    expect(egressPacerBackend(FULL_ENV)).toBeNull();
    const s2 = await handleEgressRequest(
      new Request("https://api.semanticscholar.org/graph/v1/paper/x", {
        headers: { "x-api-key": EGRESS_KEY_PLACEHOLDER },
      }),
      FULL_ENV,
      { registeredHost: "api.semanticscholar.org" },
      upstream,
      (e) => logs.push(e),
    );
    expect(s2.status).toBe(200);
    expect(logs.at(-1)).toMatchObject({ pacer: "off" });
  });

  it("EGRESS_PACER_ENABLED without the PACER binding fails closed (503, nothing sent)", async () => {
    sent = [];
    const res = await handleEgressRequest(
      new Request("https://arxiv.org/html/2401.00001", {
        headers: {
          [EGRESS_PACER_RESERVATION_HEADER]: "arxiv_00000000-0000-4000-8000-000000000000",
        },
      }),
      { ...FULL_ENV, EGRESS_PACER_ENABLED: "1" },
      { registeredHost: "arxiv.org" },
      upstream,
    );
    expect(res.status).toBe(503);
    expect(sent).toEqual([]);
  });

  it("a Pacer origin that collides with an allow-listed host is a 503, not a silent rule change", async () => {
    const res = await handleEgressRequest(
      new Request("https://api.crossref.org/works"),
      { ...FULL_ENV, EGRESS_PACER_ORIGIN: "https://api.crossref.org" },
      { registeredHost: "api.crossref.org" },
      upstream,
    );
    expect(res.status).toBe(503);
  });

  it("#816: a consume past its send window is refused (late → 429 retry)", async () => {
    // fail-before: before #816 the hook admitted any firstClaim:true.
    const late: PacerBackend = async () =>
      Response.json({ ok: true, firstClaim: true, sendWithinMs: -1 }, { status: 200 });
    expect(await pacerHookFromBackend(late).admit("s2", "s2_x")).toBe("late");
    const onTime: PacerBackend = async () =>
      Response.json({ ok: true, firstClaim: true, sendWithinMs: 0 }, { status: 200 });
    expect(await pacerHookFromBackend(onTime).admit("s2", "s2_x")).toBe("admitted");
    // a real DO: a quick slot due now is admitted once
    const clock = { now: T0 };
    const backend = realPacer(clock);
    const reserved = (await (
      await backend("reserve", { resource: "s2", lane: "quick", runId: "cf-x", v: 2 })
    ).json()) as { reservationId: string };
    const hook = pacerHookFromBackend(backend);
    expect(await hook.admit("s2", reserved.reservationId)).toBe("admitted");
    expect(await hook.admit("s2", reserved.reservationId)).toBe("already_used");
  });
});
