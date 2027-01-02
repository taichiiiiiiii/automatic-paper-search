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
 *  4. #845: before (3), PUTs the run's output tree through the same
 *     Container-only hostname (`/v1/output/<name>`, one request per file,
 *     body = the raw bytes, header = their sha256): the written
 *     `lineage.json`, the allow-listed side files next to it and the CLI's
 *     `--result-json` as `result.json`. The pipeline Worker stores them in
 *     its private R2 bucket under `shadow/<slot>/<runId>/` (never published;
 *     apps/api/src/pipeline/run-output.ts). Regular files only, size-capped;
 *     one `PAPERPILOT_RUN_OUTPUT {…}` stdout line per file.
 *  5. exits with the theme CLI's own exit code (128 + signal when killed).
 *
 * #849 snapshot REPLAY: when `PAPERPILOT_RUN_SNAPSHOT_SHA256` is set (only
 * the Durable Object sets it, for a start with `snapshot`), the wrapper
 * first GETs the run's offline snapshot archive from the same Container-only
 * hostname (`/v1/snapshot`), checks its sha256 against that env value,
 * unpacks it (`../shared/snapshotArchive.ts`, strict) into a fresh temp
 * directory and runs the CLI with `PAPERPILOT_OFFLINE_REPLAY=<dir>` — the
 * run's arguments must be the capture's (including `--now`), or the replay
 * refuses with exit 2. The Container has no egress host in that mode, so
 * every outbound request is denied as well. The restore time (fetch + check
 * + unpack) is the summary's `restore` (ms). A restore that fails ends the
 * run with exit 2 (`restore: null`) and no CLI run.
 *
 * #860: after a replay, the wrapper recomputes every vector the replay's
 * topic gate used with the Container's own model (from the trace the CLI
 * wrote at `PAPERPILOT_OFFLINE_EMBEDDING_TRACE` in the wrapper's temp
 * directory) and adds `embedding_drift` (numbers only, report only; see
 * `embeddingDrift.ts`) to the summary. The frozen vectors keep the replay
 * byte-identical; this measures whether the Container's numbers would have
 * matched the runner's in a live build. #864: the recompute uses the run's
 * own model batches (CPU difference only) and the summary also carries
 * `batch_sensitivity` (the same texts one per batch; report only).
 *
 * #884 (design 57 §12 PR8c): when `PAPERPILOT_RUN_GATE_TIP` / `_TREE` are
 * set (only the Durable Object sets them, for a start with `gate`), the
 * wrapper runs the Container gate (`containerGate.ts`: `release/gate`'s
 * publish form, the written theme as the candidate, base = T) after the
 * CLI, uploads the verdict JSON as `gate.json` and adds `gate_verdict`
 * (numbers, fixed enums and hex ids only) to the summary. Report only:
 * nothing is committed or published, and the exit code stays the CLI's.
 * #918: T's fetch + restore (they need T only) start together with the
 * CLI and run alongside it (`beginTipPreparation`); the gate waits for them
 * after the CLI. The egress lock and runGate still come after both.
 *
 * #968 (design 57 §12 PR8e-3c): when `PAPERPILOT_RUN_GATE_MODE` is `ingest`
 * (only the Durable Object sets it, for a start whose `gate` has `mode:
 * "ingest"`), the wrapper runs NO theme CLI: it gates T itself in the
 * ingest form (`containerGate.ts` `runContainerIngestGate`: the cursor's and
 * T's trees as a tree chain, base = cursor), uploads `gate.json` and a
 * passing verdict's release, and posts the summary with `gate_verdict`
 * only. The exit code is 0 when the gate produced a verdict (pass or fail)
 * and 2 when it did not.
 *
 * #992 (design 57 §5.6, D-57-24): when `PAPERPILOT_RUN_GATE_MODE` is
 * `replay` (a start whose `gate` has `mode: "replay"`), the wrapper runs NO
 * theme CLI either: it replays GitHub's promote commit P through the gate
 * (`containerGate.ts` `runContainerReplayGate`: candidate = P^..P's theme
 * files with P's bytes, publish form on T = P^, event time = P's quality
 * `as_of`), uploads `gate.json` and a passing verdict's release, prints one
 * `PAPERPILOT_RUN_REPLAY {…}` line (counts and hex only) and posts the
 * summary. Exit 0 with a verdict (pass or fail), 2 without.
 *
 * #947 (design 57 D-57-28): the FIRST thing the wrapper does, before any
 * child process or restore, is to classify this machine's int8 kernel with
 * `localKernel()` (embeddingReferenceCli.ts, /proc/cpuinfo flags), print one
 * `PAPERPILOT_RUN_KERNEL {"kernel","cpu"}` line and report the class to the
 * run-result host (`POST /v1/kernel/<class>`, no body; the Durable Object
 * records it in the run record before the gate phase, run-kernel.ts). A
 * theme build (a start with `gate`, neither ingest nor replay) computes
 * topic embeddings, and #902 showed that ~1 % of the topic-gate decisions
 * flip between `x64-vnni` and `x64-maddubs`; so when the class is not
 * `x64-vnni` (`unknown` included) its release is NOT uploaded and the
 * wrapper says so (`PAPERPILOT_RUN_RELEASE_REFUSED {"reason"}` + stderr).
 * Ingest and replay runs compute no embeddings (they gate GitHub's bytes)
 * and only record the class.
 * #1015 3: such a theme build (candidate form included) now ends right after
 * the startup reports ({@link kernelStop}): no restore, no CLI, no T, no
 * gate, no upload — the summary only, exit {@link EXIT_KERNEL_STOP}. The
 * upload refusal above stays as the second guard.
 *
 * The child never inherits the wrapper's own `PAPERPILOT_RUN_*` variables
 * (they are not behaviour flags of the build; a replay would otherwise see
 * them as a flag difference from the runner's capture).
 *
 * The summary carries numbers and fixed enums only (no message, no path,
 * no argument), so nothing secret can ride along. A failed POST or summary
 * never changes the exit code.
 *
 * Usage: node --import tsx apps/pipeline/src/lineage/theme/containerRunCli.ts <theme cli args>
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { constants as osConstants, tmpdir, totalmem } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditFixtures, layoutFor, qualityPolicy } from "@paperpilot/core/layout";
import {
  CLI_TIMING_FIELDS_1037,
  type CliTiming,
  type GateStages,
  parseCliTiming,
  parseGateStages,
  parseRunUsage,
  type RunTiming,
  type RunUsage,
} from "@paperpilot/core/run-timing";
import { isMain } from "../../shared/cli/isMain.js";
import { OFFLINE_REPLAY_ENV } from "../shared/offlineReplay.js";
import { SNAPSHOT_ARCHIVE_MAX_BYTES, unpackSnapshot } from "../shared/snapshotArchive.js";
import { DEFAULT_MIN_CLASSIFIED_RATE } from "./classificationGate.js";
import type { GateVerdictSummary, ReleaseBundle, TipPreparation } from "./containerGate.js";
import {
  candidateGateRequest,
  type GateCodeRequest,
  gateCodeRequest,
  gateOverlapEnabled,
  gateRequest,
  ingestGateRequest,
  RUN_CANDIDATE_DRAFT_PATH,
  RUN_CANDIDATE_LINE_PREFIX,
  RUN_CANDIDATE_OBJECT_PREFIX,
  RUN_CODE_PATH_PREFIX,
  RUN_GATE_LINE_PREFIX,
  RUN_GATE_PHASE_PATH,
  RUN_KERNEL_PATH_PREFIX,
  RUN_OUTPUT_GATE_FILE,
  RUN_RELEASE_DRAFT_PATH,
  RUN_RELEASE_LINE_PREFIX,
  RUN_RELEASE_OBJECT_PREFIX,
  RUN_VERIFY_LINE_PREFIX,
  replayGateRequest,
  verifyGateRequest,
} from "./containerGateEnv.js";
import {
  type BatchSensitivity,
  driftAfterReplay,
  EMBEDDING_TRACE_ENV,
  EMBEDDING_TRACE_FILE,
  type EmbeddingDrift,
  replayModelCacheDir,
} from "./embeddingDrift.js";
import { localKernel } from "./embeddingReferenceCli.js";
import { evaluateTheme, loadGuardContext } from "./publishGuard.js";

/** #884: the gate verdict's name in the R2 output tree (pinned with the Worker's allow-list). */
export { RUN_OUTPUT_GATE_FILE } from "./containerGateEnv.js";

import { sanitizeTheme, themeSlug } from "./slug.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");
/** The theme CLI this wrapper runs (same directory). */
export const THEME_CLI_PATH = join(HERE, "cli.ts");

/** Set by the pipeline Durable Object only (apps/api container-env.ts
 * PIPELINE_RESULT_URL_ENV; a test pins the two names equal). */
export const RUN_RESULT_URL_ENV = "PAPERPILOT_RUN_RESULT_URL";
export const RUN_SUMMARY_LINE_PREFIX = "PAPERPILOT_RUN_SUMMARY ";
/** #860: one stdout line with the replay's embedding drift. */
export const RUN_EMBEDDING_DRIFT_LINE_PREFIX = "PAPERPILOT_RUN_EMBEDDING_DRIFT ";
/** #864: one stdout line with the replay's batch sensitivity. */
export const RUN_BATCH_SENSITIVITY_LINE_PREFIX = "PAPERPILOT_RUN_BATCH_SENSITIVITY ";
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
  /** #849: snapshot replay only — restore time in ms (null = failed). */
  restore?: number | null;
  /** #860: snapshot replay only — this machine's model vs the frozen
   * vectors (null = not measured). Report only. */
  embedding_drift?: EmbeddingDrift | null;
  /** #864: snapshot replay only — the same texts one per batch on this
   * machine vs the run's batches (null = not measured). Report only. */
  batch_sensitivity?: BatchSensitivity | null;
  /** #884: a run started with `gate` only — the Container gate's verdict. */
  gate_verdict?: GateVerdictSummary;
  /** #570: where the time went (the CLI's stages / waits, the gate's
   * G1..G10), numbers only. Report only. */
  timing?: RunTiming;
  /** #1027 (review M1): an image-form wrapper only — the sha256 of the image
   * code record it confirmed at startup (prepareGateCode). */
  image_code?: string;
}

