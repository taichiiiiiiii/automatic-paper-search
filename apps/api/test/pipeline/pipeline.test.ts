// #816 (stage 2 PR4, design 56 §1.3/§1.4/§4.1): the pipeline Worker's
// wiring — Container env, intercept registration, start/stop, routes, the
// egress entrypoint — and that the production Worker is untouched.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  namesReservedArg,
  PIPELINE_FEATURES,
  PIPELINE_IMAGE_ENTRYPOINT,
  PIPELINE_INSTANCE,
  PIPELINE_INSTANCES,
  PIPELINE_MAX_RUN_MS,
  PIPELINE_RESULT_HOST,
  PIPELINE_RESULT_PATH,
  PIPELINE_RESULT_URL_ENV,
  PIPELINE_RUN_WRAPPER,
  PIPELINE_SHADOW_ONLY_FEATURES,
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
  MONITOR_NOTE_MAX,
  monitorExitCode,
  monitorRejectionNote,
  type PipelineRunRecord,
  pipelineStatus,
  type RunStore,
  recordRunSummary,
  registerEgressIntercepts,
  type StartResult,
  startPipelineRun,
  stopPipelineRun,
} from "../../src/pipeline/container-run.js";
import { egressPacerBackend, handleEgressRequest } from "../../src/pipeline/egress-entry.js";
import { handlePipelineRequest, type PipelineSlotBackend } from "../../src/pipeline/routes.js";
import {
  handleRunResult,
  parseRunSummary,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";
import { parseJsonc } from "../helpers/jsonc.js";

const here = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(here, "../..");
const repoRoot = resolve(apiRoot, "../..");
const readJsonc = (p: string) =>
  parseJsonc(readFileSync(join(apiRoot, p), "utf8")) as Record<string, unknown>;

/** #841: the Container's run wrapper (apps/pipeline), loaded at run time so
 * this package's typecheck does not follow it into the pipeline sources. */
interface WrapperModule {
  THEME_CLI_PATH: string;
  RUN_RESULT_URL_ENV: string;
  RUN_SUMMARY_SCHEMA: string;
  buildRunSummary(inputs: {
    exitCode: number;
    durationMs: number;
    result: { theme?: unknown; status?: unknown; message?: unknown } | null;
  }): unknown;
}
const loadWrapper = async (): Promise<WrapperModule> =>
  (await import(
    /* @vite-ignore */ pathToFileURL(
      join(repoRoot, "apps/pipeline/src/lineage/theme/containerRunCli.ts"),
    ).href
  )) as WrapperModule;

const PACER_ORIGIN = "https://paperpilot-themes.example.workers.dev";
const SECRETS = {
  EGRESS_S2_API_KEY: "s2-secret-AAAA1111",
  EGRESS_OPENALEX_API_KEY: "oa-secret-BBBB2222",
  EGRESS_GROQ_API_KEY: "groq-secret-CCCC3333",
  EGRESS_GITHUB_TOKEN: "gh-secret-DDDD4444",
  PACER_TOKEN: "pacer-secret-EEEE5555",
};
const FULL_ENV: PipelineEnv = { ...SECRETS, EGRESS_PACER_ORIGIN: PACER_ORIGIN };
/** #895: an Egress intercept's run binding, and a run outside its gate phase. */
const EGRESS_RUN = { doId: "do-1", runId: "r1" };
const openPhase = async () => "open" as const;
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
    // v1 is applied to the deployed Worker and never changes. v2 (#1203) has no binding.
    expect(cfg.migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["PipelineContainer"] },
      { tag: "v2", new_sqlite_classes: ["PrivateLedger"] },
    ]);
  });

  it("the worker module exports exactly the classes the config and intercepts name", () => {
    const src = readFileSync(join(apiRoot, "src/pipeline/worker.ts"), "utf8");
    for (const cls of ["Egress", "EgressDeny", "PipelineContainer", "RunResult", "RoutedRuns"])
      expect(src).toMatch(new RegExp(`export class ${cls} extends`));
    expect(src.match(/^export class /gm)).toHaveLength(5);
    expect(src.match(/^export \{.*$/gm)).toEqual([
      'export { PrivateLedger } from "./private-object.js";',
    ]);
  });
});

