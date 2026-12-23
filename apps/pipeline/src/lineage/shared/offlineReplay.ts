/**
 * #758 (design 56 §4.1 stage 2, acceptance (1); design 54 §3.10): offline
 * capture and replay for the theme-lineage CLI.
 *
 * Stage 2 compares the GitHub runner with the Cloudflare Container byte for
 * byte. Live APIs answer differently from minute to minute, so both sides
 * replay one frozen snapshot instead:
 *
 *   PAPERPILOT_OFFLINE_CAPTURE=<dir>  a normal (networked) run that also
 *       freezes (a) the lineage cache as it was BEFORE the run
 *       (`<dir>/cache`, without `models/`), (b) every HTTP answer the run
 *       received, in request order per request (`<dir>/http`), and (c) the
 *       run's wall clock and which credentials were present
 *       (`<dir>/manifest.json`, presence flags only, never values).
 *   PAPERPILOT_OFFLINE_REPLAY=<dir>   the same build with NO network: every
 *       `fetch` (S2, OpenAlex, arXiv HTML, Crossref, DBLP, GitHub, LLMs) is
 *       answered from the snapshot only; a request the snapshot does not hold
 *       rejects, is reported with its method and URL, and fails the run
 *       (exit {@link EXIT_OFFLINE_MISS}) even when a fallback path would have
 *       hidden it. The cache is a private temp copy of `<dir>/cache`, so the
 *       repository's own cache is never read or written.
 *
 * Hardening (#758 follow-up of the PR1 review):
 *  - after a replay's `finish()` every `fetch` stays refused (a late
 *    prefetch can never reach the real network); `releaseNetwork()` hands
 *    the real fetch back (tests, embedding callers);
 *  - an embedding model that cannot be read during a replay is a failure
 *    (exit 7), not a silent fall back to the term rule
 *    ({@link failClosedEmbedder});
 *  - the manifest records the run: normalised argv, the behaviour flags
 *    (`PAPERPILOT_*` minus credentials, see {@link behaviourFlags}), the git
 *    SHA and the capture's exit code. A replay whose argv or flags differ is
 *    refused (exit 2) unless `PAPERPILOT_OFFLINE_ALLOW_MISMATCH=1`, which
 *    only warns; a different git SHA always only warns (replaying a snapshot
 *    on newer code is a legitimate check);
 *  - credential query parameters are recognised by name pattern
 *    ({@link isSecretParamName}), not a fixed list;
 *  - a capture scans everything it wrote (index, decompressed bodies,
 *    cache copy) for the credential VALUES of the run and, when one is
 *    found, leaves the snapshot incomplete (a replay refuses it) and exits 7;
 *    the error names the variable (or query parameter), never the value;
 *  - (#763 review) a capture whose embedding model cannot be used is also
 *    left incomplete with exit 7 (`model_unavailable` in the manifest): its
 *    output came from the term-rule fallback, so a replay of it could not
 *    be compared with a normal build;
 *  - (#763 review) the behaviour flags include `PAPERPILOT_*` set only in
 *    the CLI's `.env` file (`fileEnv`), merged under `process.env` as
 *    `loadEnv` does;
 *  - anything that uploads or ships a snapshot (an Actions artifact, R2)
 *    must refuse it unless `manifest.json` says `complete: true`
 *    ({@link assertSnapshotComplete}; design 56 §4.1).
 *
 * With neither variable set nothing here runs: `globalThis.fetch`, the deps
 * and the exit code are exactly as before (tests pin this).
 *
 * The seam is `globalThis.fetch`, the one every CLI request goes through
 * (directly or via an injected `fetchImpl` wrapping it) — the same seam the
 * system tests' `fixtureFetch.ts` uses. Requests are keyed by method, URL
 * with credential/contact query values redacted, and a sha256 of the body;
 * headers are not part of the key (they carry the API keys), so a replay
 * needs no credentials and a snapshot holds none.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  TOPIC_EMBEDDING_CACHE_NAMESPACE,
  TOPIC_EMBEDDING_DIMS,
  TOPIC_EMBEDDING_MODEL,
} from "../theme/topicEmbedding.js";

export const OFFLINE_CAPTURE_ENV = "PAPERPILOT_OFFLINE_CAPTURE";
export const OFFLINE_REPLAY_ENV = "PAPERPILOT_OFFLINE_REPLAY";
/** Exit code of a replay that asked for something the snapshot lacks. */
export const EXIT_OFFLINE_MISS = 7;
export const SNAPSHOT_SCHEMA = "paperpilot-offline-snapshot-v1";

/** Credential / contact variables whose PRESENCE changes request paths
 * (keyed vs keyless pacing, which LLM provider is built, mailto). A replay
 * reproduces presence with a placeholder; values are never stored. */
export const OFFLINE_CREDENTIAL_ENVS = [
  "PAPERPILOT_S2_API_KEY",
  "PAPERPILOT_OPENALEX_API_KEY",
  "OPENALEX_API_KEY",
  "PAPERPILOT_OPENALEX_EMAIL",
  "PAPERPILOT_CONTACT_EMAIL",
  "PAPERPILOT_GITHUB_TOKEN",
  "PAPERPILOT_GROQ_API_KEY",
  "GROQ_API_KEY",
  "PAPERPILOT_GEMINI_API_KEY",
  "GEMINI_API_KEY",
  "PAPERPILOT_CLAUDE_API_KEY",
] as const;
export const OFFLINE_PLACEHOLDER = "offline-replay-placeholder";

/** The global pacer (#742) only times requests; it is never frozen and is
 * switched off in a replay. */
const PACER_ENVS = ["PAPERPILOT_PACER_URL", "PAPERPILOT_PACER_TOKEN"] as const;