/** #849: set by the Durable Object for a snapshot replay (apps/api
 * container-env.ts PIPELINE_SNAPSHOT_SHA_ENV; a test pins them equal). */
export const RUN_SNAPSHOT_SHA_ENV = "PAPERPILOT_RUN_SNAPSHOT_SHA256";
/** #849: GET path of the snapshot on the run-result host (apps/api
 * PIPELINE_SNAPSHOT_PATH; pinned equal by a test). */
export const RUN_SNAPSHOT_PATH = "/v1/snapshot";
/** The wrapper's own env (never passed to the CLI). */
export const RUN_ENV_PREFIX = "PAPERPILOT_RUN_";
const SNAPSHOT_GET_TIMEOUT_MS = 5 * 60_000;

/** The CLI's env: the wrapper's minus its own `PAPERPILOT_RUN_*` (and any
 * inherited offline switch), plus `PAPERPILOT_OFFLINE_REPLAY` for a replay
 * and (#860) `PAPERPILOT_OFFLINE_EMBEDDING_TRACE` when the wrapper wants the
 * replay's embedding trace (never a behaviour flag: `PAPERPILOT_OFFLINE_*`
 * is excluded from the run record). */
export function childEnv(
  env: Readonly<Record<string, string | undefined>>,
  replayDir: string | null,
  tracePath: string | null = null,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || k.startsWith(RUN_ENV_PREFIX) || k.startsWith("PAPERPILOT_OFFLINE_"))
      continue;
    out[k] = v;
  }
  if (replayDir !== null) {
    out[OFFLINE_REPLAY_ENV] = replayDir;
    if (tracePath !== null) out[EMBEDDING_TRACE_ENV] = tracePath;
  }
  return out;
}

/** The snapshot's expected sha256 from env, or null (networked build). */
export function snapshotSha(env: Readonly<Record<string, string | undefined>>): string | null {
  const v = env[RUN_SNAPSHOT_SHA_ENV];
  return typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : null;
}

/**
 * #849: fetches the run's snapshot from the run-result host, verifies the
 * sha256 and unpacks it into a fresh directory under `parent`. Throws on any
 * failure (the caller ends the run with exit 2).
 *
 * #851: the body is read as a stream — hashed chunk by chunk and abandoned
 * as soon as it passes `maxBytes` (a missing or lying content-length can
 * no longer make the wrapper buffer an unbounded answer) — and the sha256
 * is compared before anything is unpacked.
 */
export async function restoreSnapshot(
  resultUrlText: string,
  sha256: string,
  parent: string,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
  maxBytes: number = SNAPSHOT_ARCHIVE_MAX_BYTES,
): Promise<{ dir: string; ms: number; files: number; bytes: number }> {
  const started = now();
  const url = new URL(RUN_SNAPSHOT_PATH, resultUrlText).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SNAPSHOT_GET_TIMEOUT_MS);
  let archive: Buffer;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`snapshot GET answered ${res.status}`);
    }
    const lengthHeader = res.headers.get("content-length");
    const declared = lengthHeader === null ? Number.NaN : Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel();
      throw new Error("snapshot larger than the cap");
    }
    if (res.body === null) throw new Error("snapshot GET had no body");
    const hash = createHash("sha256");
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("snapshot larger than the cap");
      }
      hash.update(value);
      chunks.push(value);
    }
    if (Number.isFinite(declared) && declared !== total)
      throw new Error(`snapshot body is ${total} bytes, content-length said ${declared}`);
    const got = hash.digest("hex");
    if (got !== sha256) throw new Error(`snapshot sha256 ${got} does not match ${sha256}`);
    archive = Buffer.concat(chunks, total);
  } finally {
    clearTimeout(timer);
  }
  const dir = join(parent, "snapshot");
  const r = unpackSnapshot(archive, dir, { sha256 });
  return { dir, ms: Math.max(0, Math.round(now() - started)), files: r.files, bytes: r.bytes };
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
  timing?: unknown;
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
export function writtenPath(result: ResultFile | null): string | null {
  if (result?.status !== "ok" || typeof result.message !== "string") return null;
  if (!result.message.startsWith("wrote ")) return null;
  return result.message.slice("wrote ".length);
}