describe("image contract", () => {
  it("the Container command starts with the image's CA entrypoint", async () => {
    const dockerfile = readFileSync(join(repoRoot, "docker/pipeline/Dockerfile"), "utf8");
    expect(dockerfile).toContain(`ENTRYPOINT ["${PIPELINE_IMAGE_ENTRYPOINT}"]`);
    const cmd = pipelineEntrypoint(SPEC);
    expect(cmd.slice(0, 5)).toEqual([
      PIPELINE_IMAGE_ENTRYPOINT,
      "node",
      "--import",
      "tsx",
      PIPELINE_RUN_WRAPPER,
    ]);
    expect(cmd.slice(5)).toEqual(SPEC.args);
    expect(existsSync(join(repoRoot, PIPELINE_THEME_CLI))).toBe(true);
    // #841: the wrapper runs exactly the theme CLI.
    expect(existsSync(join(repoRoot, PIPELINE_RUN_WRAPPER))).toBe(true);
    expect((await loadWrapper()).THEME_CLI_PATH).toBe(join(repoRoot, PIPELINE_THEME_CLI));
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
      PAPERPILOT_RUN_RESULT_URL: "http://run-result.paperpilot.internal/v1/summary",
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
      "PAPERPILOT_RUN_RESULT_URL",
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
    fail: (e: unknown) => void;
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
    fail: (e: unknown) => {
      running = false;
      crash?.(e);
    },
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
    expect(options.instance).toBe("standard-3");
    expect((options.entrypoint as string[])[0]).toBe(PIPELINE_IMAGE_ENTRYPOINT);
    expect(JSON.stringify(options)).not.toMatch(/secret-/);
    expect(c.calls.slice(startAt + 1)).toEqual([["inactivity", PIPELINE_MAX_RUN_MS]]);
    expect(store.alarms).toEqual([1_000 + PIPELINE_MAX_RUN_MS]);
    expect(store.peek()).toEqual({ runId: "shadow-1", lane: "background", startedAt: 1_000 });
    c.exit();
    await new Promise((r2) => setTimeout(r2, 0));
    expect(store.peek()).toMatchObject({ outcome: "exited", exitCode: 0 });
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
    // already ended → an alarm is not a timeout; #841: and not "exited"
    // either — nobody saw the exit code. (#906: it was seen running, so
    // `running: false` means it ended; without that evidence the stop
    // destroys anyway, bootGrace906.test.ts.)
    const c2 = fakeContainer();
    const s2 = memoryStore();
    await s2.put({ runId: "r", lane: "quick", startedAt: 1, runningSeenAt: 2 });
    await stopPipelineRun(
      { container: c2, gate: { starting: false }, store: s2, now: () => 9 },
      "timed_out",
    );
    expect(s2.peek()).toMatchObject({ outcome: "unknown", exitCode: null });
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

  it("L2 rollback (#904 review): a previous record without endedAt is restored open and keeps an alarm", async () => {
    const bad = fakeContainer();
    bad.onStart = () => {
      throw new Error("no capacity");
    };
    const s = memoryStore();
    // Seen running once (#851 evidence), so the boot grace does not refuse
    // the start: start() decides, and its throw proves nothing about "old".
    await s.put({ runId: "old", lane: "quick", startedAt: 1, runningSeenAt: 2 });
    const r = await startPipelineRun(
      { container: bad, entrypoints, store: s, env: FULL_ENV, gate: { starting: false }, now },
      SPEC,
    );
    expect(r).toEqual({ status: 503, body: { ok: false, error: "start_failed" } });
    expect(s.peek()).toEqual({ runId: "old", lane: "quick", startedAt: 1, runningSeenAt: 2 });
    // min(old ceiling, now + settle): the alarm then closes it on evidence.
    expect(s.alarms.at(-1)).toBe(Math.min(1 + PIPELINE_MAX_RUN_MS, 1_000 + 30_000));
  });

  it("#904 review: a previous open record still within the boot grace refuses the start (#906: 409 booting)", async () => {
    const c = fakeContainer();
    const s = memoryStore();
    await s.put({ runId: "old", lane: "quick", startedAt: 1 });
    const r = await startPipelineRun(
      { container: c, entrypoints, store: s, env: FULL_ENV, gate: { starting: false }, now },
      SPEC,
    );
    expect(r).toMatchObject({ status: 409, body: { ok: false, error: "booting" } });
    expect(s.peek()).toEqual({ runId: "old", lane: "quick", startedAt: 1 });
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
    // #845: the route adds the slot (it names the run's R2 prefix)
    expect(b.specs).toEqual([{ ...SPEC, slot: "shadow-1" }]);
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
        undefined,
        openPhase,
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
      { registeredHost: "api.openalex.org", ...EGRESS_RUN },
      upstream,
      (e) => logs.push(e),
      openPhase,
    );
    expect(res.status).toBe(200);
    expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${SECRETS.EGRESS_OPENALEX_API_KEY}`);
    expect(egressPacerBackend(FULL_ENV)).toBeNull();
    const s2 = await handleEgressRequest(
      new Request("https://api.semanticscholar.org/graph/v1/paper/x", {
        headers: { "x-api-key": EGRESS_KEY_PLACEHOLDER },
      }),
      FULL_ENV,
      { registeredHost: "api.semanticscholar.org", ...EGRESS_RUN },
      upstream,
      (e) => logs.push(e),
      openPhase,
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
      { registeredHost: "arxiv.org", ...EGRESS_RUN },
      upstream,
      undefined,
      openPhase,
    );
    expect(res.status).toBe(503);
    expect(sent).toEqual([]);
  });

  it("a Pacer origin that collides with an allow-listed host is a 503, not a silent rule change", async () => {
    const res = await handleEgressRequest(
      new Request("https://api.crossref.org/works"),
      { ...FULL_ENV, EGRESS_PACER_ORIGIN: "https://api.crossref.org" },
      { registeredHost: "api.crossref.org", ...EGRESS_RUN },
      upstream,
      undefined,
      openPhase,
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

describe("#841: features — the only env a start may set", () => {
  const cliSrc = readFileSync(join(repoRoot, PIPELINE_THEME_CLI), "utf8");
  const onDemand = readFileSync(join(repoRoot, ".github/workflows/theme-on-demand.yml"), "utf8");

  it("maps to exactly the five evidence switches the theme CLI reads and GitHub builds set", () => {
    // #1037: the shadow-only switches are pinned in readAheadEarly1037.test.ts.
    const envs = Object.entries(PIPELINE_FEATURES)
      .filter(([k]) => !(PIPELINE_SHADOW_ONLY_FEATURES as readonly string[]).includes(k))
      .map(([, f]) => f.env);
    expect(envs).toEqual([
      "PAPERPILOT_ARXIV_HTML",
      "PAPERPILOT_ARXIV_HTML_MAX_FETCHES",
      "PAPERPILOT_CROSSREF_REFERENCES",
      "PAPERPILOT_DBLP_VENUES",
      "PAPERPILOT_S2_DESCENDANT_SEARCH",
    ]);
    for (const env of envs) {
      // the CLI's own constant, and theme-on-demand's build step sets it
      expect(cliSrc).toMatch(new RegExp(`export const [A-Z0-9_]+_ENV = "${env}";`));
      expect(onDemand).toMatch(new RegExp(`^\\s+${env}: `, "m"));
    }
  });

  it("accepts on/off switches and a bounded integer, stored as strings", () => {
    const r = parseRunSpec({
      runId: "a",
      args: [],
      features: {
        arxiv_html: "on",
        arxiv_html_max_fetches: 40,
        crossref_references: "on",
        dblp_venues: "off",
        s2_descendant_search: "on",
      },
    });
    expect(r).toEqual({
      ok: true,
      spec: {
        runId: "a",
        lane: "background",
        args: [],
        features: {
          arxiv_html: "on",
          arxiv_html_max_fetches: "40",
          crossref_references: "on",
          dblp_venues: "off",
          s2_descendant_search: "on",
        },
      },
    });
    // absent or empty = no features key at all (CLI defaults: off)
    expect(parseRunSpec({ runId: "a", args: [] })).toEqual({
      ok: true,
      spec: { runId: "a", lane: "background", args: [] },
    });
    expect(parseRunSpec({ runId: "a", args: [], features: {} })).toEqual({
      ok: true,
      spec: { runId: "a", lane: "background", args: [] },
    });
    for (const n of [1, 120])
      expect(
        parseRunSpec({ runId: "a", args: [], features: { arxiv_html_max_fetches: n } }).ok,
      ).toBe(true);
  });

  it.each([
    ["not an object", "on"],
    ["array", ["arxiv_html"]],
    ["null", null],
    ["unknown key", { arxiv_html: "on", PAPERPILOT_GROQ_API_KEY: "x" }],
    ["raw env name", { PAPERPILOT_ARXIV_HTML: "on" }],
    ["inherited name", { toString: "on" }],
    ["__proto__ key", JSON.parse('{"__proto__": {"arxiv_html": "on"}}')],
    ["switch: ON", { arxiv_html: "ON" }],
    ["switch: true", { arxiv_html: true }],
    ["switch: 1", { crossref_references: 1 }],
    ["switch: padded", { dblp_venues: " on" }],
    ["int: 0", { arxiv_html_max_fetches: 0 }],
    ["int: 121", { arxiv_html_max_fetches: 121 }],
    ["int: 1.5", { arxiv_html_max_fetches: 1.5 }],
    ["int: string", { arxiv_html_max_fetches: "40" }],
    ["int: negative", { arxiv_html_max_fetches: -1 }],
  ])("refuses features: %s", (_name, features) => {
    expect(parseRunSpec({ runId: "a", args: [], features })).toEqual({
      ok: false,
      error: "invalid_features",
    });
  });

  it("args cannot name the wrapper's --result-json", () => {
    for (const a of ["--result-json", "--result-json=/tmp/x"])
      expect(parseRunSpec({ runId: "a", args: ["--theme", "X", a] })).toEqual({
        ok: false,
        error: "invalid_args",
      });
  });

  it("#842 L1: nor an abbreviation of it (3+ characters after --, before '=')", () => {
    for (const a of [
      "--result",
      "--result-js=",
      "--result-js=/tmp/x",
      "--resul",
      "--res",
      "--res=/tmp/x",
      "--result-json=",
    ])
      expect(parseRunSpec({ runId: "a", args: ["--theme", "X", a, "/tmp/x"] })).toEqual({
        ok: false,
        error: "invalid_args",
      });
    // not a prefix of a reserved name, too short, or not an option: allowed
    for (const a of ["--re", "--result-jsonx", "--results", "result-json", "-result"])
      expect(namesReservedArg(a)).toBe(false);
    for (const a of ["--result", "--result-js=", "--resul", "--result-json"])
      expect(namesReservedArg(a)).toBe(true);
    expect(parseRunSpec({ runId: "a", args: ["--theme", "results of X"] }).ok).toBe(true);
  });

  it("the Container env: the features' env names and nothing a feature could override", () => {
    const spec = { ...SPEC, features: { arxiv_html: "on", arxiv_html_max_fetches: "40" } };
    const r = pipelineContainerEnv(FULL_ENV, spec);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.env.PAPERPILOT_ARXIV_HTML).toBe("on");
    expect(r.env.PAPERPILOT_ARXIV_HTML_MAX_FETCHES).toBe("40");
    expect(r.env.PAPERPILOT_CROSSREF_REFERENCES).toBeUndefined();
    // no feature env name is one of the fixed names
    const fixed = pipelineContainerEnv(FULL_ENV, SPEC);
    expect(fixed.ok).toBe(true);
    if (!fixed.ok) return;
    for (const f of Object.values(PIPELINE_FEATURES)) expect(fixed.env[f.env]).toBeUndefined();
    expect(Object.keys(r.env).length).toBe(Object.keys(fixed.env).length + 2);
    // a forged spec (bypassing parseRunSpec) still cannot add other names
    const forged = pipelineContainerEnv(FULL_ENV, {
      ...SPEC,
      features: { PAPERPILOT_PACER_URL: "https://evil.example" } as never,
    });
    expect(forged.ok && forged.env.PAPERPILOT_PACER_URL).toBe(PACER_ORIGIN);
    expect(forged.ok && Object.keys(forged.env).length).toBe(Object.keys(fixed.env).length);
  });

  it("the start route passes validated features to the Durable Object; bad ones never reach it", async () => {
    const specs: PipelineRunSpec[] = [];
    const make = (): PipelineSlotBackend => ({
      start: async (spec) => {
        specs.push(spec);
        return { status: 202, body: { ok: true } };
      },
      status: async () => ({ ok: true }),
      stop: async () => ({ ok: true }),
    });
    const env: PipelineEnv = { PIPELINE_ENABLED: "1", PIPELINE_TOKEN: "tok-841" };
    const post = (body: unknown) =>
      handlePipelineRequest(
        new Request("https://p.example.workers.dev/api/pipeline/start", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer tok-841" },
          body: JSON.stringify(body),
        }),
        env,
        make,
      );
    const ok = await post({ slot: "shadow-0", ...SPEC, features: { dblp_venues: "on" } });
    expect(ok.status).toBe(202);
    expect(specs).toEqual([{ ...SPEC, features: { dblp_venues: "on" }, slot: "shadow-0" }]);
    const bad = await post({ slot: "shadow-0", ...SPEC, features: { NODE_OPTIONS: "--x" } });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ ok: false, error: "invalid_features" });
    expect(specs).toHaveLength(1);
  });

  it("the hosts the features need are allow-listed, keyless, and read-only where the caller allows", () => {
    const policy = buildEgressPolicy(PACER_ORIGIN);
    const rule = (h: string) => policy.get(h);
    expect(rule("arxiv.org")?.methods).toEqual(["GET", "HEAD"]);
    expect(rule("export.arxiv.org")?.methods).toEqual(["GET"]);
    expect(rule("api.crossref.org")?.methods).toEqual(["GET"]);
    // DBLP: the SPARQL endpoint only; dblpVenues POSTs its query
    expect(rule("sparql.dblp.org")).toMatchObject({
      methods: ["GET", "POST"],
      exactPaths: ["/sparql"],
    });
    for (const h of ["arxiv.org", "export.arxiv.org", "api.crossref.org", "sparql.dblp.org"])
      expect(rule(h)?.key).toBeUndefined();
    // S2 descendant search = the existing S2 rule
    expect(rule("api.semanticscholar.org")).toBeDefined();
    const dblpSrc = readFileSync(
      join(repoRoot, "apps/pipeline/src/lineage/theme/dblpVenues.ts"),
      "utf8",
    );
    expect(dblpSrc).toContain('DBLP_SPARQL = "https://sparql.dblp.org/sparql"');
  });
});

describe("#841: exit code and the run summary", () => {
  const now = () => 1_000;
  const SUMMARY: RunSummary = {
    schema: RUN_SUMMARY_SCHEMA,
    exitCode: 0,
    status: "ok",
    nodes: 14,
    edges: 46,
    gate: "unaudited",
    duration: 127_000,
  };
  const withResult = {
    ...entrypoints,
    runResult: (runId: string) => ({ runResult: runId }) as unknown as Fetcher,
  };

  it("monitor(): resolve = exited 0; reject with exitCode = failed N; other reject = failed null", async () => {
    expect(monitorExitCode(Object.assign(new Error("x"), { exitCode: 6 }))).toBe(6);
    expect(monitorExitCode(new Error("x"))).toBeNull();
    expect(monitorExitCode("x")).toBeNull();
    for (const [end, want] of [
      [(c: ReturnType<typeof fakeContainer>) => c.exit(), { outcome: "exited", exitCode: 0 }],
      [
        (c: ReturnType<typeof fakeContainer>) =>
          c.fail(Object.assign(new Error("exit 5"), { exitCode: 5 })),
        { outcome: "failed", exitCode: 5 },
      ],
      [
        (c: ReturnType<typeof fakeContainer>) => c.fail(new Error("vm lost")),
        { outcome: "failed", exitCode: null },
      ],
    ] as const) {
      const c = fakeContainer();
      const store = memoryStore();
      await startPipelineRun(
        { container: c, entrypoints, store, env: FULL_ENV, gate: { starting: false }, now },
        SPEC,
      );
      end(c);
      await new Promise((r) => setTimeout(r, 0));
      expect(store.peek()).toMatchObject({ ...want, endedAt: 1_000 });
    }
  });

  it("registers the run-result host (HTTP only, bound to the run) before the catch-all deny", async () => {
    const c = fakeContainer();
    const store = memoryStore();
    await startPipelineRun(
      {
        container: c,
        entrypoints: withResult,
        store,
        env: FULL_ENV,
        gate: { starting: false },
        now,
      },
      { ...SPEC, features: { arxiv_html: "on" } },
    );
    const result = c.calls.filter((x) => x[1] === PIPELINE_RESULT_HOST);
    expect(result).toEqual([["http", PIPELINE_RESULT_HOST, { runResult: "shadow-1" }]]);
    const idx = c.calls.findIndex((x) => x[1] === PIPELINE_RESULT_HOST);
    expect(idx).toBeLessThan(c.calls.findIndex((x) => x[0] === "all-http"));
    expect(PIPELINE_RESULT_HOST.endsWith(".internal")).toBe(true);
    expect(buildEgressPolicy(PACER_ORIGIN).has(PIPELINE_RESULT_HOST)).toBe(false);
    // the record keeps the features it ran with
    expect(store.peek()).toEqual({
      runId: "shadow-1",
      lane: "background",
      startedAt: 1_000,
      features: { arxiv_html: "on" },
    });
  });

  it("the wrapper and the Worker agree on the env name, URL, schema and summary shape", async () => {
    const {
      RUN_RESULT_URL_ENV,
      RUN_SUMMARY_SCHEMA: WRAPPER_SUMMARY_SCHEMA,
      buildRunSummary,
    } = await loadWrapper();
    expect(RUN_RESULT_URL_ENV).toBe(PIPELINE_RESULT_URL_ENV);
    expect(WRAPPER_SUMMARY_SCHEMA).toBe(RUN_SUMMARY_SCHEMA);
    for (const s of [
      buildRunSummary({ exitCode: 2, durationMs: 437, result: null }),
      buildRunSummary({
        exitCode: 5,
        durationMs: 1,
        result: { theme: "x", status: "degraded_classification", message: "m" },
      }),
    ])
      expect(parseRunSummary(JSON.parse(JSON.stringify(s)))).toEqual(s);
    const r = pipelineContainerEnv(FULL_ENV, SPEC);
    expect(r.ok && r.env[PIPELINE_RESULT_URL_ENV]).toBe(
      `http://${PIPELINE_RESULT_HOST}${PIPELINE_RESULT_PATH}`,
    );
  });

  it.each([
    ["extra key", { ...SUMMARY, message: "sk-live-xyz" }],
    ["missing key", (({ gate: _g, ...rest }) => rest)(SUMMARY)],
    ["string count", { ...SUMMARY, nodes: "14" }],
    ["negative", { ...SUMMARY, edges: -1 }],
    ["exit 256", { ...SUMMARY, exitCode: 256 }],
    ["unknown gate", { ...SUMMARY, gate: "passed" }],
    ["unknown status", { ...SUMMARY, status: "fine" }],
    ["schema", { ...SUMMARY, schema: "v2" }],
    ["duration past 2x ceiling", { ...SUMMARY, duration: 2 * PIPELINE_MAX_RUN_MS + 1 }],
  ])("parseRunSummary refuses %s", (_n, v) => {
    expect(parseRunSummary(v)).toBeNull();
  });

  it("recordRunSummary: once, only for the stored run; an unknown end learns its exit code", async () => {
    const store = memoryStore();
    expect(await recordRunSummary(store, "r1", SUMMARY)).toEqual({ ok: false, error: "stale_run" });
    await store.put({ runId: "r1", lane: "quick", startedAt: 1 });
    expect(await recordRunSummary(store, "r0", SUMMARY)).toEqual({ ok: false, error: "stale_run" });
    expect(await recordRunSummary(store, "r1", SUMMARY)).toEqual({ ok: true });
    expect(await recordRunSummary(store, "r1", { ...SUMMARY, nodes: 1 })).toEqual({
      ok: false,
      error: "duplicate",
    });
    expect(store.peek()?.summary).toEqual(SUMMARY);
    const s2 = memoryStore();
    await s2.put({
      runId: "r",
      lane: "q",
      startedAt: 1,
      endedAt: 2,
      outcome: "unknown",
      exitCode: null,
    });
    await recordRunSummary(s2, "r", { ...SUMMARY, exitCode: 4 });
    expect(s2.peek()).toMatchObject({ outcome: "failed", exitCode: 4 });
  });

  it("#842 L2: a stopped / timed-out run shows no exit code, even with a late summary", async () => {
    for (const outcome of ["stopped", "timed_out"] as const) {
      const store = memoryStore();
      const c = fakeContainer();
      await store.put({ runId: "r", lane: "q", startedAt: 1 });
      await c.start({} as never);
      await stopPipelineRun(
        { container: c, gate: { starting: false }, store, now: () => 9 },
        outcome,
      );
      // the killed wrapper still posts its summary (SIGTERM → 143)
      expect(await recordRunSummary(store, "r", { ...SUMMARY, exitCode: 143 })).toEqual({
        ok: true,
      });
      const st = await pipelineStatus({ container: c, store });
      expect(st.exitCode).toBeNull();
      expect(st.run).toMatchObject({ outcome, endedAt: 9 });
      expect(st.summary).toMatchObject({ nodes: SUMMARY.nodes, edges: SUMMARY.edges });
      // the summary order does not matter: posted before the stop
      const s2 = memoryStore();
      await s2.put({ runId: "r", lane: "q", startedAt: 1, summary: { ...SUMMARY, exitCode: 143 } });
      const c2 = fakeContainer();
      await c2.start({} as never);
      await stopPipelineRun(
        { container: c2, gate: { starting: false }, store: s2, now: () => 9 },
        outcome,
      );
      expect((await pipelineStatus({ container: c2, store: s2 })).exitCode).toBeNull();
    }
  });

  it("stop / alarm after an unobserved end uses the summary's exit code", async () => {
    const store = memoryStore();
    await store.put({ runId: "r", lane: "q", startedAt: 1, summary: SUMMARY });
    await stopPipelineRun(
      { container: fakeContainer(), gate: { starting: false }, store, now: () => 9 },
      "timed_out",
    );
    expect(store.peek()).toMatchObject({ endedAt: 9, outcome: "exited", exitCode: 0 });
  });

  it("/status: {exitCode, summary:{nodes,edges,gate,duration}} and no secret", async () => {
    const store = memoryStore();
    const c = fakeContainer();
    await startPipelineRun(
      {
        container: c,
        entrypoints: withResult,
        store,
        env: { ...FULL_ENV, EGRESS_PACER_ENABLED: "1" },
        gate: { starting: false },
        now,
      },
      { ...SPEC, features: { crossref_references: "on" } },
    );
    expect(await pipelineStatus({ container: c, store })).toMatchObject({
      running: true,
      exitCode: null,
      summary: null,
    });
    await recordRunSummary(store, "shadow-1", {
      ...SUMMARY,
      exitCode: 6,
      status: "regression_refused",
    });
    // before monitor() reports, the summary's code is shown
    expect((await pipelineStatus({ container: c, store })).exitCode).toBe(6);
    c.fail(Object.assign(new Error("exit 6"), { exitCode: 6 }));
    await new Promise((r) => setTimeout(r, 0));
    const st = await pipelineStatus({ container: c, store });
    expect(st).toMatchObject({
      ok: true,
      running: false,
      exitCode: 6,
      summary: {
        nodes: 14,
        edges: 46,
        gate: "unaudited",
        duration: 127_000,
        status: "regression_refused",
      },
      run: { outcome: "failed", exitCode: 6, features: { crossref_references: "on" } },
    });
    const text = JSON.stringify(st);
    for (const v of Object.values(SECRETS)) expect(text).not.toContain(v);
    expect(text).not.toContain(EGRESS_KEY_PLACEHOLDER);
  });

  describe("RunResult entrypoint (handleRunResult)", () => {
    const URL_OK = `http://${PIPELINE_RESULT_HOST}${PIPELINE_RESULT_PATH}`;
    const props = { doId: "do-1", runId: "shadow-1" };
    const post = (url: string, body: unknown, init: RequestInit = {}) =>
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
        ...init,
      });
    function sink(
      result: { ok: true } | { ok: false; error: "stale_run" | "duplicate" } = { ok: true },
    ) {
      const got: Array<[unknown, RunSummary]> = [];
      return {
        got,
        deliver: async (p: unknown, s: RunSummary) => {
          got.push([p, s]);
          return result;
        },
      };
    }

    it("delivers a valid summary with the registered props (204)", async () => {
      const s = sink();
      const res = await handleRunResult(post(URL_OK, SUMMARY), props, s.deliver);
      expect(res.status).toBe(204);
      expect(s.got).toEqual([[props, SUMMARY]]);
    });

    it("refuses everything else and delivers nothing", async () => {
      const s = sink();
      const cases: Array<[Request, unknown, number]> = [
        [post(URL_OK, SUMMARY), undefined, 403],
        [post(URL_OK, SUMMARY), { doId: "x" }, 403],
        [post(`https://${PIPELINE_RESULT_HOST}${PIPELINE_RESULT_PATH}`, SUMMARY), props, 404],
        [post(`http://evil.example${PIPELINE_RESULT_PATH}`, SUMMARY), props, 404],
        [post(`${URL_OK}?x=1`, SUMMARY), props, 404],
        [post(`http://${PIPELINE_RESULT_HOST}/v1/other`, SUMMARY), props, 404],
        [new Request(URL_OK, { method: "GET" }), props, 405],
        [post(URL_OK, SUMMARY, { headers: { "content-type": "text/plain" } }), props, 415],
        [post(URL_OK, "{nope"), props, 400],
        [post(URL_OK, { ...SUMMARY, token: "x" }), props, 400],
        [post(URL_OK, "x".repeat(4096)), props, 413],
      ];
      for (const [req, p, status] of cases)
        expect((await handleRunResult(req, p, s.deliver)).status).toBe(status);
      expect(s.got).toEqual([]);
    });

    it("a stale or duplicate post is 409", async () => {
      const res = await handleRunResult(
        post(URL_OK, SUMMARY),
        props,
        sink({ ok: false, error: "stale_run" }).deliver,
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ ok: false, error: "stale_run" });
    });
  });

  it("worker.ts wires RunResult to the Durable Object by id, through the intercept only", () => {
    const src = readFileSync(join(apiRoot, "src/pipeline/worker.ts"), "utf8");
    expect(src).toContain("exports.RunResult({ props: { doId: this.ctx.id.toString(), runId } })");
    expect(src).toContain("ns.idFromString(props.doId)");
    // the default fetch handler (the only routed surface) never reaches it
    const routes = readFileSync(join(apiRoot, "src/pipeline/routes.ts"), "utf8");
    expect(routes).not.toMatch(/RunResult|recordSummary|run-result/);
  });
});