/** `PAPERPILOT_OFFLINE_ALLOW_MISMATCH=1`: replay even when argv or the
 * behaviour flags differ from the capture's (warn instead of refuse). */
export const OFFLINE_ALLOW_MISMATCH_ENV = "PAPERPILOT_OFFLINE_ALLOW_MISMATCH";

/** Query parameter names whose values are credentials or contact data:
 * `key`, `api_key`, `apiKey`, `access_token`, `client_secret`, `sig`,
 * `password`, `mailto`, `email`, … (case-insensitive). */
const SECRET_PARAM_RE =
  /(^|[_.-])(key|apikey|token|secret|password|passwd|pwd|auth|authorization|signature|sig|credential|credentials|session|sessionid)$|^(mailto|e-?mail|apikey|accesskey|accesstoken)$/i;

export function isSecretParamName(name: string): boolean {
  return SECRET_PARAM_RE.test(name) || /(key|token|secret)$/i.test(name.replace(/[^A-Za-z]/g, ""));
}

/** Env names that never count as behaviour flags: credentials/contact (by
 * name), the offline switches themselves, the global pacer (off in a
 * replay), the image revision (recorded as `git_sha`) and the system-test
 * fetch harness. */
const FLAG_SECRET_NAME_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|EMAIL|MAILTO|CREDENTIAL)/i;
// #816: PAPERPILOT_EGRESS_* is the Container's egress wiring (the Pacer
// reservation header), set only there — a runner capture replayed in the
// Container must not count it as a behaviour difference.
// #849: PAPERPILOT_RUN_* is the Container run wrapper's own channel (result
// URL, snapshot sha256), never a behaviour switch of the build.
const FLAG_EXCLUDED_PREFIXES = [
  "PAPERPILOT_OFFLINE_",
  "PAPERPILOT_PACER_",
  "PAPERPILOT_FIXTURE_",
  "PAPERPILOT_EGRESS_",
  "PAPERPILOT_RUN_",
];
const FLAG_EXCLUDED = new Set(["PAPERPILOT_IMAGE_REVISION"]);
/** Behaviour switches the lineage code reads without the prefix. */
const EXTRA_BEHAVIOUR_ENVS = ["R2_9_CACHE"] as const;

/** The behaviour flags of `env`: every `PAPERPILOT_*` variable (plus
 * {@link EXTRA_BEHAVIOUR_ENVS}) that is set and not excluded above, e.g.
 * `PAPERPILOT_LINEAGE_LLM`, `PAPERPILOT_*_PREFETCH`, `PAPERPILOT_S2_RELATIONS`,
 * `PAPERPILOT_S2_READAHEAD`. Values are recorded (they are switches, never
 * credentials: any name that looks like one is excluded). */
export function behaviourFlags(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(env).sort()) {
    const extra = (EXTRA_BEHAVIOUR_ENVS as readonly string[]).includes(name);
    if (!extra && !name.startsWith("PAPERPILOT_")) continue;
    if (FLAG_EXCLUDED.has(name) || FLAG_SECRET_NAME_RE.test(name)) continue;
    if (FLAG_EXCLUDED_PREFIXES.some((p) => name.startsWith(p))) continue;
    if ((OFFLINE_CREDENTIAL_ENVS as readonly string[]).includes(name)) continue;
    const value = (env[name] ?? "").trim();
    if (value !== "") out[name] = value;
  }
  return out;
}

/** The code version: the image's `PAPERPILOT_IMAGE_REVISION`, else
 * `GITHUB_SHA`, else `git rev-parse HEAD` in `repoRoot`; `null` if unknown. */
export function resolveGitSha(
  env: Readonly<Record<string, string | undefined>>,
  repoRoot?: string,
): string | null {
  for (const name of ["PAPERPILOT_IMAGE_REVISION", "GITHUB_SHA"]) {
    const v = (env[name] ?? "").trim();
    if (/^[0-9a-f]{7,40}$/i.test(v)) return v.toLowerCase();
  }
  if (repoRoot === undefined) return null;
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
    return /^[0-9a-f]{40}$/.test(out) ? out : null;
  } catch {
    return null;
  }
}
/** Response headers the pipeline reads (Retry-After, OpenAlex/Groq budget
 * headers, redirects, content type); the rest are dropped on both sides. */
const KEPT_HEADERS = new Set(["content-type", "retry-after", "location"]);
const KEPT_HEADER_PREFIX = "x-ratelimit-";
/** Model weights are local files (the Container image bakes them in); a
 * capture never freezes a download from these hosts. */
const MODEL_HOST = /(^|\.)(huggingface\.co|hf\.co)$/i;
/** Cache sub-directories never copied into a snapshot. */
const SNAPSHOT_CACHE_EXCLUDE = new Set(["models"]);

export type OfflineMode = "capture" | "replay";

export interface OfflineSnapshotManifest {
  schema: typeof SNAPSHOT_SCHEMA;
  /** The capture's wall clock (ISO); both modes run with it fixed. */
  clock: string;
  /** Which {@link OFFLINE_CREDENTIAL_ENVS} were set (never the values). */
  credentials: Record<string, boolean>;
  /** Set when the capture finished; a replay refuses a snapshot without it. */
  complete: boolean;
  requests?: number;
  /** The build's exit code as `finish()` saw it (capture). */
  exit_code?: number;
  /** What was run (absent in snapshots older than the hardening). */
  run?: OfflineRunRecord;
  /** Capture: why the embedding model could not be used (the snapshot is
   * then incomplete). Absent = the model worked or was never asked. */
  model_unavailable?: string;
}

/** A credential the capture scans its snapshot for: the variable (or
 * `query parameter <name>`) and its value. A bare string is a value whose
 * name is unknown. Only the NAME ever reaches a log line. */
export type OfflineCredential = string | { name: string; value: string };

