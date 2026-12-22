// #841: the Container run wrapper — summary, exit code, result URL.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseArgs as parseThemeArgs } from "../../../src/lineage/theme/cli.js";
import {
  buildRunSummary,
  childExitCode,
  postSummary,
  RUN_SUMMARY_LINE_PREFIX,
  resultUrl,
  THEME_CLI_PATH,
  themeCliArgv,
} from "../../../src/lineage/theme/containerRunCli.js";
import {
  FA_THEME,
  faText,
  GUARD_AUDIT_FIXTURES,
  GUARD_POLICY,
  serialize,
  withoutLineageRelations,
} from "./publishGuardFixtures.js";

const NOW = () => new Date("2026-10-12T12:00:00Z");
const guardPaths = { policyPath: GUARD_POLICY, fixturesPath: GUARD_AUDIT_FIXTURES };
const here = dirname(fileURLToPath(import.meta.url));
const pipelineRoot = resolve(here, "../../..");

describe("containerRunCli (#841)", () => {
  it("runs the theme CLI next to it with --result-json LAST, after the run's arguments", () => {
    expect(THEME_CLI_PATH.endsWith(join("lineage", "theme", "cli.ts"))).toBe(true);
    expect(themeCliArgv("/tmp/r.json", ["--theme", "X"])).toEqual([
      "--import",
      "tsx",
      THEME_CLI_PATH,
      "--theme",
      "X",
      "--result-json",
      "/tmp/r.json",
    ]);
  });

  it("#842 L1: the wrapper's --result-json wins over an abbreviation in the run's arguments", () => {
    const argv = themeCliArgv("/tmp/r.json", ["--theme", "X", "--result-js=/tmp/evil.json"]);
    // drop node's `--import tsx <cli>`; parse what the theme CLI sees
    expect(parseThemeArgs(argv.slice(3)).resultJson).toBe("/tmp/r.json");
    const argv2 = themeCliArgv("/tmp/r.json", ["--theme", "X", "--resul", "/tmp/evil.json"]);
    expect(parseThemeArgs(argv2.slice(3)).resultJson).toBe("/tmp/r.json");
  });

  it("an ok run: nodes / edges / gate of the written lineage, judged with the audit fixtures", () => {
    const written = "/app/data/published/themes/flash-attention/lineage.json";
    const base = {
      exitCode: 0,
      durationMs: 127_000.4,
      result: { theme: FA_THEME, status: "ok", message: `wrote ${written}` },
      guardPaths,
      now: NOW,
    };
    // the audited bytes → audited
    expect(
      buildRunSummary({
        ...base,
        readBytes: (p) => (p === written ? Buffer.from(faText()) : null),
      }),
    ).toEqual({
      schema: "pipeline-run-summary-v1",
      exitCode: 0,
      status: "ok",
      nodes: 14,
      edges: 46,
      gate: "audited",
      duration: 127_000,
    });
    // a rebuild with no lineage relations → blocked
    const bad = Buffer.from(serialize(withoutLineageRelations()));
    expect(buildRunSummary({ ...base, readBytes: () => bad })).toMatchObject({
      nodes: 14,
      edges: 46,
      gate: "blocked",
    });
  });

  it("a failed or unreadable run keeps nulls (never throws) and never carries the message", () => {
    const s = buildRunSummary({
      exitCode: 5,
      durationMs: 10,
      result: { theme: "T", status: "degraded_classification", message: "secret-ish text" },
      guardPaths,
    });
    expect(s).toEqual({
      schema: "pipeline-run-summary-v1",
      exitCode: 5,
      status: "degraded_classification",
      nodes: null,
      edges: null,
      gate: null,
      duration: 10,
    });
    expect(buildRunSummary({ exitCode: 2, durationMs: 1, result: null })).toMatchObject({
      status: null,
      nodes: null,
    });
    expect(
      buildRunSummary({
        exitCode: 0,
        durationMs: 1,
        result: { theme: "T", status: "invented", message: "wrote /x" },
        readBytes: () => Buffer.from("{not json"),
        guardPaths,
      }),
    ).toMatchObject({ status: null, nodes: null, gate: null });
    expect(JSON.stringify(s)).not.toContain("secret");
  });

  it("exit code: the child's, or 128 + signal", () => {
    expect(childExitCode(0, null)).toBe(0);
    expect(childExitCode(6, null)).toBe(6);
    expect(childExitCode(null, "SIGTERM")).toBe(143);
    expect(childExitCode(null, "SIGKILL")).toBe(137);
    expect(childExitCode(null, null)).toBe(1);
  });

  it("posts only to a plain http URL without credentials or query", () => {
    expect(resultUrl({})).toBeNull();
    expect(
      resultUrl({ PAPERPILOT_RUN_RESULT_URL: "http://run-result.paperpilot.internal/v1/summary" }),
    ).toBe("http://run-result.paperpilot.internal/v1/summary");
    for (const bad of [
      "https://run-result.paperpilot.internal/v1/summary",
      "http://u:p@run-result.paperpilot.internal/v1/summary",
      "http://run-result.paperpilot.internal/v1/summary?x=1",
      "not a url",
    ])
      expect(resultUrl({ PAPERPILOT_RUN_RESULT_URL: bad })).toBeNull();
  });

  it("postSummary sends the JSON once and reports the status; a failure is null", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const ok = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const summary = buildRunSummary({ exitCode: 3, durationMs: 5, result: null });
    expect(await postSummary("http://h/v1/summary", summary, ok)).toBe(204);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual(summary);
    const boom = (async () => {
      throw new Error("refused");
    }) as unknown as typeof fetch;
    expect(await postSummary("http://h/v1/summary", summary, boom)).toBeNull();
  });

  it("end to end: no --theme → the CLI's exit 2, one summary line, nothing posted", () => {
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/lineage/theme/containerRunCli.ts"],
      {
        cwd: pipelineRoot,
        encoding: "utf8",
        env: { ...process.env, PAPERPILOT_RUN_RESULT_URL: "" },
        timeout: 60_000,
      },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--theme");
    const lines = r.stdout.split("\n").filter((l) => l.startsWith(RUN_SUMMARY_LINE_PREFIX));
    expect(lines).toHaveLength(1);
    expect(JSON.parse((lines[0] as string).slice(RUN_SUMMARY_LINE_PREFIX.length))).toMatchObject({
      schema: "pipeline-run-summary-v1",
      exitCode: 2,
      status: null,
    });
  }, 90_000);
});
