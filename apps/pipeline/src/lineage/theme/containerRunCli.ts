/**
 * #841 (design 56 §4.1 stage 2): the program a pipeline Container runs.
 *
 * Runs the theme CLI (`cli.ts`, same directory) as a child with
 * `--result-json <tmp>` and the run's arguments, then:
 *  1. builds a compact summary — exit code, CLI status, node / edge count
 *     and publication tier ("gate", judged with the audit fixtures like the
 *     publish guard) of the written lineage, CLI wall time in ms;
 *  2. prints it as ONE stdout line `PAPERPILOT_RUN_SUMMARY {…}` (Container
 *     logs in the dashboard);
 *  3. when `PAPERPILOT_RUN_RESULT_URL` is set (only the pipeline Durable
 *     Object sets it), POSTs the same JSON there. That URL is the plain-HTTP
 *     Container-only hostname the Durable Object intercepts for this run
 *     (apps/api/src/pipeline/run-result.ts): it never leaves Cloudflare.
 *  4. exits with the theme CLI's own exit code (128 + signal when killed).
 *
 * The summary carries numbers and fixed enums only (no message, no path,
 * no argument), so nothing secret can ride along. A failed POST or summary
 * never changes the exit code.
 *
 * Usage: node --import tsx apps/pipeline/src/lineage/theme/containerRunCli.ts <theme cli args>
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditFixtures, layoutFor, qualityPolicy } from "@paperpilot/core/layout";
import { isMain } from "../../shared/cli/isMain.js";
import { DEFAULT_MIN_CLASSIFIED_RATE } from "./classificationGate.js";
import { evaluateTheme, loadGuardContext } from "./publishGuard.js";
import { sanitizeTheme, themeSlug } from "./slug.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");
/** The theme CLI this wrapper runs (same directory). */
export const THEME_CLI_PATH = join(HERE, "cli.ts");

/** Set by the pipeline Durable Object only (apps/api container-env.ts
 * PIPELINE_RESULT_URL_ENV; a test pins the two names equal). */
export const RUN_RESULT_URL_ENV = "PAPERPILOT_RUN_RESULT_URL";
export const RUN_SUMMARY_LINE_PREFIX = "PAPERPILOT_RUN_SUMMARY ";
export const RUN_SUMMARY_SCHEMA = "pipeline-run-summary-v1";
const POST_TIMEOUT_MS = 10_000;

const STATUSES = [
  "ok",
  "degraded_classification",
  "zero_edges",
  "incomplete",
  "regression_refused",
  "error",
] as const;
const GATES = ["audited", "unaudited", "blocked"] as const;

export interface RunSummary {
  schema: typeof RUN_SUMMARY_SCHEMA;
  exitCode: number;
  status: (typeof STATUSES)[number] | null;
  nodes: number | null;
  edges: number | null;
  gate: (typeof GATES)[number] | null;
  /** CLI wall time, milliseconds. */
  duration: number;
}

/** The child's argv: the CLI, the run's arguments, then `--result-json`
 * LAST (#842 review L1: the CLI parser keeps the last value of a flag, so
 * even an abbreviation the Worker missed cannot redirect the result file;
 * the Worker also refuses a run argument naming `--result-json` or a 3+
 * character prefix of it). */
export function themeCliArgv(resultPath: string, args: readonly string[]): string[] {
  return ["--import", "tsx", THEME_CLI_PATH, ...args, "--result-json", resultPath];
}

/** Exit code of a child that ended with `code` / `signal` (shell convention). */
export function childExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (typeof code === "number") return code;
  const n = signal === null ? undefined : osConstants.signals[signal];
  return typeof n === "number" ? 128 + n : 1;
}

interface ResultFile {
  theme?: unknown;
  status?: unknown;
  message?: unknown;
}

function readResult(path: string): ResultFile | null {
  try {
    const v = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as ResultFile) : null;
  } catch {
    return null;
  }
}

/** Where an `ok` run wrote its lineage (`message` = `wrote <path>`). */
function writtenPath(result: ResultFile | null): string | null {
  if (result?.status !== "ok" || typeof result.message !== "string") return null;
  if (!result.message.startsWith("wrote ")) return null;
  return result.message.slice("wrote ".length);
}