export interface OfflineRunRecord {
  /** argv as normalised by the caller (paths dropped), or the raw argv. */
  argv: unknown;
  flags: Record<string, string>;
  git_sha: string | null;
}

interface RecordedEntry {
  key: string;
  seq: number;
  method: string;
  url: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  error?: { name: string; message: string };
}

export class OfflineReplayMissError extends Error {
  constructor(
    readonly method: string,
    readonly url: string,
    readonly key: string,
    snapshotDir: string,
    message?: string,
  ) {
    super(
      message ??
        `offline replay: no recorded response for ${method} ${url} (key ${key.slice(0, 16)}) in ${snapshotDir}`,
    );
    this.name = "OfflineReplayMissError";
  }
}

/** `<method> <url>` with credential/contact query values replaced. */
export function redactUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw;
  }
  let changed = false;
  for (const name of [...u.searchParams.keys()]) {
    if (isSecretParamName(name)) {
      u.searchParams.set(name, "REDACTED");
      changed = true;
    }
  }
  if (u.username || u.password) {
    u.username = "";
    u.password = "";
    changed = true;
  }
  return changed ? u.href : raw;
}

function bodyBytes(body: unknown): Buffer {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body, "utf-8");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf-8");
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError(`offline capture/replay: unsupported request body type ${typeof body}`);
}

function requestParts(
  input: string | URL | Request,
  init?: RequestInit,
): { url: string; method: string; body: Buffer } {
  if (input instanceof Request) {
    // Only body-less Request objects (library GETs); a body is not keyable.
    const method = (init?.method ?? input.method).toUpperCase();
    if (input.body !== null || (init?.body !== undefined && init.body !== null)) {
      throw new TypeError("offline capture/replay: fetch(Request) with a body is not supported");
    }
    return { url: input.url, method, body: Buffer.alloc(0) };
  }
  const url = typeof input === "string" ? input : input.href;
  const method = (init?.method ?? "GET").toUpperCase();
  return { url, method, body: bodyBytes(init?.body) };
}

/** The replay key: method, redacted URL and the body's sha256. */
export function requestKey(method: string, url: string, body: Buffer): string {
  const bodySha = createHash("sha256").update(body).digest("hex");
  return createHash("sha256")
    .update(`${method.toUpperCase()} ${redactUrl(url)}\n${bodySha}`)
    .digest("hex");
}

function keptHeaders(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => {
    const name = k.toLowerCase();
    if (KEPT_HEADERS.has(name) || name.startsWith(KEPT_HEADER_PREFIX)) out[name] = v;
  });
  return out;
}

function makeResponse(status: number, headers: Record<string, string>, body: Buffer): Response {
  const nullBody = status === 204 || status === 205 || status === 304;
  return new Response(nullBody ? null : new Uint8Array(body), { status, headers });
}

function errorLike(e: { name: string; message: string }): Error {
  const err = e.name === "TypeError" ? new TypeError(e.message) : new Error(e.message);
  err.name = e.name;
  return err;
}

function readManifest(dir: string): OfflineSnapshotManifest {
  const p = join(dir, "manifest.json");
  if (!existsSync(p)) throw new Error(`offline replay: ${p} not found (not a snapshot directory)`);
  const m = JSON.parse(readFileSync(p, "utf-8")) as OfflineSnapshotManifest;
  if (m.schema !== SNAPSHOT_SCHEMA) {
    throw new Error(
      `offline replay: ${p} has schema ${JSON.stringify(m.schema)}, want ${SNAPSHOT_SCHEMA}`,
    );
  }
  if (!m.complete) {
    throw new Error(`offline replay: snapshot ${dir} is incomplete (its capture did not finish)`);
  }
  if (Number.isNaN(Date.parse(m.clock))) throw new Error(`offline replay: bad clock in ${p}`);
  return m;
}