describe("#1033: the instance size of a run", () => {
  const start = async (spec: PipelineRunSpec) => {
    const c = fakeContainer();
    const store = memoryStore();
    const r = await startPipelineRun(
      {
        container: c,
        gate: { starting: false },
        entrypoints,
        store,
        env: FULL_ENV,
        now: () => 1_000,
      },
      spec,
    );
    const options = c.calls.find((x) => x[0] === "start")?.[1] as Record<string, unknown>;
    return { r, c, store, options };
  };

  it("allow-lists exactly standard-1, standard-3, standard-4 and our two 4 GiB sizes (#1187)", () => {
    expect([...PIPELINE_INSTANCES]).toEqual([
      "standard-1",
      "standard-3",
      "standard-4",
      "2cpu-4gib",
      "4cpu-4gib",
    ]);
  });

  it("our own names reach start() as a whole custom size, the record keeps the name (#1187)", async () => {
    for (const [name, size] of [
      ["2cpu-4gib", { vcpu: 2, memoryMib: 4096, diskMb: 16_000 }],
      ["4cpu-4gib", { vcpu: 4, memoryMib: 4096, diskMb: 20_000 }],
    ] as const) {
      const { r, store, options } = await start({ ...SPEC, instance: name });
      expect(r.status).toBe(202);
      expect(store.peek()?.instance).toBe(name);
      const base = await start(SPEC);
      expect(options).toEqual({ ...base.options, instance: size });
    }
  });

  it("parseRunSpec: omitted = no field; the listed names are kept; anything else is invalid_instance", () => {
    const body = { runId: "i-1", lane: "quick", args: [] };
    const plain = parseRunSpec(body);
    expect(plain.ok && "instance" in plain.spec).toBe(false);
    for (const name of PIPELINE_INSTANCES) {
      const r = parseRunSpec({ ...body, instance: name });
      expect(r.ok && r.spec.instance).toBe(name);
    }
    for (const bad of [
      "lite",
      "standard-2",
      "standard-5",
      "Standard-3",
      "",
      null,
      3,
      true,
      ["standard-3"],
      { vcpu: 2, memoryMib: 8192, diskMb: 16000 },
      { vcpu: 2, memoryMib: 4096, diskMb: 16_000 },
      "toString",
    ])
      expect(parseRunSpec({ ...body, instance: bad }), JSON.stringify(bad)).toEqual({
        ok: false,
        error: "invalid_instance",
      });
  });

  it("the default is standard-3 (#1036)", () => {
    expect(PIPELINE_INSTANCE).toBe("standard-3");
  });

  it("omitted: start() gets standard-3 and the stored record is byte-identical to before", async () => {
    const { r, store, options } = await start(SPEC);
    expect(r.status).toBe(202);
    expect(options.instance).toBe("standard-3");
    expect(JSON.stringify(store.peek())).toBe(
      JSON.stringify({ runId: "shadow-1", lane: "background", startedAt: 1_000 }),
    );
  });

  it("an explicit standard-1 still gets standard-1, and the record and /status show it", async () => {
    const { r, c, store, options } = await start({ ...SPEC, instance: "standard-1" });
    expect(r.status).toBe(202);
    expect(options.instance).toBe("standard-1");
    expect(store.peek()?.instance).toBe("standard-1");
    const status = await pipelineStatus({ container: c, store });
    expect(status.run?.instance).toBe("standard-1");
  });

  it("standard-3 named: start() gets it, the record and /status show the value passed", async () => {
    const { r, c, store, options } = await start({ ...SPEC, instance: "standard-3" });
    expect(r.status).toBe(202);
    expect(options.instance).toBe("standard-3");
    expect(store.peek()?.instance).toBe("standard-3");
    const status = await pipelineStatus({ container: c, store });
    expect(status.run?.instance).toBe("standard-3");
    // nothing else of the request changes with the size
    const base = await start(SPEC);
    const { instance: _i, ...rest } = options;
    const { instance: _j, ...baseRest } = base.options;
    expect(rest).toEqual(baseRest);
  });

  it("standard-4 named: start() gets it and nothing else of the request changes (#1150)", async () => {
    const { r, store, options } = await start({ ...SPEC, instance: "standard-4" });
    expect(r.status).toBe(202);
    expect(store.peek()?.instance).toBe("standard-4");
    const base = await start(SPEC);
    expect(options).toEqual({ ...base.options, instance: "standard-4" });
  });

  it("a start() that throws rolls back and leaves no instance in the record", async () => {
    const c = fakeContainer();
    c.onStart = () => {
      throw new Error("boom");
    };
    const store = memoryStore();
    const r = await startPipelineRun(
      {
        container: c,
        gate: { starting: false },
        entrypoints,
        store,
        env: FULL_ENV,
        now: () => 1_000,
      },
      { ...SPEC, instance: "standard-3" },
    );
    expect(r.status).toBe(503);
    expect(store.peek()).toBeNull();
  });

  it("the route answers 400 invalid_instance and starts nothing", async () => {
    const seen: string[] = [];
    const make = (): PipelineSlotBackend => ({
      start: async () => {
        seen.push("start");
        return { status: 202, body: { ok: true } };
      },
      status: async () => ({ ok: true }),
      stop: async () => ({ ok: true }),
    });
    const post = (body: unknown) =>
      handlePipelineRequest(
        new Request("https://paperpilot-pipeline.example.workers.dev/api/pipeline/start", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer t-1033" },
          body: JSON.stringify(body),
        }),
        { PIPELINE_ENABLED: "1", PIPELINE_TOKEN: "t-1033" },
        make,
      );
    const bad = await post({ slot: "shadow-0", ...SPEC, instance: "standard-2" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ ok: false, error: "invalid_instance" });
    expect(seen).toEqual([]);
    expect((await post({ slot: "shadow-0", ...SPEC, instance: "standard-3" })).status).toBe(202);
    expect(seen).toEqual(["start"]);
  });

  it("the size never reaches the Container env", () => {
    const a = pipelineContainerEnv(FULL_ENV, SPEC);
    const b = pipelineContainerEnv(FULL_ENV, { ...SPEC, instance: "standard-3" });
    expect(b).toEqual(a);
  });
});

