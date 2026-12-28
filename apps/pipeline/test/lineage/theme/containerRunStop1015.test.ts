/**
 * #1015 3 (design 57 D-57-28): a theme build whose release (or ungated
 * candidate) the #947 guard would refuse for this machine's int8 kernel ends
 * right after the startup reports: no snapshot restore, no theme CLI, no T,
 * no gate, no upload — only the summary, with an exit code of its own (9).
 *
 * It stops exactly where the refusal applies: a result URL, a start with
 * `gate` (publish or candidate form) and a kernel that is not x64-vnni. A
 * local run, a start without `gate` and the ingest / replay / verify forms
 * go on whatever the kernel. Every request goes through the stubbed global
 * fetch, so the recorded list is all the run asked for.
 *
 * The last block is the Worker's side of that summary (#1015 review): the
 * real `main` posts it, and apps/api's `parseRunSummary` (run-result.ts) and
 * the run-result intercept must take both forms as sent.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getRepoRoot } from "@paperpilot/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gateVerdictSummary } from "../../../src/lineage/theme/containerGate.js";
import {
  RUN_GATE_CODE_ENV,
  RUN_GATE_CURSOR_ENV,
  RUN_GATE_CURSOR_TREE_ENV,
  RUN_GATE_MODE_ENV,
  RUN_GATE_PROMOTED_ENV,
  RUN_GATE_PROMOTED_TREE_ENV,
  RUN_GATE_TIP_ENV,
  RUN_GATE_TREE_ENV,
} from "../../../src/lineage/theme/containerGateEnv.js";
import {
  type MainDeps,
  main,
  RUN_RESULT_URL_ENV,
  RUN_SNAPSHOT_SHA_ENV,
} from "../../../src/lineage/theme/containerRunCli.js";

vi.setConfig({ testTimeout: 60_000 });

const REAL = getRepoRoot();
const URL_ = "http://run-result.paperpilot.internal/v1/summary";
/** 2-7 are the theme CLI's, 8 is the Pacer's (EXIT_PACER_FATAL). */
const STOPPED = 9;
const A = "a1".repeat(20);
const B = "b2".repeat(20);
const C = "c3".repeat(20);
const D = "d4".repeat(20);
const GATE = { [RUN_GATE_TIP_ENV]: A, [RUN_GATE_TREE_ENV]: B };
const CANDIDATE = { ...GATE, [RUN_GATE_MODE_ENV]: "candidate" };

let dir: string;
let requests: string[];
let summaries: Array<Record<string, unknown>>;
let stderr: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "run-stop-1015-"));
  requests = [];
  summaries = [];
  stderr = "";
  vi.stubGlobal("fetch", (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    requests.push(`${init?.method ?? "GET"} ${u.host}${u.pathname}`);
    if (u.pathname === "/v1/summary" && typeof init?.body === "string")
      summaries.push(JSON.parse(init.body) as Record<string, unknown>);
    return new Response(null, { status: u.pathname.startsWith("/v1/output/") ? 201 : 204 });
  }) as typeof fetch);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function run(env: Record<string, string>, kernel: string | null) {
  const seen: string[] = [];
  const form = (name: string) => async () => {
    seen.push(name);
    return 0;
  };
  const deps: MainDeps = {
    env,
    appRoot: dir,
    kernel: () => ({ kernel, cpu: "test" }),
    ingest: form("ingest"),
    replay: form("replay"),
    verify: form("verify"),
    child: form("child"),
    prepare: async () => {
      seen.push("prepare");
      return null;
    },
    gate: async () => {
      seen.push("gate");
      return {
        verdict: null,
        summary: gateVerdictSummary(null, 0, "no_output"),
        release: null,
      } as never;
    },
  };
  return { code: await main(["--theme", "x"], deps), seen };
}

const host = "run-result.paperpilot.internal";
const stopLine = (kernel: string) =>
  `container-run: stopped: int8 kernel ${kernel} is not x64-vnni (#947); nothing was generated\n`;

describe("#1015 3: a theme build on another int8 kernel stops after the report", () => {
  for (const [found, kernel] of [
    ["x64-maddubs", "x64-maddubs"],
    [null, "unknown"],
  ] as const) {
    it(`${kernel}: exit 9, one stderr line, no CLI / T / gate; only the report and the summary are sent`, async () => {
      const { code, seen } = await run({ ...GATE, [RUN_RESULT_URL_ENV]: URL_ }, found);
      expect(code).toBe(STOPPED);
      expect(seen).toEqual([]);
      expect(requests).toEqual([`POST ${host}/v1/kernel/${kernel}`, `POST ${host}/v1/summary`]);
      expect(stderr).toBe(stopLine(kernel));
      // the shapes the Worker already accepts: nothing was written, so nothing was gated
      expect(summaries).toEqual([
        {
          schema: "pipeline-run-summary-v1",
          exitCode: STOPPED,
          status: null,
          nodes: null,
          edges: null,
          gate: null,
          duration: 0,
          gate_verdict: gateVerdictSummary(null, 0, "no_output"),
        },
      ]);
    });
  }

  it("a snapshot start with `gate` stops before the restore (the archive is never fetched)", async () => {
    const env = { ...GATE, [RUN_RESULT_URL_ENV]: URL_, [RUN_SNAPSHOT_SHA_ENV]: "e".repeat(64) };
    const { code, seen } = await run(env, "x64-maddubs");
    expect(code).toBe(STOPPED);
    expect(seen).toEqual([]);
    expect(requests).toEqual([`POST ${host}/v1/kernel/x64-maddubs`, `POST ${host}/v1/summary`]);
    expect(summaries[0]).not.toHaveProperty("restore");
  });

  it("the candidate form stops too; its summary never carries a gate verdict (#1052)", async () => {
    const { code, seen } = await run({ ...CANDIDATE, [RUN_RESULT_URL_ENV]: URL_ }, "x64-maddubs");
    expect(code).toBe(STOPPED);
    expect(seen).toEqual([]);
    expect(requests).toEqual([`POST ${host}/v1/kernel/x64-maddubs`, `POST ${host}/v1/summary`]);
    expect(summaries[0]).toMatchObject({ exitCode: STOPPED });
    expect(summaries[0]).not.toHaveProperty("gate_verdict");
  });
});

