/**
 * design 57 §5.6・§12 PR8e-3b (#964, stage 3): a GitHub writer's ingest
 * shadow. Run by the `ingest-shadow` job of `regen-themes`, `theme-feeds`
 * and `collect-weekly` AFTER their commit reached develop, only when the
 * repo variable `PAPERPILOT_INGEST_SHADOW` is exactly `on` (default off):
 *
 *   tsx apps/pipeline/src/release/ingestShadowCli.ts --source <writer> --commit <sha>
 *
 * It describes the commit with numbers and hex only — the served blobs
 * digest (`servedFilesDigestText` over {path: git blob id} of P at the
 * commit) and the three aggregates rebuilt from the commit's own tree at its
 * `as_of` by the Publisher's code (`measureCommit`, code `current`: the
 * checkout IS the commit) — and posts it to the Publisher's ingest endpoint
 * with the ingest token (env `PAPERPILOT_INGEST_TOKEN`, never an argument,
 * never printed). The Worker reads the commit itself and records the match
 * (apps/api src/publisher/ingest-shadow.ts).
 *
 * Read-only on the repository; nothing it does can change what the writer
 * published (the job runs after the commit, the release never waits for
 * it, and it has `contents: read` only). Exit 0 when the Publisher recorded
 * the notice, 1 otherwise (the job is `continue-on-error`), 2 on usage.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  INGEST_SHADOW_ROUTE,
  INGEST_SHADOW_SCHEMA,
  INGEST_SHADOW_SOURCES,
} from "@paperpilot/core/publisher-app";
import { isServedRepoPath, servedFilesDigestText } from "@paperpilot/core/served-paths";
import { CliUsageError, parseArgs as parseFlags } from "../shared/cli/argparse.js";
import { isMain } from "../shared/cli/isMain.js";
import { type CommitRepro, type FileVerdict, measureCommit } from "./version/aggregateRepro.js";

/** The production Worker (fixed: the token is never sent anywhere else). */
export const INGEST_ENDPOINT = `https://paperpilot-themes.puuptdbkh082.workers.dev${INGEST_SHADOW_ROUTE}`;
export const INGEST_TIMEOUT_MS = 30_000;

const SHA1_RE = /^[0-9a-f]{40}$/;
const RUN_ID_RE = /^[0-9]{1,20}$/;

/** #966 item 6: `_quality.json` is rebuilt at its own committed `generated_at`. */
export type MeasureFn = (o: {
  repo: string;
  sha: string;
  code: "current";
  pinQualityToCommitted: true;
}) => CommitRepro;

export type IngestSource = (typeof INGEST_SHADOW_SOURCES)[number];

export interface IngestNotice {
  schema: typeof INGEST_SHADOW_SCHEMA;
  source: IngestSource;
  run_id: string;
  run_attempt: number;
  commit: string;
  served_blobs_sha256: string;
  served_files: number;
  as_of: string | null;
  aggregates: Record<string, FileVerdict> | null;
  error: string | null;
}