describe("#1036: why a Container that never ran ended", () => {
  const boot = async (end: (c: ReturnType<typeof fakeContainer>) => void) => {
    const c = fakeContainer();
    const store = memoryStore();
    const lines: string[] = [];
    await startPipelineRun(
      {
        container: c,
        gate: { starting: false },
        entrypoints,
        store,
        env: FULL_ENV,
        now: () => 1_000,
        log: (l) => lines.push(l),
      },
      SPEC,
    );
    end(c);
    await new Promise((r) => setTimeout(r, 0));
    return { c, store, lines };
  };
  const reasonLines = (lines: string[]) =>
    lines.filter((l) => l.includes("ended without an exit code"));

  it("logs the rejection message (run id, no stack) and keeps the record failed / null", async () => {
    const { store, lines } = await boot((c) =>
      c.fail(new Error("instance type standard-3 is not available")),
    );
    expect(reasonLines(lines)).toEqual([
      "pipeline: run shadow-1 container ended without an exit code: instance type standard-3 is not available",
    ]);
    expect(store.peek()?.outcome).toBe("failed");
    expect(store.peek()?.exitCode).toBeNull();
  });

  it("logs nothing for a normal exit or a non-zero exit code", async () => {
    expect(reasonLines((await boot((c) => c.exit())).lines)).toEqual([]);
    const failed = await boot((c) => c.fail(Object.assign(new Error("exit 6"), { exitCode: 6 })));
    expect(reasonLines(failed.lines)).toEqual([]);
  });

  it("logs nothing when stop/alarm already ended the run (destroy rejects monitor too)", async () => {
    const { c, store, lines } = await boot(() => {});
    const cur = store.peek();
    if (!cur) throw new Error("no record");
    await store.put({ ...cur, endedAt: 2_000, outcome: "stopped", exitCode: null });
    await c.destroy(new Error("stopped by operator"));
    await new Promise((r) => setTimeout(r, 0));
    expect(reasonLines(lines)).toEqual([]);
  });

  it("monitorRejectionNote: at most 200 chars, one line, message only, no token-like runs", () => {
    expect(MONITOR_NOTE_MAX).toBe(200);
    const long = monitorRejectionNote(new Error("x".repeat(500)));
    expect(long.length).toBeLessThanOrEqual(200);
    expect(monitorRejectionNote(new Error("a\nb\r\n\tc\u0000d"))).toBe("a b c d");
    const secret = "sk_live_" + "A1b2C3d4".repeat(6);
    const note = monitorRejectionNote(new Error(`failed with Bearer ${secret} and key ${secret}`));
    expect(note).not.toContain(secret);
    expect(note).not.toContain("A1b2C3d4");
    expect(
      monitorRejectionNote(Object.assign(new Error("m"), { stack: "at /secret/path.ts:1" })),
    ).toBe("m");
    expect(monitorRejectionNote("plain")).toBe("plain");
    expect(monitorRejectionNote({ message: "obj" })).toBe("non-error rejection");
    expect(monitorRejectionNote(undefined)).toBe("non-error rejection");
  });
});