describe("#1015 3: every run the #947 refusal does not cover goes on", () => {
  it("no result URL (a local run): the CLI and the gate run on any kernel", async () => {
    for (const kernel of ["x64-maddubs", null]) {
      const { code, seen } = await run({ ...GATE }, kernel);
      expect(code).toBe(0);
      expect(seen).toEqual(["child", "prepare", "gate"]);
    }
    expect(requests).toEqual([]);
    expect(stderr).not.toContain("stopped");
  });

  it("a start without `gate` (no release to refuse): the CLI runs", async () => {
    const { code, seen } = await run({ [RUN_RESULT_URL_ENV]: URL_ }, "x64-maddubs");
    expect(code).toBe(0);
    expect(seen).toEqual(["child", "prepare"]);
  });

  it("ingest / replay / verify compute no embeddings: never stopped", async () => {
    const forms = {
      ingest: { [RUN_GATE_CURSOR_ENV]: C, [RUN_GATE_CURSOR_TREE_ENV]: D },
      replay: { [RUN_GATE_PROMOTED_ENV]: C, [RUN_GATE_PROMOTED_TREE_ENV]: D },
      verify: { [RUN_GATE_CODE_ENV]: "image" },
    };
    for (const [mode, extra] of Object.entries(forms)) {
      const env = { ...GATE, ...extra, [RUN_GATE_MODE_ENV]: mode, [RUN_RESULT_URL_ENV]: URL_ };
      const { code, seen } = await run(env, "x64-maddubs");
      expect(code, mode).toBe(0);
      expect(seen, mode).toEqual([mode]);
    }
    expect(stderr).not.toContain("stopped");
  });

  it("x64-vnni: the publish and the candidate form run as before", async () => {
    const publish = await run({ ...GATE, [RUN_RESULT_URL_ENV]: URL_ }, "x64-vnni");
    expect(publish).toEqual({ code: 0, seen: ["child", "prepare", "gate"] });
    const candidate = await run({ ...CANDIDATE, [RUN_RESULT_URL_ENV]: URL_ }, "x64-vnni");
    expect(candidate).toEqual({ code: 0, seen: ["child", "prepare"] });
    expect(stderr).not.toContain("stopped");
  });
});

describe("#1015 3 (review): the stopped run's summary is one the Worker takes", () => {
  /** apps/api's side of the run-result channel: the Worker stores exactly
   * what `parseRunSummary` returns and answers 400 to anything else. Read by
   * path, like containerRelease890.test.ts reads run-release.ts. */
  const worker = async () =>
    (await import(
      /* @vite-ignore */ pathToFileURL(join(REAL, "apps/api/src/pipeline/run-result.ts")).href
    )) as {
      parseRunSummary(value: unknown): unknown;
      handleRunResult(
        request: Request,
        props: unknown,
        deliver: (
          props: { doId: string; runId: string },
          summary: unknown,
        ) => Promise<{ ok: true } | { ok: false; error: string }>,
      ): Promise<Response>;
    };
  const forms = [
    ["publish", GATE],
    ["candidate", CANDIDATE],
  ] as const;

  for (const [form, env] of forms) {
    it(`${form} form: what main posted parses (not null) and comes back as sent`, async () => {
      const { parseRunSummary } = await worker();
      await run({ ...env, [RUN_RESULT_URL_ENV]: URL_ }, "x64-maddubs");
      expect(summaries).toHaveLength(1);
      const parsed = parseRunSummary(summaries[0]);
      expect(parsed).not.toBeNull();
      // every value as sent: nothing dropped, nothing added
      expect(parsed).toEqual(summaries[0]);
    });
  }

  it("the publish form carries the gate's own `no_output` answer; the candidate form has no verdict", async () => {
    const { parseRunSummary } = await worker();
    await run({ ...GATE, [RUN_RESULT_URL_ENV]: URL_ }, "x64-maddubs");
    expect(parseRunSummary(summaries[0])).toMatchObject({
      exitCode: STOPPED,
      gate_verdict: gateVerdictSummary(null, 0, "no_output"),
    });
    await run({ ...CANDIDATE, [RUN_RESULT_URL_ENV]: URL_ }, "x64-maddubs");
    expect(parseRunSummary(summaries[1])).not.toHaveProperty("gate_verdict");
  });

  it("the Worker's intercept stores the posted body as is (204, then deliver) for both forms", async () => {
    const { handleRunResult } = await worker();
    for (const [form, env] of forms) {
      let body = "";
      vi.stubGlobal("fetch", (async (url: string | URL | Request, init?: RequestInit) => {
        if (new URL(String(url)).pathname === "/v1/summary" && typeof init?.body === "string")
          body = init.body;
        return new Response(null, { status: 204 });
      }) as typeof fetch);
      expect(await run({ ...env, [RUN_RESULT_URL_ENV]: URL_ }, "x64-maddubs")).toEqual({
        code: STOPPED,
        seen: [],
      });
      const delivered: unknown[] = [];
      const res = await handleRunResult(
        new Request(URL_, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        { doId: "do", runId: "run" },
        async (_props, summary) => {
          delivered.push(summary);
          return { ok: true };
        },
      );
      expect(res.status, form).toBe(204);
      expect(delivered, form).toEqual([JSON.parse(body)]);
    }
  });
});