function writeManifest(dir: string, m: OfflineSnapshotManifest): void {
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(m, null, 2)}\n`, "utf-8");
}

/** What the CLI needs to build its deps for an offline run. */
export interface OfflineDepsOverrides {
  cacheDir: string;
  /** Model weights (never part of a snapshot): the repository's
   * `lineage-cache/models`, read-only in a replay. */
  modelCacheDir: string;
  wallClockNow: () => Date;
  /** Replay only: the embedder must not download model files. */
  allowRemoteModels: boolean;
  /** Replay only: report a model that cannot be loaded or run; the replay
   * then fails with exit 7 (see {@link failClosedEmbedder}). */
  onModelUnavailable?: (reason: string) => void;
}

export interface OfflineSession {
  readonly mode: OfflineMode;
  readonly dir: string;
  readonly deps: OfflineDepsOverrides;
  /** Requests the snapshot could not answer (replay), in order. */
  misses(): readonly OfflineReplayMissError[];
  /** Seal a capture (restoring `globalThis.fetch`), or end a replay (its
   * fetch stays refusing, see `releaseNetwork`) and drop its temp cache;
   * returns the exit code to use (a replay with misses fails). */
  finish(code: number, log?: (line: string) => void): number;
  /** Replay: put the real `fetch` back after `finish()` (no-op otherwise). */
  releaseNetwork(): void;
}

export interface StartOfflineOptions {
  /** The repository's lineage cache (copied into a capture; a replay's
   * `models/` still comes from here, read-only). */
  cacheDir: string;
  env?: NodeJS.ProcessEnv;
  /** Credential presence of the effective environment (`.env` included). */
  credentialPresent?: (name: string) => boolean;
  /** Capture: the credentials of the run (`.env` included; name + value),
   * held in memory only to prove that none was written into the snapshot.
   * Only the names are ever logged. */
  credentialValues?: () => readonly OfflineCredential[];
  /** Variables of the CLI's `.env` file: their `PAPERPILOT_*` behaviour
   * flags are recorded too (`env` wins, as in `loadEnv`). */
  fileEnv?: () => Readonly<Record<string, string>>;
  /** The CLI argv; `normalizeArgv` drops per-machine parts (paths). */
  argv?: readonly string[];
  normalizeArgv?: (argv: readonly string[]) => unknown;
  /** Code version (default: {@link resolveGitSha} of `env`). */
  gitSha?: string | null;
  now?: () => Date;
  log?: (line: string) => void;
}

/** `null` when neither variable is set (nothing is touched). */
export function offlineModeFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): { mode: OfflineMode; dir: string } | null {
  const capture = (env[OFFLINE_CAPTURE_ENV] ?? "").trim();
  const replay = (env[OFFLINE_REPLAY_ENV] ?? "").trim();
  if (capture !== "" && replay !== "") {
    throw new Error(`${OFFLINE_CAPTURE_ENV} and ${OFFLINE_REPLAY_ENV} are mutually exclusive`);
  }
  if (capture !== "") return { mode: "capture", dir: capture };
  if (replay !== "") return { mode: "replay", dir: replay };
  return null;
}

/**
 * Start a capture or replay session from the environment; `null` (and no
 * side effect at all) when neither variable is set. Throws on a bad
 * snapshot or a non-empty capture directory.
 */
export function startOfflineSession(opts: StartOfflineOptions): OfflineSession | null {
  const env = opts.env ?? process.env;
  const sel = offlineModeFromEnv(env);
  if (sel === null) return null;
  const log = opts.log ?? ((l: string) => process.stderr.write(`${l}\n`));
  return sel.mode === "capture"
    ? startCapture(sel.dir, opts, env, log)
    : startReplay(sel.dir, opts, env, log);
}

/** `.env` variables overlaid by the environment (a set variable wins even
 * when blank, as in `loadEnv`). */
function effectiveEnv(
  opts: StartOfflineOptions,
  env: NodeJS.ProcessEnv,
): Record<string, string | undefined> {
  let file: Readonly<Record<string, string>> = {};
  try {
    file = opts.fileEnv?.() ?? {};
  } catch {
    file = {};
  }
  const out: Record<string, string | undefined> = { ...file };
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}

function runRecord(opts: StartOfflineOptions, env: NodeJS.ProcessEnv): OfflineRunRecord {
  let argv: unknown = opts.argv === undefined ? null : [...opts.argv];
  if (opts.argv !== undefined && opts.normalizeArgv) {
    try {
      argv = opts.normalizeArgv(opts.argv);
    } catch {
      argv = [...opts.argv];
    }
  }
  return {
    argv: argv === undefined ? null : JSON.parse(JSON.stringify(argv)),
    flags: behaviourFlags(effectiveEnv(opts, env)),
    git_sha: opts.gitSha !== undefined ? opts.gitSha : resolveGitSha(env),
  };
}

/** Differences between the capture's run record and this replay's. */
export function compareRunRecords(
  captured: OfflineRunRecord | undefined,
  now: OfflineRunRecord,
): { refuse: string[]; warn: string[] } {
  const refuse: string[] = [];
  const warn: string[] = [];
  if (captured === undefined) {
    warn.push(
      "the snapshot has no run record (captured before #758 hardening); argv and flags unchecked",
    );
    return { refuse, warn };
  }
  if (JSON.stringify(captured.argv) !== JSON.stringify(now.argv)) {
    refuse.push(
      `argv differs: captured ${JSON.stringify(captured.argv)}, now ${JSON.stringify(now.argv)}`,
    );
  }
  const names = [...new Set([...Object.keys(captured.flags), ...Object.keys(now.flags)])].sort();
  for (const n of names) {
    const a = captured.flags[n];
    const b = now.flags[n];
    if (a !== b)
      refuse.push(`flag ${n} differs: captured ${a ?? "(unset)"}, now ${b ?? "(unset)"}`);
  }
  if (captured.git_sha !== now.git_sha) {
    warn.push(
      `git SHA differs: captured ${captured.git_sha ?? "unknown"}, now ${now.git_sha ?? "unknown"}`,
    );
  }
  return { refuse, warn };
}

/** Files under `dir` (relative paths) whose bytes contain one of `values`;
 * `.gz` bodies are checked decompressed. */
export function findSecretsInSnapshot(dir: string, values: readonly OfflineCredential[]): string[] {
  return findSecretHits(dir, values).map((h) => h.file);
}

/** Like {@link findSecretsInSnapshot}, with the credential NAMES found in
 * each file (sorted; `(unnamed)` for a bare value). */
export function findSecretHits(
  dir: string,
  values: readonly OfflineCredential[],
): { file: string; names: string[] }[] {
  const byValue = new Map<string, Set<string>>();
  for (const c of values) {
    const name = typeof c === "string" ? "(unnamed)" : c.name;
    const value = (typeof c === "string" ? c : c.value).trim();
    if (value.length < 8) continue;
    const names = byValue.get(value) ?? new Set<string>();
    names.add(name);
    byValue.set(value, names);
  }
  const needles = [...byValue].map(([v, names]) => ({ bytes: Buffer.from(v, "utf-8"), names }));
  if (needles.length === 0) return [];
  const hits: { file: string; names: string[] }[] = [];
  const walk = (p: string) => {
    for (const ent of readdirSync(p, { withFileTypes: true })) {
      const full = join(p, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        let bytes = readFileSync(full);
        if (ent.name.endsWith(".gz")) {
          try {
            bytes = gunzipSync(bytes);
          } catch {
            // not gzip after all: scan the raw bytes
          }
        }
        const names = new Set<string>();
        for (const n of needles) if (bytes.includes(n.bytes)) for (const x of n.names) names.add(x);
        if (names.size > 0) hits.push({ file: relative(dir, full), names: [...names].sort() });
      }
    }
  };
  walk(dir);
  return hits.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** Throws unless `dir` is a finished snapshot (`manifest.json` with the
 * current schema and `complete: true`). Every step that uploads or ships a
 * snapshot calls this first (design 56 §4.1): an incomplete one may hold a
 * credential (the leak scan failed), come from a crashed capture, or from a
 * capture whose embedding model was unusable. */
export function assertSnapshotComplete(dir: string): OfflineSnapshotManifest {
  return readManifest(dir);
}

/** Wraps an embedder (an object with `embed`) so that a replay notices a
 * model that cannot be loaded or run, instead of letting the topic gate
 * quietly fall back to the term rule (which would change the output). */
export function failClosedEmbedder<
  E extends { embed(texts: readonly string[]): Promise<number[][]> },
>(inner: E, report: (reason: string) => void): E {
  return {
    ...inner,
    async embed(texts: readonly string[]) {
      try {
        return await inner.embed(texts);
      } catch (e) {
        report(String((e as Error)?.message ?? e).slice(0, 300));
        throw e;
      }
    },
  };
}

/**
 * #856: the topic-embedding vectors of a capture, frozen into the snapshot
 * (`embeddings.json`: cache file name → its JSON). The model's float output
 * differs between CPUs (the runner, a Mac and the Container gave different
 * z-scores for the same texts), so a replay that recomputed them could
 * admit a different borderline paper than the capture did. A replay puts
 * them back into its private cache, where `CachedTopicEmbedder` finds them
 * and the model is never run for those texts.
 */
export const SNAPSHOT_EMBEDDINGS_FILE = "embeddings.json";
const EMBEDDINGS_DIR = "embeddings";
/** `embeddingCachePath`'s file names (topicEmbedding.ts): nothing else is
 * frozen, and nothing else is ever written back (no path from the archive).
 * #870: the name carries the cache namespace (`_b1_`). */
const EMBEDDING_FILE_RE =
  /^emb_[A-Za-z0-9.-]{1,80}_[0-9a-f]{1,12}_[a-z0-9]{1,8}_[0-9a-f]{64}\.json$/;
/** #870: the pre-#870 name (vectors computed in batches of 16, no
 * namespace). A snapshot captured before #870 holds only these: they are
 * checked like the others but never restored, so the replay recomputes them
 * one text at a time (its output can then differ from that capture's). */
const LEGACY_EMBEDDING_FILE_RE = /^emb_[A-Za-z0-9.-]{1,80}_[0-9a-f]{1,12}_[0-9a-f]{64}\.json$/;

/**
 * #860: what a frozen vector must look like — the shape
 * `CachedTopicEmbedder` writes (`{model, revision, vector}`), for the pinned
 * model ({@link TOPIC_EMBEDDING_MODEL}) and its revision, with a file name
 * that names that model, and a vector of exactly
 * {@link TOPIC_EMBEDDING_DIMS} finite numbers. Returns why `value` is not
 * one, or `null`. A vector of the wrong shape would otherwise be skipped by
 * the replay's cache read (`CachedTopicEmbedder.read`) and recomputed on the
 * replaying CPU — the very difference #856 froze them against — or, for a
 * finite-looking but wrong-length vector, silently change every z-score.
 */
export function frozenEmbeddingProblem(name: string, value: unknown): string | null {
  const legacy = isLegacyEmbeddingName(name);
  if (!legacy && !EMBEDDING_FILE_RE.test(name)) return "not an embedding file name";
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "not an object";
  const v = value as { model?: unknown; revision?: unknown; namespace?: unknown; vector?: unknown };
  const { repo, revision } = TOPIC_EMBEDDING_MODEL;
  if (v.model !== repo) return `model is not ${repo}`;
  if (v.revision !== revision) return `revision is not ${revision}`;
  const prefix = `emb_${repo.replace(/[^A-Za-z0-9.-]+/g, "-")}_${revision.slice(0, 12)}_${legacy ? "" : `${TOPIC_EMBEDDING_CACHE_NAMESPACE}_`}`;
  if (!name.startsWith(prefix)) return "file name does not name the pinned model";
  // #870: a current entry names the namespace in its body too.
  if (!legacy && v.namespace !== TOPIC_EMBEDDING_CACHE_NAMESPACE)
    return `namespace is not ${TOPIC_EMBEDDING_CACHE_NAMESPACE}`;
  if (!Array.isArray(v.vector)) return "vector is not an array";
  if (v.vector.length !== TOPIC_EMBEDDING_DIMS)
    return `vector has ${v.vector.length} dimensions, want ${TOPIC_EMBEDDING_DIMS}`;
  if (!v.vector.every((x) => typeof x === "number" && Number.isFinite(x)))
    return "vector holds a value that is not a finite number";
  return null;
}

/** Capture: writes the vectors this run added or changed in
 * `cacheDir/embeddings` into `dir/embeddings.json`; returns how many.
 * #860: decided by content as well as by name — an entry whose bytes differ
 * from the snapshot's pre-run cache copy (a torn file the run rewrote, a
 * vector recomputed under the same name) is frozen too, so the replay reads
 * what the capture's run read. An entry of the wrong shape is never frozen
 * (the replay would refuse the whole snapshot for it). */
export function freezeEmbeddings(cacheDir: string, dir: string): number {
  const from = join(cacheDir, EMBEDDINGS_DIR);
  if (!existsSync(from)) return 0;
  const before = join(dir, "cache", EMBEDDINGS_DIR);
  const out: Record<string, unknown> = {};
  for (const name of readdirSync(from).sort()) {
    // #870: a pre-#870 (batch-of-16) entry is never frozen: no replay reads it.
    if (!EMBEDDING_FILE_RE.test(name) || isLegacyEmbeddingName(name)) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(from, name));
    } catch {
      continue;
    }
    const prior = join(before, name);
    try {
      if (existsSync(prior) && readFileSync(prior).equals(bytes)) continue;
    } catch {
      // an unreadable pre-run copy: freeze the run's entry
    }
    try {
      const value = JSON.parse(bytes.toString("utf-8")) as unknown;
      if (frozenEmbeddingProblem(name, value) === null) out[name] = value;
    } catch {
      // A torn / unreadable entry is not frozen: the replay recomputes it.
    }
  }
  const n = Object.keys(out).length;
  if (n > 0) writeFileSync(join(dir, SNAPSHOT_EMBEDDINGS_FILE), `${JSON.stringify(out)}\n`);
  return n;
}

/** #870: a pre-#870 file name (no cache namespace). */
function isLegacyEmbeddingName(name: string): boolean {
  return LEGACY_EMBEDDING_FILE_RE.test(name) && !EMBEDDING_FILE_RE.test(name);
}

/** Replay: the frozen vectors of `dir` (empty when it has none). Throws on
 * a malformed file or (#860) on any entry that is not a well-formed vector
 * of the pinned model ({@link frozenEmbeddingProblem}): the snapshot is
 * refused before anything is changed. #870: pre-#870 entries (batches of
 * 16) are checked the same way but left out of the result, counted in
 * `stats.legacy`; the replay then recomputes those texts one at a time. */
export function readFrozenEmbeddings(
  dir: string,
  stats?: { legacy: number },
): ReadonlyMap<string, unknown> {
  const path = join(dir, SNAPSHOT_EMBEDDINGS_FILE);
  const out = new Map<string, unknown>();
  if (!existsSync(path)) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    throw new Error(
      `offline replay: ${SNAPSHOT_EMBEDDINGS_FILE} is not JSON (${(e as Error).message})`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error(`offline replay: ${SNAPSHOT_EMBEDDINGS_FILE} is not an object`);
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    const legacy = isLegacyEmbeddingName(name);
    if (!legacy && !EMBEDDING_FILE_RE.test(name))
      throw new Error(
        `offline replay: ${SNAPSHOT_EMBEDDINGS_FILE} has an entry that is not an embedding (${JSON.stringify(name.slice(0, 80))})`,
      );
    const problem = frozenEmbeddingProblem(name, value);
    if (problem !== null)
      throw new Error(
        `offline replay: ${SNAPSHOT_EMBEDDINGS_FILE} entry ${JSON.stringify(name.slice(0, 80))} is not a usable vector (${problem}); the snapshot is refused`,
      );
    if (legacy) {
      if (stats) stats.legacy += 1;
      continue;
    }
    out.set(name, value);
  }
  return out;
}

/** Replay: writes frozen vectors into `cacheDir/embeddings`; returns how many. */
export function writeFrozenEmbeddings(
  frozen: ReadonlyMap<string, unknown>,
  cacheDir: string,
): number {
  if (frozen.size === 0) return 0;
  const to = join(cacheDir, EMBEDDINGS_DIR);
  mkdirSync(to, { recursive: true });
  for (const [name, value] of frozen) writeFileSync(join(to, name), JSON.stringify(value));
  return frozen.size;
}

function copyCache(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  if (!existsSync(from)) return;
  for (const name of readdirSync(from)) {
    if (SNAPSHOT_CACHE_EXCLUDE.has(name)) continue;
    cpSync(join(from, name), join(to, name), { recursive: true });
  }
}

function startCapture(
  dir: string,
  opts: StartOfflineOptions,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): OfflineSession {
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    throw new Error(`offline capture: ${dir} is not empty (capture into a new directory)`);
  }
  const clock = (opts.now ?? (() => new Date()))().toISOString();
  const present = opts.credentialPresent ?? ((n: string) => (env[n] ?? "").trim() !== "");
  const credentials = Object.fromEntries(OFFLINE_CREDENTIAL_ENVS.map((n) => [n, present(n)]));
  mkdirSync(join(dir, "http", "bodies"), { recursive: true });
  copyCache(opts.cacheDir, join(dir, "cache"));
  const manifest: OfflineSnapshotManifest = {
    schema: SNAPSHOT_SCHEMA,
    clock,
    credentials,
    complete: false,
    run: runRecord(opts, env),
  };
  writeManifest(dir, manifest);
  const indexPath = join(dir, "http", "index.jsonl");
  writeFileSync(indexPath, "", "utf-8");

  let pacerOrigin: string | null = null;
  try {
    const p = (env.PAPERPILOT_PACER_URL ?? "").trim();
    pacerOrigin = p === "" ? null : new URL(p).origin;
  } catch {
    pacerOrigin = null;
  }
  const realFetch = globalThis.fetch;
  const seqs = new Map<string, number>();
  let requests = 0;
  /** Values of credential query parameters seen on the wire (memory only):
   * scanned for at finish() like the env credentials, so an API that echoes
   * the request URL into its answer cannot smuggle a key into bodies/. */
  const urlSecrets = new Map<string, string>();
  /** Why the embedding model could not be used (first report wins). */
  let modelUnavailable: string | null = null;

  const captureFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const { url, method, body } = requestParts(input, init);
    let host = "";
    let origin = "";
    try {
      const u = new URL(url);
      host = u.hostname;
      origin = u.origin;
    } catch {
      // not a URL: let the real fetch reject it
    }
    if ((pacerOrigin !== null && origin === pacerOrigin) || MODEL_HOST.test(host)) {
      return realFetch(input, init);
    }
    try {
      for (const [name, value] of new URL(url).searchParams) {
        if (isSecretParamName(name) && value.length >= 8 && !urlSecrets.has(value))
          urlSecrets.set(value, `query parameter ${name}`);
      }
    } catch {
      // not a URL
    }
    const key = requestKey(method, url, body);
    const seq = seqs.get(key) ?? 0;
    seqs.set(key, seq + 1);
    requests += 1;
    const base = { key, seq, method, url: redactUrl(url) };
    const save = (e: RecordedEntry) => appendFileSync(indexPath, `${JSON.stringify(e)}\n`, "utf-8");
    try {
      const resp = await realFetch(input, init);
      const bytes = Buffer.from(await resp.arrayBuffer());
      const headers = keptHeaders(resp.headers);
      const bodyName = `${createHash("sha256").update(bytes).digest("hex")}.gz`;
      const bodyPath = join(dir, "http", "bodies", bodyName);
      if (!existsSync(bodyPath)) writeFileSync(bodyPath, gzipSync(bytes));
      save({ ...base, status: resp.status, headers, body: bodyName });
      // The caller sees exactly what a replay will hand it.
      return makeResponse(resp.status, headers, bytes);
    } catch (e) {
      const err = e as Error;
      save({ ...base, error: { name: err?.name ?? "Error", message: String(err?.message ?? e) } });
      throw e;
    }
  };
  globalThis.fetch = captureFetch as typeof fetch;
  const fixed = new Date(clock);
  log(`offline capture: recording into ${dir} (clock ${clock})`);

  let finished = false;
  return {
    mode: "capture",
    dir,
    deps: {
      cacheDir: opts.cacheDir,
      modelCacheDir: join(opts.cacheDir, "models"),
      wallClockNow: () => new Date(fixed),
      allowRemoteModels: true,
      // #763 review: a capture whose model is unusable is not a valid
      // reference either (its topic gate fell back to the term rule).
      onModelUnavailable: (reason: string) => {
        if (modelUnavailable === null) modelUnavailable = reason.slice(0, 300);
        log(
          `::error::offline capture: the embedding model could not be used (${reason.slice(0, 300)}); the snapshot will be left incomplete`,
        );
      },
    },
    misses: () => [],
    releaseNetwork: () => {},
    finish(code: number, out = log): number {
      if (finished) return code;
      finished = true;
      if (globalThis.fetch === (captureFetch as typeof fetch)) globalThis.fetch = realFetch;
      // #856: freeze the run's embedding vectors (scanned for secrets below
      // like every other file of the snapshot).
      const frozen = freezeEmbeddings(opts.cacheDir, dir);
      if (frozen > 0) out(`offline capture: froze ${frozen} embedding vector(s)`);
      const leaked = findSecretHits(dir, [
        ...(opts.credentialValues?.() ?? []),
        ...[...urlSecrets].map(([value, name]) => ({ name, value })),
      ]);
      if (leaked.length > 0) {
        // Left incomplete on purpose: a replay refuses it. Names only.
        writeManifest(dir, { ...manifest, complete: false, requests, exit_code: code });
        const names = [...new Set(leaked.flatMap((h) => h.names))].sort();
        out(
          `::error::offline capture: a credential value (${names.join(", ")}) was found in ${leaked.length} snapshot file(s) (${leaked
            .slice(0, 5)
            .map((h) => h.file)
            .join(
              ", ",
            )}); the snapshot is unusable and must not be uploaded (exit ${EXIT_OFFLINE_MISS})`,
        );
        return EXIT_OFFLINE_MISS;
      }
      if (modelUnavailable !== null) {
        writeManifest(dir, {
          ...manifest,
          complete: false,
          requests,
          exit_code: code,
          model_unavailable: modelUnavailable,
        });
        out(
          `::error::offline capture: the embedding model could not be used (${modelUnavailable}); the snapshot is incomplete and must not be uploaded (exit ${EXIT_OFFLINE_MISS})`,
        );
        return EXIT_OFFLINE_MISS;
      }
      writeManifest(dir, { ...manifest, complete: true, requests, exit_code: code });
      out(`offline capture: ${requests} request(s) frozen in ${dir} (exit ${code})`);
      return code;
    },
  };
}

function startReplay(
  dir: string,
  opts: StartOfflineOptions,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): OfflineSession {
  const manifest = readManifest(dir);
  const indexPath = join(dir, "http", "index.jsonl");
  if (!existsSync(indexPath)) throw new Error(`offline replay: ${indexPath} not found`);
  // #856: checked before anything (env, fetch) is changed.
  const legacyEmbeddings = { legacy: 0 };
  const frozenEmbeddings = readFrozenEmbeddings(dir, legacyEmbeddings);
  const diff = compareRunRecords(manifest.run, runRecord(opts, env));
  const allowMismatch = (env[OFFLINE_ALLOW_MISMATCH_ENV] ?? "").trim() === "1";
  for (const w of diff.warn) log(`::warning::offline replay: ${w}`);
  if (diff.refuse.length > 0) {
    if (!allowMismatch) {
      throw new Error(
        `offline replay: this run differs from the capture (${diff.refuse.join("; ")}); its output would not be comparable. Use the capture's arguments and flags, or set ${OFFLINE_ALLOW_MISMATCH_ENV}=1 to replay anyway`,
      );
    }
    for (const r of diff.refuse)
      log(`::warning::offline replay (${OFFLINE_ALLOW_MISMATCH_ENV}=1): ${r}`);
  }
  if (manifest.exit_code !== undefined && manifest.exit_code !== 0) {
    log(`offline replay: note: the capture itself exited ${manifest.exit_code}`);
  }
  const byKey = new Map<string, RecordedEntry[]>();
  for (const line of readFileSync(indexPath, "utf-8").split("\n")) {
    if (line.trim() === "") continue;
    const e = JSON.parse(line) as RecordedEntry;
    const list = byKey.get(e.key) ?? [];
    list.push(e);
    byKey.set(e.key, list);
  }
  for (const list of byKey.values()) list.sort((a, b) => a.seq - b.seq);

  // The build sees the capture's credential PRESENCE (placeholders, never
  // real values) and no global pacer; restored by finish().
  const savedEnv = new Map<string, string | undefined>();
  const setEnv = (name: string, value: string | undefined) => {
    if (!savedEnv.has(name)) savedEnv.set(name, env[name]);
    if (value === undefined) delete env[name];
    else env[name] = value;
  };
  for (const name of OFFLINE_CREDENTIAL_ENVS) {
    // "" (not unset) so a `.env` file value cannot fill the gap.
    setEnv(name, manifest.credentials[name] ? OFFLINE_PLACEHOLDER : "");
  }
  for (const name of PACER_ENVS) setEnv(name, undefined);

  const work = mkdtempSync(join(tmpdir(), "pp-offline-replay-"));
  const cacheDir = join(work, "lineage-cache");
  copyCache(join(dir, "cache"), cacheDir);
  // #856: the capture's embedding vectors (never recomputed on this CPU).
  const restoredEmbeddings = writeFrozenEmbeddings(frozenEmbeddings, cacheDir);
  if (restoredEmbeddings > 0)
    log(`offline replay: ${restoredEmbeddings} frozen embedding vector(s) from the snapshot`);
  if (legacyEmbeddings.legacy > 0)
    log(
      `offline replay: ${legacyEmbeddings.legacy} frozen embedding vector(s) from before #870 (batches of 16) not used; this machine recomputes them one text at a time, so the output can differ from the capture's`,
    );

  const realFetch = globalThis.fetch;
  const seqs = new Map<string, number>();
  const missed: OfflineReplayMissError[] = [];
  let served = 0;
  const replayFetch = async (input: string | URL | Request, init?: RequestInit) => {
    let parts: { url: string; method: string; body: Buffer };
    try {
      parts = requestParts(input, init);
    } catch (e) {
      // An unkeyable request can never be answered: a miss, not a quiet error.
      const raw = input instanceof Request ? input.url : String(input);
      const miss = new OfflineReplayMissError(
        init?.method ?? "GET",
        redactUrl(raw),
        "unkeyable",
        dir,
      );
      missed.push(miss);
      log(`::error::${miss.message}: ${(e as Error).message}`);
      throw miss;
    }
    const { url, method, body } = parts;
    const key = requestKey(method, url, body);
    const list = byKey.get(key);
    if (list === undefined || list.length === 0) {
      const miss = new OfflineReplayMissError(method, redactUrl(url), key, dir);
      missed.push(miss);
      log(`::error::${miss.message}`);
      throw miss;
    }
    if (init?.signal?.aborted) {
      const err = new Error("This operation was aborted");
      err.name = "AbortError";
      throw err;
    }
    const seq = seqs.get(key) ?? 0;
    seqs.set(key, seq + 1);
    // A request repeated more often than recorded gets the last answer.
    const e = list[Math.min(seq, list.length - 1)] as RecordedEntry;
    served += 1;
    if (e.error !== undefined) throw errorLike(e.error);
    const bytes =
      e.body === undefined
        ? Buffer.alloc(0)
        : gunzipSync(readFileSync(join(dir, "http", "bodies", basename(e.body))));
    return makeResponse(e.status ?? 200, e.headers ?? {}, bytes);
  };
  globalThis.fetch = replayFetch as typeof fetch;
  // After finish(): nothing may reach the network, not even a prefetch that
  // was scheduled during the run and fires late.
  const closedFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    log(`::warning::offline replay: refused ${method} ${redactUrl(raw)} after the run finished`);
    throw new OfflineReplayMissError(
      method,
      redactUrl(raw),
      "after-finish",
      dir,
      `offline replay: the run has finished; ${method} ${redactUrl(raw)} was refused (no network)`,
    );
  };
  const reportModel = (reason: string) => {
    const miss = new OfflineReplayMissError(
      "MODEL",
      "topic-embedding",
      "model",
      dir,
      `offline replay: the embedding model could not be used (${reason}); a replay never falls back to the term rule`,
    );
    missed.push(miss);
    log(`::error::${miss.message}`);
  };
  const fixed = new Date(manifest.clock);
  log(`offline replay: ${dir} (clock ${manifest.clock}, no network)`);

  let finished = false;
  return {
    mode: "replay",
    dir,
    deps: {
      cacheDir,
      modelCacheDir: join(opts.cacheDir, "models"),
      wallClockNow: () => new Date(fixed),
      allowRemoteModels: false,
      onModelUnavailable: reportModel,
    },
    misses: () => missed,
    releaseNetwork() {
      if (finished && globalThis.fetch === (closedFetch as typeof fetch))
        globalThis.fetch = realFetch;
    },
    finish(code: number, out = log): number {
      if (finished) return missed.length > 0 ? EXIT_OFFLINE_MISS : code;
      finished = true;
      if (globalThis.fetch === (replayFetch as typeof fetch))
        globalThis.fetch = closedFetch as typeof fetch;
      for (const [name, value] of savedEnv) {
        if (value === undefined) delete env[name];
        else env[name] = value;
      }
      rmSync(work, { recursive: true, force: true, maxRetries: 3 });
      if (missed.length > 0) {
        out(
          `offline replay FAILED: ${missed.length} request(s) not in the snapshot (exit ${EXIT_OFFLINE_MISS}); the output must not be used:`,
        );
        for (const m of missed.slice(0, 20)) out(`  ${m.method} ${m.url}`);
        return EXIT_OFFLINE_MISS;
      }
      out(`offline replay: ${served} request(s) served from ${dir}`);
      return code;
    },
  };
}