export interface SummaryInputs {
  exitCode: number;
  durationMs: number;
  /** #849: snapshot replay restore time (ms), null = failed; absent = a
   * networked build (no `restore` key). */
  restoreMs?: number | null;
  /** #860: the replay's embedding drift (null = not measured); absent = a
   * networked build (no `embedding_drift` key). */
  embeddingDrift?: EmbeddingDrift | null;
  /** #864: the replay's batch sensitivity (null = not measured); absent =
   * a networked build (no `batch_sensitivity` key). */
  batchSensitivity?: BatchSensitivity | null;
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
  if (inputs.restoreMs !== undefined)
    summary.restore = inputs.restoreMs === null ? null : Math.max(0, Math.round(inputs.restoreMs));
  if (inputs.embeddingDrift !== undefined) summary.embedding_drift = inputs.embeddingDrift;
  if (inputs.batchSensitivity !== undefined) summary.batch_sensitivity = inputs.batchSensitivity;
  const cli = parseCliTiming(result?.timing);
  if (cli !== null) summary.timing = { cli };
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

/** #845: path prefix of an output upload (apps/api run-output.ts
 * PIPELINE_OUTPUT_PATH_PREFIX; a test pins the two equal). */
export const RUN_OUTPUT_PATH_PREFIX = "/v1/output/";
export const RUN_OUTPUT_SHA_HEADER = "x-paperpilot-sha256";
export const RUN_OUTPUT_LINE_PREFIX = "PAPERPILOT_RUN_OUTPUT ";
/** Files next to the written lineage that are uploaded too (the theme
 * directory's side files). `lineage.json` / `result.json` are added by name. */
export const RUN_OUTPUT_SIDE_FILES = ["new-papers.json", "code-links.json", "feed.xml"] as const;
/** Same caps as the Worker (pinned by a test). */
export const RUN_OUTPUT_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const RUN_OUTPUT_MAX_RUN_BYTES = 16 * 1024 * 1024;

export interface OutputFile {
  name: string;
  bytes: Buffer;
}

/** #884: the theme slug of an `ok` run (null otherwise). */
export function writtenSlug(result: ResultFile | null): string | null {
  if (writtenPath(result) === null || typeof result?.theme !== "string") return null;
  try {
    return themeSlug(sanitizeTheme(result.theme));
  } catch {
    return null;
  }
}

/** A regular file (never a symlink, device or directory) within the cap. */
function readRegularFile(path: string, max: number): Buffer | null {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > max) return null;
    const bytes = readFileSync(path);
    return bytes.length <= max ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * #845: the output tree of a finished run, in upload order: `result.json`
 * (the CLI's --result-json), then the written lineage as `lineage.json`
 * (whatever its file name), then the allow-listed side files in the same
 * directory. Only regular files; each ≤ the per-file cap, all ≤ the
 * per-run cap (a file that would exceed it is left out).
 */
export function collectOutputs(resultPath: string, result: ResultFile | null): OutputFile[] {
  const out: OutputFile[] = [];
  let total = 0;
  const add = (name: string, path: string) => {
    const bytes = readRegularFile(path, RUN_OUTPUT_MAX_FILE_BYTES);
    if (bytes === null || total + bytes.length > RUN_OUTPUT_MAX_RUN_BYTES) return;
    total += bytes.length;
    out.push({ name, bytes });
  };
  add("result.json", resultPath);
  const written = writtenPath(result);
  if (written !== null) {
    const lineage = resolve(written);
    add("lineage.json", lineage);
    const dir = dirname(lineage);
    for (const name of RUN_OUTPUT_SIDE_FILES) {
      if (name === basename(lineage)) continue;
      add(name, join(dir, name));
    }
  }
  return out;
}

/** `/v1/output/<name>` on the result URL's origin. */
export function outputUrl(resultUrlText: string, name: string): string {
  return new URL(`${RUN_OUTPUT_PATH_PREFIX}${name}`, resultUrlText).toString();
}

/** #847: per-attempt timeout of one output PUT (8 MiB through the
 * Durable Object into R2) and how many attempts a timed-out / unanswered
 * PUT gets. */
export const RUN_OUTPUT_PUT_TIMEOUT_MS = 30_000;
export const RUN_OUTPUT_PUT_ATTEMPTS = 3;
const RETRY_PAUSE_MS = 2_000;

export interface PutOutcome {
  /** HTTP status of the last attempt; null = no answer (timeout / network). */
  status: number | null;
  sha256: string;
  attempts: number;
  /** The Worker's `error` code of a non-2xx answer (e.g. `duplicate`). */
  error?: string;
}

async function errorCode(res: Response): Promise<string | undefined> {
  try {
    const v = JSON.parse(await res.text()) as unknown;
    return typeof v === "object" &&
      v !== null &&
      typeof (v as { error?: unknown }).error === "string"
      ? ((v as { error: string }).error.slice(0, 40) as string)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * PUTs one output file. #847: an attempt that gets NO answer (client-side
 * timeout, network error) is logged and retried, up to
 * RUN_OUTPUT_PUT_ATTEMPTS. The Worker may still have stored the bytes of a
 * timed-out attempt: a retry answered 409 `duplicate` / `exists` means the
 * name was already taken by that attempt — the manifest (written after the
 * Worker awaited its in-flight writes) is the record of what was stored.
 * An answered request (any status) is never retried.
 */
export async function putOutput(
  url: string,
  file: OutputFile,
  fetchImpl: typeof fetch = fetch,
  opts: {
    timeoutMs?: number;
    attempts?: number;
    pauseMs?: number;
    log?: (line: string) => void;
  } = {},
): Promise<PutOutcome> {
  const sha256 = createHash("sha256").update(file.bytes).digest("hex");
  const attempts = Math.max(1, opts.attempts ?? RUN_OUTPUT_PUT_ATTEMPTS);
  const log = opts.log ?? ((line: string) => process.stderr.write(line));
  for (let attempt = 1; ; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? RUN_OUTPUT_PUT_TIMEOUT_MS);
    let reason: string;
    try {
      const res = await fetchImpl(url, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream", [RUN_OUTPUT_SHA_HEADER]: sha256 },
        body: new Uint8Array(file.bytes),
        redirect: "manual",
        signal: controller.signal,
      });
      if (res.status >= 200 && res.status < 300) {
        await res.body?.cancel();
        return { status: res.status, sha256, attempts: attempt };
      }
      const error = await errorCode(res);
      if (attempt > 1 && res.status === 409 && (error === "duplicate" || error === "exists"))
        log(
          `container-run: output ${file.name} retry ${attempt} answered 409 ${error}: an earlier attempt took the name (manifest decides)\n`,
        );
      return { status: res.status, sha256, attempts: attempt, ...(error ? { error } : {}) };
    } catch (e) {
      reason = controller.signal.aborted ? "timed out" : `failed (${(e as Error).name})`;
    } finally {
      clearTimeout(timer);
    }
    log(
      `container-run: output ${file.name} PUT attempt ${attempt}/${attempts} ${reason}${attempt < attempts ? "; retrying" : "; giving up"}\n`,
    );
    if (attempt >= attempts) return { status: null, sha256, attempts: attempt };
    await new Promise((done) => setTimeout(done, opts.pauseMs ?? RETRY_PAUSE_MS));
  }
}

/** Uploads every file (sequentially) and prints one line per file. */
export async function uploadOutputs(
  resultUrlText: string,
  files: readonly OutputFile[],
  fetchImpl: typeof fetch = fetch,
  write: (line: string) => void = (line) => process.stdout.write(line),
  putOpts: Parameters<typeof putOutput>[3] = {},
): Promise<
  Array<{
    name: string;
    status: number | null;
    sha256: string;
    bytes: number;
    attempts: number;
    error?: string;
  }>
> {
  const report: Array<{
    name: string;
    status: number | null;
    sha256: string;
    bytes: number;
    attempts: number;
    error?: string;
  }> = [];
  for (const file of files) {
    const r = await putOutput(outputUrl(resultUrlText, file.name), file, fetchImpl, putOpts);
    const line = {
      name: file.name,
      status: r.status,
      sha256: r.sha256,
      bytes: file.bytes.length,
      attempts: r.attempts,
      ...(r.error !== undefined ? { error: r.error } : {}),
    };
    report.push(line);
    write(`${RUN_OUTPUT_LINE_PREFIX}${JSON.stringify(line)}\n`);
  }
  return report;
}

/** #1150: how many release objects a verify run sends at once (the other forms send one by one). */
export const VERIFY_RELEASE_UPLOADS = 6;

/**
 * #890: uploads a passing verdict's shadow release: every object first
 * (`PUT /v1/release/object/<sha256>`, up to `concurrency` at once, with
 * putOutput's retries), then, once every one of them is answered, the draft
 * (`PUT /v1/release/draft`). The Worker writes the
 * manifest only after the summary, and only when every object of the draft
 * was stored — a failed object upload just means no version (report only).
 * Prints one line with the counts.
 */
export async function uploadRelease(
  resultUrlText: string,
  release: ReleaseBundle,
  fetchImpl: typeof fetch = fetch,
  write: (line: string) => void = (line) => process.stdout.write(line),
  putOpts: Parameters<typeof putOutput>[3] = {},
  concurrency = 1,
): Promise<{ objects: number; stored: number; draft: number | null }> {
  let stored = 0;
  const putObject = async (o: ReleaseBundle["objects"][number]) => {
    const r = await putOutput(
      new URL(`${RUN_RELEASE_OBJECT_PREFIX}${o.sha256}`, resultUrlText).toString(),
      { name: `object/${o.sha256.slice(0, 12)}`, bytes: o.bytes },
      fetchImpl,
      putOpts,
    );
    if (r.status === 201) stored += 1;
    else
      process.stderr.write(
        `container-run: release object ${o.sha256.slice(0, 12)} not stored (status ${r.status ?? "none"}${r.error ? ` ${r.error}` : ""})\n`,
      );
  };
  const waiting = release.objects.values();
  const sendRest = async () => {
    for (const o of waiting) await putObject(o);
  };
  await Promise.all(Array.from({ length: concurrency }, sendRest));
  const draft = await putOutput(
    new URL(RUN_RELEASE_DRAFT_PATH, resultUrlText).toString(),
    { name: "release-draft", bytes: Buffer.from(JSON.stringify(release.draft), "utf-8") },
    fetchImpl,
    putOpts,
  );
  const line = { objects: release.objects.length, stored, draft: draft.status };
  write(`${RUN_RELEASE_LINE_PREFIX}${JSON.stringify(line)}\n`);
  return line;
}

/** #947: the kernel report path prefix (containerGateEnv.ts, pinned with the Worker's run-kernel.ts). */
export { RUN_KERNEL_PATH_PREFIX } from "./containerGateEnv.js";
export const RUN_KERNEL_LINE_PREFIX = "PAPERPILOT_RUN_KERNEL ";
export const RUN_RELEASE_REFUSED_LINE_PREFIX = "PAPERPILOT_RUN_RELEASE_REFUSED ";
/** #947: the int8 kernel class a run reports (`unknown` = localKernel() answered null). */
export type RunInt8Kernel = "x64-vnni" | "x64-maddubs" | "unknown";

/**
 * #947: this machine's class at startup: prints one line, then (with a
 * result URL) POSTs `/v1/kernel/<class>` and waits for the answer, so the
 * report is in the run record before any child process exists. A failed
 * report is said on stderr; the run goes on (the Worker then refuses a theme
 * build's release as `int8_kernel_unrecorded`).
 */
export async function reportKernelAtStartup(
  resultUrlText: string | null,
  deps: {
    kernel?: () => { kernel: string | null; cpu: string };
    fetchImpl?: typeof fetch;
    write?: (line: string) => void;
    warn?: (line: string) => void;
  } = {},
): Promise<{ kernel: RunInt8Kernel; reported: boolean | null }> {
  const write = deps.write ?? ((line: string) => process.stdout.write(line));
  const warn = deps.warn ?? ((line: string) => process.stderr.write(line));
  let found: { kernel: string | null; cpu: string };
  try {
    found = (deps.kernel ?? localKernel)();
  } catch {
    found = { kernel: null, cpu: process.arch };
  }
  const kernel: RunInt8Kernel =
    found.kernel === "x64-vnni" || found.kernel === "x64-maddubs" ? found.kernel : "unknown";
  write(`${RUN_KERNEL_LINE_PREFIX}${JSON.stringify({ kernel, cpu: found.cpu.slice(0, 120) })}\n`);
  if (resultUrlText === null) return { kernel, reported: null };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  let status: number | null = null;
  try {
    const res = await (deps.fetchImpl ?? fetch)(
      new URL(`${RUN_KERNEL_PATH_PREFIX}${kernel}`, resultUrlText).toString(),
      { method: "POST", redirect: "manual", signal: controller.signal },
    );
    await res.body?.cancel();
    status = res.status;
  } catch {
    status = null;
  } finally {
    clearTimeout(timer);
  }
  if (status !== 204)
    warn(`container-run: int8 kernel report not recorded (status ${status ?? "none"})\n`);
  return { kernel, reported: status === 204 };
}

/** #947: why a theme build's release may not be uploaded on this kernel (null = it may). */
export function releaseKernelRefusal(
  kernel: RunInt8Kernel,
): "int8_kernel_unknown" | "int8_kernel_not_vnni" | null {
  if (kernel === "x64-vnni") return null;
  return kernel === "unknown" ? "int8_kernel_unknown" : "int8_kernel_not_vnni";
}

/**
 * #947: a theme build's release upload, refused (never uploaded, said on
 * stdout and stderr) unless the startup kernel is `x64-vnni`.
 */
export async function uploadThemeBuildRelease(
  resultUrlText: string,
  release: ReleaseBundle,
  kernel: RunInt8Kernel,
  deps: {
    fetchImpl?: typeof fetch;
    write?: (line: string) => void;
    warn?: (line: string) => void;
  } = {},
): Promise<"uploaded" | "int8_kernel_unknown" | "int8_kernel_not_vnni"> {
  const write = deps.write ?? ((line: string) => process.stdout.write(line));
  const warn = deps.warn ?? ((line: string) => process.stderr.write(line));
  const refused = releaseKernelRefusal(kernel);
  if (refused !== null) {
    write(`${RUN_RELEASE_REFUSED_LINE_PREFIX}${JSON.stringify({ reason: refused, kernel })}\n`);
    warn(
      `container-run: release refused: int8 kernel ${kernel} is not x64-vnni (#947); nothing is uploaded\n`,
    );
    return refused;
  }
  await uploadRelease(resultUrlText, release, deps.fetchImpl, write);
  return "uploaded";
}

/**
 * #895: asks the run-result host to lock the run's egress for the gate
 * phase (POST RUN_GATE_PHASE_PATH, no body). true only for 204; any other
 * answer, a timeout or no answer is false (the gate then does not run).
 */
export async function postGatePhase(
  resultUrlText: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(new URL(RUN_GATE_PHASE_PATH, resultUrlText).toString(), {
      method: "POST",
      redirect: "manual",
      signal: controller.signal,
    });
    await res.body?.cancel();
    return res.status === 204;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** #895: the gate's egress lock: no result URL in a gated run = cannot lock (fail closed). */
export function gateEgressLock(resultUrlText: string | null): () => Promise<boolean> {
  return resultUrlText === null ? async () => false : () => postGatePhase(resultUrlText);
}

/** #570: adds the gate's stage times to the summary (numbers only). */
export function addGateStages(
  summary: RunSummary,
  stages: GateStages | undefined,
  /** #1061: the vitest workers G8 ran with (absent before the gate phase). */
  vitestWorkers?: number,
): void {
  const gate_stages_ms = parseGateStages(stages);
  if (gate_stages_ms !== null) summary.timing = { ...summary.timing, gate_stages_ms };
  if (
    typeof vitestWorkers === "number" &&
    Number.isInteger(vitestWorkers) &&
    vitestWorkers >= 1 &&
    vitestWorkers <= 64
  ) {
    summary.timing = { ...summary.timing, gate_vitest_workers: vitestWorkers };
  }
}

/** #1187: where each number is: cgroup v2, then v1. */
const CGROUP_USAGE: Record<
  keyof RunUsage,
  ReadonlyArray<[file: string, re: RegExp, unit: number]>
> = {
  memory_peak_mib: [
    ["memory.peak", /^(\d+)$/m, 2 ** 20],
    ["memory/memory.max_usage_in_bytes", /^(\d+)$/m, 2 ** 20],
  ],
  memory_limit_mib: [
    ["memory.max", /^(\d+)$/m, 2 ** 20],
    ["memory/memory.limit_in_bytes", /^(\d+)$/m, 2 ** 20],
  ],
  cpu_ms: [
    ["cpu.stat", /^usage_usec (\d+)$/m, 1_000],
    ["cpuacct/cpuacct.usage", /^(\d+)$/m, 1_000_000],
  ],
  oom_kills: [
    ["memory.events", /^oom_kill (\d+)$/m, 1],
    ["memory/memory.oom_control", /^oom_kill (\d+)$/m, 1],
  ],
};

/**
 * #1187: this Container's own numbers so far; null where there is no cgroup to
 * read (a Mac). Never throws: a run never fails for its measurement.
 */
export function readRunUsage(
  read: (path: string) => string = (p) => readFileSync(p, "utf-8"),
  machineBytes: number = totalmem(),
): RunUsage | null {
  const out: RunUsage = {};
  for (const [field, places] of Object.entries(CGROUP_USAGE)) {
    for (const [file, re, unit] of places) {
      try {
        const found = re.exec(read(`/sys/fs/cgroup/${file}`))?.[1];
        if (found === undefined) continue;
        out[field as keyof RunUsage] = Math.round(Number(found) / unit);
        break;
      } catch {
        // not there: the next place, or no field
      }
    }
  }
  if (Object.keys(out).length === 0) return null;
  // No limit of its own ("max", or v1's huge number): the machine's memory.
  const machine = Math.round(machineBytes / 2 ** 20);
  out.memory_limit_mib = Math.min(out.memory_limit_mib ?? machine, machine);
  return parseRunUsage(out);
}

/** #1187: adds {@link readRunUsage} to the summary (private: /status and R2 only). */
export function addRunUsage(summary: RunSummary, usage: RunUsage | null): void {
  if (usage !== null) summary.timing = { ...summary.timing, usage };
}

/** #1037: the Worker's summary body cap (apps/api run-result.ts
 * `MAX_SUMMARY_BYTES`; a test pins them equal). A larger body is refused
 * whole (413/400), so the run would have no summary at all. */
export const RUN_SUMMARY_MAX_BYTES = 2048;

/**
 * #1037: the summary as posted — unchanged when it fits
 * {@link RUN_SUMMARY_MAX_BYTES}; otherwise the observation-only parts go
 * first, newest first: the #1037 timing fields, then the CLI timing, then
 * the gate's times, then the usage (#1187: it says when memory ran out).
 * Every other key (exit code, status, gate verdict, image code)
 * is never dropped. Does not change `summary`.
 */
export function fitRunSummary(
  summary: RunSummary,
  maxBytes: number = RUN_SUMMARY_MAX_BYTES,
): RunSummary {
  const fits = (s: RunSummary) => Buffer.byteLength(JSON.stringify(s), "utf8") <= maxBytes;
  if (fits(summary) || summary.timing === undefined) return summary;
  const { timing, ...rest } = summary;
  const cli = timing.cli;
  if (cli !== undefined) {
    const trimmed: CliTiming = { ...cli };
    for (const k of CLI_TIMING_FIELDS_1037) delete trimmed[k];
    const s1: RunSummary = { ...rest, timing: { ...timing, cli: trimmed } };
    if (fits(s1)) return s1;
  }
  if (timing.gate_stages_ms !== undefined) {
    const s2: RunSummary = {
      ...rest,
      timing: {
        gate_stages_ms: timing.gate_stages_ms,
        ...(timing.gate_vitest_workers !== undefined
          ? { gate_vitest_workers: timing.gate_vitest_workers }
          : {}),
        ...(timing.usage !== undefined ? { usage: timing.usage } : {}),
      },
    };
    if (fits(s2)) return s2;
  }
  if (timing.usage !== undefined) {
    const s3: RunSummary = { ...rest, timing: { usage: timing.usage } };
    if (fits(s3)) return s3;
  }
  return rest;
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
      body: JSON.stringify(fitRunSummary(summary)),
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

function runChild(argv: string[], env: Record<string, string>): Promise<number> {
  return new Promise((done) => {
    const child = spawn(process.execPath, argv, { stdio: "inherit", env });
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

/**
 * #918: starts T's fetch + restore for a run with `gate` (null without
 * one). Never rejects: when the gate module cannot be loaded or the start
 * throws, the gate falls back to fetching after the CLI (null).
 * #921: null too when the start switched the overlap off
 * (`PAPERPILOT_RUN_GATE_OVERLAP`, the sequential path); otherwise the
 * preparation waits GATE_PREPARATION_DELAY_MS (the CLI loads its model) and
 * runs tar / git at low priority.
 */
export async function beginTipPreparation(
  gate: { tip: string; tree: string } | null,
  workParent: string,
  load: () => Promise<
    Pick<typeof import("./containerGate.js"), "startTipPreparation" | "OVERLAPPED_PREPARATION">
  > = () => import("./containerGate.js"),
  write: (line: string) => void = (line) => process.stderr.write(line),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<TipPreparation | null> {
  if (gate === null) return null;
  if (!gateOverlapEnabled(env)) {
    write("container-run: the overlap is off for this run: T is fetched after the CLI\n");
    return null;
  }
  try {
    const { startTipPreparation, OVERLAPPED_PREPARATION } = await load();
    return startTipPreparation({ request: gate, workParent, ...OVERLAPPED_PREPARATION });
  } catch (e) {
    write(`container-run: T's fetch could not start alongside the CLI: ${(e as Error).message}\n`);
    return null;
  }
}

/**
 * #968: an ingest run (no theme CLI): the ingest gate, its outputs and the
 * summary. `request` "invalid" = the env named the ingest mode with bad ids
 * (no gate, `usage`).
 */
export async function runIngest(
  request: Exclude<ReturnType<typeof ingestGateRequest>, null>,
  deps: {
    url: string | null;
    workParent: string;
    appRoot?: string;
    fetchImpl?: typeof fetch;
    write?: (line: string) => void;
    /** #1027: the start body's code form (default: the tree form). */
    code?: GateCodeRequest;
    /** #1027 (review M1): the record digest this wrapper confirmed (image form only). */
    imageCode?: string | null;
    /** Tests: the gate itself (default: containerGate.ts runContainerIngestGate). */
    gate?: (
      opts: Parameters<typeof import("./containerGate.js").runContainerIngestGate>[0],
    ) => ReturnType<typeof import("./containerGate.js").runContainerIngestGate>;
  },
): Promise<number> {
  const write = deps.write ?? ((line: string) => process.stdout.write(line));
  const started = Date.now();
  const containerGate = await import("./containerGate.js");
  const g =
    request === "invalid"
      ? {
          verdict: null,
          summary: containerGate.gateVerdictSummary(
            null,
            0,
            "usage",
            undefined,
            undefined,
            "ingest",
          ),
          release: null,
        }
      : await (deps.gate ?? containerGate.runContainerIngestGate)({
          request,
          appRoot: deps.appRoot ?? REPO_ROOT,
          workParent: deps.workParent,
          // #895: the egress refuses the Pacer and every API host once T is restored.
          lockEgress: gateEgressLock(deps.url),
          ...(deps.code !== undefined ? { code: deps.code } : {}),
          ...(deps.code === "image" && deps.imageCode ? { imageCode: deps.imageCode } : {}),
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        });
  const exitCode = g.verdict === null ? 2 : 0;
  const summary: RunSummary = {
    schema: RUN_SUMMARY_SCHEMA,
    exitCode,
    status: null,
    nodes: null,
    edges: null,
    gate: null,
    duration: Math.max(0, Math.round(Date.now() - started)),
    gate_verdict: g.summary,
  };
  if (deps.imageCode !== undefined && deps.imageCode !== null) summary.image_code = deps.imageCode;
  addGateStages(summary, g.stages_ms, g.vitest_workers);
  write(`${RUN_GATE_LINE_PREFIX}${JSON.stringify(g.summary)}\n`);
  write(`${RUN_SUMMARY_LINE_PREFIX}${JSON.stringify(summary)}\n`);
  if (deps.url !== null) {
    if (g.release !== null) await uploadRelease(deps.url, g.release, deps.fetchImpl, write);
    if (g.verdict !== null) {
      const uploaded = await uploadOutputs(
        deps.url,
        [
          {
            name: RUN_OUTPUT_GATE_FILE,
            bytes: Buffer.from(`${JSON.stringify(g.verdict, null, 2)}\n`, "utf-8"),
          },
        ],
        deps.fetchImpl,
        write,
      );
      for (const u of uploaded)
        if (u.status !== 201)
          process.stderr.write(
            `container-run: output ${u.name} not stored (status ${u.status ?? "none"})\n`,
          );
    }
    const status = await postSummary(deps.url, summary, deps.fetchImpl);
    if (status !== 204)
      process.stderr.write(
        `container-run: run summary not recorded (status ${status ?? "none"})\n`,
      );
  }
  return exitCode;
}

/** #992: one stdout line per replay (counts, hex ids and the event time only). */
export const RUN_REPLAY_LINE_PREFIX = "PAPERPILOT_RUN_REPLAY ";

/**
 * #992: a replay run (no theme CLI): the replay gate, its outputs and the
 * summary — the same outputs as an ingest run, in the publish form.
 * `request` "invalid" = the env named the replay mode with bad ids (no gate,
 * `usage`).
 */
export async function runReplay(
  request: Exclude<ReturnType<typeof replayGateRequest>, null>,
  deps: {
    url: string | null;
    workParent: string;
    appRoot?: string;
    fetchImpl?: typeof fetch;
    write?: (line: string) => void;
    /** #1027: the start body's code form (default: the tree form). */
    code?: GateCodeRequest;
    /** #1027 (review M1): the record digest this wrapper confirmed (image form only). */
    imageCode?: string | null;
    /** Tests: the gate itself (default: containerGate.ts runContainerReplayGate). */
    gate?: (
      opts: Parameters<typeof import("./containerGate.js").runContainerReplayGate>[0],
    ) => ReturnType<typeof import("./containerGate.js").runContainerReplayGate>;
  },
): Promise<number> {
  const write = deps.write ?? ((line: string) => process.stdout.write(line));
  const started = Date.now();
  const containerGate = await import("./containerGate.js");
  const g =
    request === "invalid"
      ? {
          verdict: null,
          summary: containerGate.gateVerdictSummary(null, 0, "usage"),
          release: null,
          candidate: null,
          eventTime: null,
        }
      : await (deps.gate ?? containerGate.runContainerReplayGate)({
          request,
          appRoot: deps.appRoot ?? REPO_ROOT,
          workParent: deps.workParent,
          // #895: the egress refuses the Pacer and every API host once T and P are restored.
          lockEgress: gateEgressLock(deps.url),
          ...(deps.code !== undefined ? { code: deps.code } : {}),
          ...(deps.code === "image" && deps.imageCode ? { imageCode: deps.imageCode } : {}),
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        });
  const exitCode = g.verdict === null ? 2 : 0;
  const summary: RunSummary = {
    schema: RUN_SUMMARY_SCHEMA,
    exitCode,
    status: null,
    nodes: null,
    edges: null,
    gate: null,
    duration: Math.max(0, Math.round(Date.now() - started)),
    gate_verdict: g.summary,
  };
  if (deps.imageCode !== undefined && deps.imageCode !== null) summary.image_code = deps.imageCode;
  addGateStages(
    summary,
    "stages_ms" in g ? g.stages_ms : undefined,
    "vitest_workers" in g ? g.vitest_workers : undefined,
  );
  write(
    `${RUN_REPLAY_LINE_PREFIX}${JSON.stringify({
      promoted: request === "invalid" ? null : request.promoted,
      base: request === "invalid" ? null : request.tip,
      theme_files: g.candidate?.themeFiles.length ?? null,
      aggregates: g.candidate?.aggregates.length ?? null,
      event_time: g.eventTime,
      tree_is_p:
        request === "invalid" || g.verdict === null
          ? null
          : g.verdict.tree === request.promotedTree,
    })}\n`,
  );
  write(`${RUN_GATE_LINE_PREFIX}${JSON.stringify(g.summary)}\n`);
  write(`${RUN_SUMMARY_LINE_PREFIX}${JSON.stringify(summary)}\n`);
  if (deps.url !== null) {
    if (g.release !== null) await uploadRelease(deps.url, g.release, deps.fetchImpl, write);
    if (g.verdict !== null) {
      const uploaded = await uploadOutputs(
        deps.url,
        [
          {
            name: RUN_OUTPUT_GATE_FILE,
            bytes: Buffer.from(`${JSON.stringify(g.verdict, null, 2)}\n`, "utf-8"),
          },
        ],
        deps.fetchImpl,
        write,
      );
      for (const u of uploaded)
        if (u.status !== 201)
          process.stderr.write(
            `container-run: output ${u.name} not stored (status ${u.status ?? "none"})\n`,
          );
    }
    const status = await postSummary(deps.url, summary, deps.fetchImpl);
    if (status !== 204)
      process.stderr.write(
        `container-run: run summary not recorded (status ${status ?? "none"})\n`,
      );
  }
  return exitCode;
}

/**
 * #1044 (design 57 §19.6 PR-d): a verify run (no theme CLI): re-checks the
 * release of an earlier theme build that the DO pinned at the start
 * (containerGate.ts `runContainerVerifyGate`), then the same outputs as a
 * replay run — the release (marker added by the DO, never here), gate.json
 * and the summary. `request` "invalid" = the env named the verify mode with
 * a bad T or without the image form (no gate, `usage`).
 */
export async function runVerify(
  request: Exclude<ReturnType<typeof verifyGateRequest>, null>,
  deps: {
    url: string | null;
    workParent: string;
    appRoot?: string;
    fetchImpl?: typeof fetch;
    write?: (line: string) => void;
    code?: GateCodeRequest;
    imageCode?: string | null;
    /** Tests: the gate itself (default: containerGate.ts runContainerVerifyGate). */
    gate?: (
      opts: Parameters<typeof import("./containerGate.js").runContainerVerifyGate>[0],
    ) => ReturnType<typeof import("./containerGate.js").runContainerVerifyGate>;
    /** #1187 (tests): the Container's numbers. */
    usage?: () => RunUsage | null;
  },
): Promise<number> {
  const write = deps.write ?? ((line: string) => process.stdout.write(line));
  const started = Date.now();
  const containerGate = await import("./containerGate.js");
  const g =
    request === "invalid"
      ? {
          verdict: null,
          summary: containerGate.gateVerdictSummary(null, 0, "usage"),
          release: null,
          candidate: null,
          eventTime: null,
        }
      : await (deps.gate ?? containerGate.runContainerVerifyGate)({
          request,
          resultUrl: deps.url,
          appRoot: deps.appRoot ?? REPO_ROOT,
          workParent: deps.workParent,
          // #895: the egress refuses the Pacer and every API host once T and the candidate are in.
          lockEgress: gateEgressLock(deps.url),
          ...(deps.code !== undefined ? { code: deps.code } : {}),
          ...(deps.code === "image" && deps.imageCode ? { imageCode: deps.imageCode } : {}),
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        });
  const exitCode = g.verdict === null ? 2 : 0;
  const summary: RunSummary = {
    schema: RUN_SUMMARY_SCHEMA,
    exitCode,
    status: null,
    nodes: null,
    edges: null,
    gate: null,
    duration: Math.max(0, Math.round(Date.now() - started)),
    gate_verdict: g.summary,
  };
  if (deps.imageCode !== undefined && deps.imageCode !== null) summary.image_code = deps.imageCode;
  addGateStages(
    summary,
    "stages_ms" in g ? g.stages_ms : undefined,
    "vitest_workers" in g ? g.vitest_workers : undefined,
  );
  addRunUsage(summary, (deps.usage ?? readRunUsage)());
  write(
    `${RUN_VERIFY_LINE_PREFIX}${JSON.stringify({
      base: request === "invalid" ? null : request.tip,
      theme_files: g.candidate?.themeFiles.length ?? null,
      aggregates: g.candidate?.aggregates.length ?? null,
      event_time: g.eventTime,
      // #1044 (prefetch): only a prefetch run's line has these (wrapper clock).
      ...("wait" in g && g.wait !== undefined
        ? {
            prefetch: true,
            prefetch_ms: g.wait.prefetch_ms,
            polls: g.wait.polls,
            wait_ms: g.wait.wait_ms,
          }
        : {}),
    })}\n`,
  );
  write(`${RUN_GATE_LINE_PREFIX}${JSON.stringify(g.summary)}\n`);
  write(`${RUN_SUMMARY_LINE_PREFIX}${JSON.stringify(summary)}\n`);
  if (deps.url !== null) {
    if (g.release !== null)
      await uploadRelease(deps.url, g.release, deps.fetchImpl, write, {}, VERIFY_RELEASE_UPLOADS);
    if (g.verdict !== null) {
      const uploaded = await uploadOutputs(
        deps.url,
        [
          {
            name: RUN_OUTPUT_GATE_FILE,
            bytes: Buffer.from(`${JSON.stringify(g.verdict, null, 2)}\n`, "utf-8"),
          },
        ],
        deps.fetchImpl,
        write,
      );
      for (const u of uploaded)
        if (u.status !== 201)
          process.stderr.write(
            `container-run: output ${u.name} not stored (status ${u.status ?? "none"})\n`,
          );
    }
    const status = await postSummary(deps.url, summary, deps.fetchImpl);
    if (status !== 204)
      process.stderr.write(
        `container-run: run summary not recorded (status ${status ?? "none"})\n`,
      );
  }
  return exitCode;
}

// ------------------------------------------------------------ #1052: candidate

/** #1052: the candidate's file names (apps/api run-candidate.ts CANDIDATE_FILE_NAMES, pinned equal by a test). */
export const CANDIDATE_FILE_NAMES = [
  "lineage.json",
  "new-papers.json",
  "code-links.json",
  "feed.xml",
] as const;
/** #1052: one candidate file's cap (the served-file cap, 20 MiB). */
export const CANDIDATE_MAX_FILE_BYTES = 20 * 1024 * 1024;
const CANDIDATE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** #1052: what a candidate-mode wrapper uploads (apps/api run-candidate.ts parseCandidateDraft). */
export interface CandidateBundle {
  objects: Array<{ sha256: string; bytes: Buffer }>;
  draft: {
    schema: "pipeline-candidate-draft-v1";
    tip: string;
    slug: string;
    event_time: string;
    files: Record<string, string>;
  };
}

/** #1052: whole-second UTC ISO of `ms` (the gate's own event-time form). */
export function candidateEventTime(ms: number): string {
  return `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}Z`;
}

/**
 * #1052: the ungated candidate of a written lineage — exactly the files the
 * publish-form gate would have taken (containerGate.ts `gateCandidate`): the
 * lineage as `data/published/themes/<slug>/lineage.json` and each side file
 * next to it that is a regular file. Null (said on stderr) when there is no
 * lineage, the slug is malformed or a file is too large: no candidate.
 */
export function buildCandidateBundle(
  writtenLineage: string | null,
  slug: string | null,
  tip: string,
  eventTime: string,
  warn: (line: string) => void = (line) => process.stderr.write(line),
): CandidateBundle | null {
  if (writtenLineage === null || slug === null || !CANDIDATE_SLUG_RE.test(slug)) {
    warn("container-run: no candidate: the theme CLI wrote no lineage\n");
    return null;
  }
  const dir = `data/published/themes/${slug}`;
  const read = (path: string): Buffer | null => {
    try {
      const st = lstatSync(path);
      if (!st.isFile() || st.size > CANDIDATE_MAX_FILE_BYTES) return null;
      return readFileSync(path);
    } catch {
      return null;
    }
  };
  const lineage = read(writtenLineage);
  if (lineage === null) {
    warn("container-run: no candidate: the written lineage is not a readable file\n");
    return null;
  }
  const byPath = new Map<string, Buffer>([[`${dir}/lineage.json`, lineage]]);
  const from = dirname(resolve(writtenLineage));
  for (const name of CANDIDATE_FILE_NAMES) {
    if (name === "lineage.json" || name === basename(writtenLineage)) continue;
    const p = join(from, name);
    if (!existsSync(p)) continue;
    const bytes = read(p);
    if (bytes === null) {
      warn(`container-run: no candidate: ${name} is not a readable file within the cap\n`);
      return null;
    }
    byPath.set(`${dir}/${name}`, bytes);
  }
  const files: Record<string, string> = {};
  const objects = new Map<string, Buffer>();
  for (const path of [...byPath.keys()].sort()) {
    const bytes = byPath.get(path)!;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    files[path] = sha256;
    objects.set(sha256, bytes);
  }
  return {
    objects: [...objects].map(([sha256, bytes]) => ({ sha256, bytes })),
    draft: { schema: "pipeline-candidate-draft-v1", tip, slug, event_time: eventTime, files },
  };
}

/**
 * #1052: uploads the ungated candidate (every object, then the draft) —
 * only on an x64-vnni Container (#947: the CLI computed embeddings; the DO
 * refuses any other kernel too). Prints one line with the counts.
 */
export async function uploadCandidate(
  resultUrlText: string,
  bundle: CandidateBundle,
  kernel: RunInt8Kernel | null,
  fetchImpl: typeof fetch = fetch,
  write: (line: string) => void = (line) => process.stdout.write(line),
  putOpts: Parameters<typeof putOutput>[3] = {},
): Promise<{ objects: number; stored: number; draft: number | null; refused?: string }> {
  if (kernel !== "x64-vnni") {
    const line = {
      objects: bundle.objects.length,
      stored: 0,
      draft: null,
      refused: `int8_kernel_${kernel ?? "unreported"}`,
    };
    write(`${RUN_CANDIDATE_LINE_PREFIX}${JSON.stringify(line)}\n`);
    return line;
  }
  let stored = 0;
  for (const o of bundle.objects) {
    const r = await putOutput(
      new URL(`${RUN_CANDIDATE_OBJECT_PREFIX}${o.sha256}`, resultUrlText).toString(),
      { name: `candidate/${o.sha256.slice(0, 12)}`, bytes: o.bytes },
      fetchImpl,
      putOpts,
    );
    if (r.status === 201) stored++;
    else
      process.stderr.write(
        `container-run: candidate object ${o.sha256.slice(0, 12)} not stored (status ${r.status ?? "none"}${r.error ? ` ${r.error}` : ""})\n`,
      );
  }
  const draft = await putOutput(
    new URL(RUN_CANDIDATE_DRAFT_PATH, resultUrlText).toString(),
    { name: "candidate-draft", bytes: Buffer.from(JSON.stringify(bundle.draft), "utf-8") },
    fetchImpl,
    putOpts,
  );
  const line = { objects: bundle.objects.length, stored, draft: draft.status };
  write(`${RUN_CANDIDATE_LINE_PREFIX}${JSON.stringify(line)}\n`);
  return line;
}

/** #1027 (review M1): the code report path prefix (containerGateEnv.ts, pinned with the Worker's run-code.ts). */
export { RUN_CODE_PATH_PREFIX } from "./containerGateEnv.js";
/** #1027: one stdout line of an image-form wrapper (the record digest it confirms). */
export const RUN_GATE_CODE_LINE_PREFIX = "PAPERPILOT_RUN_GATE_CODE ";

/**
 * #1027 (review M1): the gate's code form for this wrapper. `code` is the ONE
 * value the gate runs with — main passes it to runContainerGate / runIngest /
 * runReplay unchanged — and only when it is `image` does this wrapper confirm
 * the form: it reads its image's code record (`containerGateCode.ts`, loaded
 * for the image form only) and POSTs `/v1/code/<sha256 of the record file>`
 * (no body) before it spawns anything or fetches T, and `imageCode` (the
 * same digest) goes in its summary. The pipeline DO writes a `gate_code:
 * image` release only with both (run-code.ts). No record: no report and no
 * digest (the gate itself refuses, `code_drift`); a failed report is said on
 * stderr and the run goes on (its release is then `gate_code_unconfirmed`);
 * the POST is retried once with the same digest after a network failure or a
 * 5xx (#1032), never after a 4xx.
 * The tree form (and `invalid`) reports nothing and prints nothing.
 */
export async function prepareGateCode(
  env: Readonly<Record<string, string | undefined>>,
  resultUrlText: string | null,
  deps: {
    appRoot?: string;
    /** Tests: the record reader (default: containerGateCode.ts readImageCode). */
    read?: (appRoot: string) => { sha256: string };
    fetchImpl?: typeof fetch;
    write?: (line: string) => void;
    warn?: (line: string) => void;
  } = {},
): Promise<{ code: GateCodeRequest; imageCode: string | null }> {
  const code = gateCodeRequest(env);
  if (code !== "image") return { code, imageCode: null };
  const write = deps.write ?? ((line: string) => process.stdout.write(line));
  const warn = deps.warn ?? ((line: string) => process.stderr.write(line));
  let digest: string;
  try {
    const read = deps.read ?? (await import("./containerGateCode.js")).readImageCode;
    digest = read(deps.appRoot ?? REPO_ROOT).sha256;
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("bad digest");
  } catch (e) {
    warn(
      `container-run: the image form has no valid code record (${String((e as Error).message ?? e).slice(0, 200)}): nothing is confirmed, the gate refuses (code_drift)\n`,
    );
    return { code, imageCode: null };
  }
  write(`${RUN_GATE_CODE_LINE_PREFIX}${JSON.stringify({ code, record_sha256: digest })}\n`);
  if (resultUrlText !== null) {
    const target = new URL(`${RUN_CODE_PATH_PREFIX}${digest}`, resultUrlText).toString();
    // #1032: ONE retry with the same digest, only after a network failure (no
    // answer) or a 5xx; a 4xx is the DO's refusal and is final. The DO answers
    // the same digest twice with ok (run-code.ts), so a lost answer is safe.
    let status: number | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
      status = null;
      try {
        const res = await (deps.fetchImpl ?? fetch)(target, {
          method: "POST",
          redirect: "manual",
          signal: controller.signal,
        });
        await res.body?.cancel();
        status = res.status;
      } catch {
        status = null;
      } finally {
        clearTimeout(timer);
      }
      if (status !== null && status < 500) break;
    }
    if (status !== 204)
      warn(`container-run: image code report not recorded (status ${status ?? "none"})\n`);
  }
  return { code, imageCode: digest };
}

/**
 * #1015 3: the exit code of a theme build stopped for its int8 kernel. Its
 * own value: 2-7 are the theme CLI's, 8 is `EXIT_PACER_FATAL`.
 */
export const EXIT_KERNEL_STOP = 9;

/**
 * #1015 3: whether a theme build ends before it generates anything: a start
 * with `gate` (publish or candidate form; without it there is no release) on
 * a kernel {@link releaseKernelRefusal} refuses. main asks only with a result
 * URL (a local run uploads nothing and goes on) and after the ingest /
 * verify / replay branches (they compute no embeddings), so exactly the runs
 * whose upload would be refused at the end stop.
 */
export function kernelStop(
  env: Readonly<Record<string, string | undefined>>,
  kernel: RunInt8Kernel,
): boolean {
  return gateRequest(env) !== null && releaseKernelRefusal(kernel) !== null;
}

/**
 * #1015 3: a stopped theme build's summary, in the shapes the Worker already
 * takes: the exit code says why, the run record has the kernel. The publish
 * form's verdict is the gate's own answer for a build that wrote nothing
 * (`no_output`); a candidate run never has one (#1052).
 */
async function postKernelStop(
  url: string,
  kernel: RunInt8Kernel,
  candidate: boolean,
  imageCode: string | null,
): Promise<number> {
  process.stderr.write(
    `container-run: stopped: int8 kernel ${kernel} is not x64-vnni (#947); nothing was generated\n`,
  );
  const summary = buildRunSummary({ exitCode: EXIT_KERNEL_STOP, durationMs: 0, result: null });
  if (!candidate) {
    const { gateVerdictSummary } = await import("./containerGate.js");
    summary.gate_verdict = gateVerdictSummary(null, 0, "no_output");
  }
  if (imageCode !== null) summary.image_code = imageCode;
  process.stdout.write(`${RUN_SUMMARY_LINE_PREFIX}${JSON.stringify(summary)}\n`);
  const status = await postSummary(url, summary);
  if (status !== 204)
    process.stderr.write(`container-run: run summary not recorded (status ${status ?? "none"})\n`);
  return EXIT_KERNEL_STOP;
}

/** #1027 U1: what main runs (tests replace the gates, the CLI and T's preparation). */
export interface MainDeps {
  env?: Readonly<Record<string, string | undefined>>;
  appRoot?: string;
  ingest?: typeof runIngest;
  replay?: typeof runReplay;
  /** #1044 */
  verify?: typeof runVerify;
  gate?: (
    opts: Parameters<typeof import("./containerGate.js").runContainerGate>[0],
  ) => ReturnType<typeof import("./containerGate.js").runContainerGate>;
  child?: (argv: string[], env: Record<string, string>) => Promise<number>;
  prepare?: (
    gate: { tip: string; tree: string } | null,
    workParent: string,
  ) => Promise<TipPreparation | null>;
  /** #1052 (tests): this machine's int8 kernel (default: localKernel()). */
  kernel?: () => { kernel: string | null; cpu: string };
  /** #1187 (tests): the Container's numbers (a theme build's; runVerify has its own). */
  usage?: () => RunUsage | null;
}

export async function main(argv: readonly string[], deps: MainDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const appRoot = deps.appRoot ?? REPO_ROOT;
  const url = resultUrl(env);
  // #947: before any child process, restore or gate (run-kernel.ts records it).
  const { kernel } =
    deps.kernel === undefined
      ? await reportKernelAtStartup(url)
      : await reportKernelAtStartup(url, { kernel: deps.kernel });
  // #1027 (review M1): the gate's code form — the one value every gate below
  // runs with, confirmed to the DO (image form only) before anything runs.
  const { code, imageCode } = await prepareGateCode(env, url, { appRoot });
  const dir = mkdtempSync(join(tmpdir(), "paperpilot-run-"));
  // #968: an ingest run gates T itself; no theme CLI runs (its args are ignored).
  const ingest = ingestGateRequest(env);
  if (ingest !== null) {
    try {
      return await (deps.ingest ?? runIngest)(ingest, {
        url,
        workParent: dir,
        appRoot,
        code,
        imageCode,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  // #1044: a verify run re-checks an earlier theme build's release; no theme CLI.
  const verify = verifyGateRequest(env);
  if (verify !== null) {
    try {
      return await (deps.verify ?? runVerify)(verify, {
        url,
        workParent: dir,
        appRoot,
        code,
        imageCode,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  // #992: a replay run gates GitHub's P on T = P^; no theme CLI runs either.
  const replay = replayGateRequest(env);
  if (replay !== null) {
    try {
      return await (deps.replay ?? runReplay)(replay, {
        url,
        workParent: dir,
        appRoot,
        code,
        imageCode,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  // #1015 3: a theme build #947 would refuse at the end stops here, before
  // the restore, the CLI (every upstream request), T and the gate.
  if (url !== null && kernelStop(env, kernel)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return postKernelStop(url, kernel, candidateGateRequest(env) !== null, imageCode);
  }
  const resultPath = join(dir, "result.json");
  // #849: a snapshot replay restores the archive first.
  const sha = snapshotSha(env);
  let replayDir: string | null = null;
  let restoreMs: number | null | undefined;
  let restoreFailed = false;
  if (sha !== null) {
    try {
      if (url === null) throw new Error(`${RUN_RESULT_URL_ENV} is not set`);
      const r = await restoreSnapshot(url, sha, dir);
      replayDir = r.dir;
      restoreMs = r.ms;
      process.stdout.write(
        `PAPERPILOT_RUN_RESTORE ${JSON.stringify({ ms: r.ms, files: r.files, bytes: r.bytes })}\n`,
      );
    } catch (e) {
      restoreMs = null;
      restoreFailed = true;
      process.stderr.write(`container-run: snapshot restore failed: ${(e as Error).message}\n`);
    }
  }
  const started = Date.now();
  const tracePath = replayDir !== null ? join(dir, EMBEDDING_TRACE_FILE) : null;
  const child = restoreFailed
    ? Promise.resolve(2)
    : (deps.child ?? runChild)(themeCliArgv(resultPath, argv), childEnv(env, replayDir, tracePath));
  // #1052: a candidate-mode A (paired with V) never gates: no T, no gate, no
  // release, no gate.json — its paired V's verdict is the only one.
  const candidateReq = candidateGateRequest(env);
  // #884: the Container gate on the written theme (a start with `gate` only).
  const gate = candidateReq !== null ? null : gateRequest(env);
  // #918: T's fetch + restore run while the CLI does (they need T only).
  const preparation = (
    deps.prepare ??
    ((g: { tip: string; tree: string } | null, w: string) =>
      beginTipPreparation(g, w, undefined, undefined, env))
  )(restoreFailed ? null : gate, dir);
  const exitCode = await child;
  const durationMs = Date.now() - started;
  // #1052: the candidate's event time = the CLI's end (whole seconds).
  const candidateEvent = candidateEventTime(Date.now());
  if (replayDir !== null) rmSync(replayDir, { recursive: true, force: true });
  // #860: the Container's own numbers for every vector the replay used.
  const measured =
    tracePath !== null
      ? await driftAfterReplay(tracePath, { modelCacheDir: replayModelCacheDir(appRoot) })
      : undefined;
  const embeddingDrift = measured?.embeddingDrift;
  const batchSensitivity = measured?.batchSensitivity;
  if (measured !== undefined) {
    process.stdout.write(`${RUN_EMBEDDING_DRIFT_LINE_PREFIX}${JSON.stringify(embeddingDrift)}\n`);
    process.stdout.write(
      `${RUN_BATCH_SENSITIVITY_LINE_PREFIX}${JSON.stringify(batchSensitivity)}\n`,
    );
  }
  const result = restoreFailed ? null : readResult(resultPath);
  const summary = buildRunSummary({
    exitCode,
    durationMs,
    result,
    ...(restoreMs !== undefined ? { restoreMs } : {}),
    ...(measured !== undefined ? { embeddingDrift: embeddingDrift ?? null } : {}),
    ...(measured !== undefined ? { batchSensitivity: batchSensitivity ?? null } : {}),
  });
  let gateFile: OutputFile | null = null;
  let release: ReleaseBundle | null = null;
  if (gate !== null) {
    const written = writtenPath(result);
    // Loaded only here: release/gate is not needed by a run without `gate`.
    const gateFn = deps.gate ?? (await import("./containerGate.js")).runContainerGate;
    const g = await gateFn({
      request: gate,
      writtenLineage: written === null ? null : resolve(written),
      slug: writtenSlug(result),
      appRoot,
      workParent: dir,
      // #918: started with the CLI; consumed (or aborted) by the gate.
      preparation: await preparation,
      // #895: the egress refuses the Pacer and every API host from here on.
      lockEgress: gateEgressLock(url),
      // #1027: the start body's code form (default: the tree form).
      code,
      ...(code === "image" && imageCode !== null ? { imageCode } : {}),
    });
    summary.gate_verdict = g.summary;
    addGateStages(summary, g.stages_ms, g.vitest_workers);
    release = g.release;
    process.stdout.write(`${RUN_GATE_LINE_PREFIX}${JSON.stringify(g.summary)}\n`);
    if (g.verdict !== null) {
      gateFile = {
        name: RUN_OUTPUT_GATE_FILE,
        bytes: Buffer.from(`${JSON.stringify(g.verdict, null, 2)}\n`, "utf-8"),
      };
    }
  }
  // #1052: the ungated candidate of a candidate-mode run (exit 0 only).
  let candidate: CandidateBundle | null = null;
  if (candidateReq !== null && candidateReq !== "invalid" && exitCode === 0 && !restoreFailed) {
    const written = writtenPath(result);
    candidate = buildCandidateBundle(
      written === null ? null : resolve(written),
      writtenSlug(result),
      candidateReq.tip,
      candidateEvent,
    );
  } else if (candidateReq === "invalid")
    process.stderr.write("container-run: candidate mode with a malformed T: no candidate\n");
  // #1027 (review M1): the digest this wrapper confirmed (image form only).
  if (imageCode !== null) summary.image_code = imageCode;
  addRunUsage(summary, (deps.usage ?? readRunUsage)());
  process.stdout.write(`${RUN_SUMMARY_LINE_PREFIX}${JSON.stringify(summary)}\n`);
  if (url !== null) {
    // #1052: the candidate's objects and draft before the summary (the DO
    // writes the ungated candidate after it, from them).
    if (candidate !== null) await uploadCandidate(url, candidate, kernel);
    // #890: a passing verdict's release objects and draft first (the
    // Worker writes the release manifest after the summary, from them).
    // #947: only on an x64-vnni Container (a theme build computed embeddings).
    if (release !== null) await uploadThemeBuildRelease(url, release, kernel);
    // #845: the output tree first (the run must still be running for the
    // Worker to accept it), then the summary (which writes the manifest).
    const outputs = collectOutputs(resultPath, result);
    if (gateFile !== null) outputs.push(gateFile);
    const uploaded = await uploadOutputs(url, outputs);
    for (const u of uploaded)
      if (u.status !== 201)
        process.stderr.write(
          `container-run: output ${u.name} not stored (status ${u.status ?? "none"})\n`,
        );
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