/** P's files at `commit` → git blob id (`git ls-tree -r -z`, blobs only). */
export function servedBlobs(repo: string, commit: string): Record<string, string> {
  const out = execFileSync("git", ["ls-tree", "-r", "-z", commit, "--", "data/published"], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const blobs: Record<string, string> = {};
  for (const entry of out.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [, type, sha] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    if (type === "blob" && sha && isServedRepoPath(path)) blobs[path] = sha;
  }
  return blobs;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The notice for `commit` (never throws on a failed rebuild: that is `error`). */
export function buildIngestNotice(options: {
  repo: string;
  commit: string;
  source: IngestSource;
  runId: string;
  runAttempt: number;
  measure?: MeasureFn;
}): IngestNotice {
  const { repo, commit } = options;
  const blobs = servedBlobs(repo, commit);
  const measure = options.measure ?? ((o) => measureCommit(o));
  const r = measure({ repo, sha: commit, code: "current", pinQualityToCommitted: true });
  const failed = r.error !== undefined || Object.keys(r.files).length === 0;
  return {
    schema: INGEST_SHADOW_SCHEMA,
    source: options.source,
    run_id: options.runId,
    run_attempt: options.runAttempt,
    commit,
    served_blobs_sha256: sha256Hex(servedFilesDigestText(blobs)),
    served_files: Object.keys(blobs).length,
    as_of: r.as_of,
    aggregates: failed ? null : r.files,
    // A short code only (the free-text error may quote paths or output).
    error: failed ? (r.as_of === null ? "no_as_of" : "rebuild_failed") : null,
  };
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export async function postIngestNotice(
  notice: IngestNotice,
  token: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs = INGEST_TIMEOUT_MS,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetchImpl(INGEST_ENDPOINT, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(notice),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  let body: Record<string, unknown> = {};
  try {
    const parsed = (await res.json()) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      body = parsed as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: res.status, body };
}

/** One line of known fields only (the answer is never echoed whole). */
function summaryLine(status: number, body: Record<string, unknown>): string {
  const keep = ["ok", "error", "recorded", "duplicate", "match", "tree_match", "rebuild_match"];
  const parts = keep
    .filter((k) => k in body)
    .map((k) => {
      const v = body[k];
      const s = typeof v === "string" ? v.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64) : String(v);
      return `${k}=${s}`;
    });
  return `ingest shadow: HTTP ${status} ${parts.join(" ")}`.trim();
}

export async function runIngestShadowCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: {
    repo?: string;
    fetch?: FetchLike;
    measure?: MeasureFn;
    write?: (line: string) => void;
  } = {},
): Promise<number> {
  const write = deps.write ?? ((l: string) => process.stdout.write(`${l}\n`));
  let parsed: Record<string, unknown>;
  try {
    parsed = parseFlags(argv, { source: { type: "string" }, commit: { type: "string" } });
  } catch (e) {
    if (e instanceof CliUsageError) {
      write(`error: ${e.message}`);
      return 2;
    }
    throw e;
  }
  const source = parsed.source;
  const commit = parsed.commit;
  if (
    typeof source !== "string" ||
    !(INGEST_SHADOW_SOURCES as readonly string[]).includes(source)
  ) {
    write(`error: --source must be one of ${INGEST_SHADOW_SOURCES.join(", ")}`);
    return 2;
  }
  if (typeof commit !== "string" || !SHA1_RE.test(commit)) {
    write("error: --commit must be a 40-hex sha");
    return 2;
  }
  const runId = env.GITHUB_RUN_ID ?? "";
  const runAttempt = Number(env.GITHUB_RUN_ATTEMPT ?? "");
  if (!RUN_ID_RE.test(runId) || !Number.isInteger(runAttempt) || runAttempt < 1) {
    write("error: GITHUB_RUN_ID / GITHUB_RUN_ATTEMPT are not set");
    return 2;
  }
  const token = env.PAPERPILOT_INGEST_TOKEN ?? "";
  if (!/^[\x21-\x7e]{16,512}$/.test(token)) {
    write("error: PAPERPILOT_INGEST_TOKEN is not set (or not a bearer token)");
    return 1;
  }
  const repo = deps.repo ?? process.cwd();
  let notice: IngestNotice;
  try {
    notice = buildIngestNotice({
      repo,
      commit,
      source: source as IngestSource,
      runId,
      runAttempt,
      ...(deps.measure ? { measure: deps.measure } : {}),
    });
  } catch {
    write("error: could not read the commit (is it checked out?)");
    return 1;
  }
  write(
    `ingest shadow: ${source} ${commit.slice(0, 12)} served_files=${notice.served_files} ` +
      `aggregates=${notice.aggregates ? Object.values(notice.aggregates).join(",") : notice.error}`,
  );
  try {
    const { status, body } = await postIngestNotice(notice, token, deps.fetch ?? fetch);
    write(summaryLine(status, body));
    return status === 200 && body.ok === true ? 0 : 1;
  } catch (e) {
    write(`ingest shadow: request failed (${(e as Error).name})`);
    return 1;
  }
}

if (isMain(import.meta.url)) {
  runIngestShadowCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