export interface SummaryInputs {
  exitCode: number;
  durationMs: number;
  /** Parsed `--result-json` (null when the CLI wrote none). */
  result: ResultFile | null;
  /** Reads a file (null when missing/unreadable). */
  readBytes?: (path: string) => Buffer | null;
  repoRoot?: string;
  /** Policy / audit-fixture files (default: the repo's data/config). */
  guardPaths?: { policyPath: string | null; fixturesPath: string | null };
  now?: () => Date;
}

const defaultReadBytes = (path: string): Buffer | null => {
  try {
    return existsSync(path) ? readFileSync(path) : null;
  } catch {
    return null;
  }
};

/** The compact summary (never throws). */
export function buildRunSummary(inputs: SummaryInputs): RunSummary {
  const { result } = inputs;
  const status = (STATUSES as readonly unknown[]).includes(result?.status)
    ? (result?.status as RunSummary["status"])
    : null;
  const summary: RunSummary = {
    schema: RUN_SUMMARY_SCHEMA,
    exitCode: Math.min(255, Math.max(0, Math.trunc(inputs.exitCode))),
    status,
    nodes: null,
    edges: null,
    gate: null,
    duration: Math.max(0, Math.round(inputs.durationMs)),
  };
  const path = writtenPath(result);
  if (path === null || typeof result?.theme !== "string") return summary;
  try {
    const bytes = (inputs.readBytes ?? defaultReadBytes)(path);
    if (bytes === null) return summary;
    const layout = layoutFor(inputs.repoRoot ?? REPO_ROOT);
    const ctx = loadGuardContext({
      policyPath: inputs.guardPaths ? inputs.guardPaths.policyPath : qualityPolicy(layout),
      fixturesPath: inputs.guardPaths ? inputs.guardPaths.fixturesPath : auditFixtures(layout),
      minClassifiedRate: DEFAULT_MIN_CLASSIFIED_RATE,
      ...(inputs.now ? { now: inputs.now } : {}),
    });
    const slug = themeSlug(sanitizeTheme(result.theme));
    // withAudit: judged as the release judges it (an audited theme rebuilt
    // to other bytes is `blocked` until re-audited).
    const v = evaluateTheme(bytes, slug, ctx, { withAudit: true });
    summary.nodes = v.nodeCount;
    summary.edges = v.edgeCount;
    summary.gate = (GATES as readonly string[]).includes(v.tier) ? v.tier : null;
  } catch {
    // keep nulls: the summary is observation only
  }
  return summary;
}

/** The result URL from env, or null (absent / not a plain http URL). */
export function resultUrl(env: Readonly<Record<string, string | undefined>>): string | null {
  const raw = env[RUN_RESULT_URL_ENV];
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" || u.username || u.password || u.search || u.hash) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export async function postSummary(
  url: string,
  summary: RunSummary,
  fetchImpl: typeof fetch = fetch,
): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(summary),
      redirect: "manual",
      signal: controller.signal,
    });
    await res.body?.cancel();
    return res.status;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function runChild(argv: string[]): Promise<number> {
  return new Promise((done) => {
    const child = spawn(process.execPath, argv, { stdio: "inherit" });
    const forward = (sig: NodeJS.Signals) => () => {
      child.kill(sig);
    };
    const onTerm = forward("SIGTERM");
    const onInt = forward("SIGINT");
    process.on("SIGTERM", onTerm);
    process.on("SIGINT", onInt);
    child.on("error", (e) => {
      process.stderr.write(`container-run: cannot start the theme CLI: ${e.message}\n`);
      done(127);
    });
    child.on("exit", (code, signal) => {
      process.off("SIGTERM", onTerm);
      process.off("SIGINT", onInt);
      done(childExitCode(code, signal));
    });
  });
}

export async function main(argv: readonly string[]): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "paperpilot-run-"));
  const resultPath = join(dir, "result.json");
  const started = Date.now();
  const exitCode = await runChild(themeCliArgv(resultPath, argv));
  const summary = buildRunSummary({
    exitCode,
    durationMs: Date.now() - started,
    result: readResult(resultPath),
  });
  process.stdout.write(`${RUN_SUMMARY_LINE_PREFIX}${JSON.stringify(summary)}\n`);
  const url = resultUrl(process.env);
  if (url !== null) {
    const status = await postSummary(url, summary);
    if (status !== 204)
      process.stderr.write(
        `container-run: run summary not recorded (status ${status ?? "none"})\n`,
      );
  }
  return exitCode;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      process.stderr.write(`container-run: ${String(e)}\n`);
      process.exitCode = 2;
    },
  );
}
