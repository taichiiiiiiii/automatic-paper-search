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
import { basename, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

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

/** Query parameters whose values are credentials or contact data. */
const REDACTED_PARAMS = new Set([
  "key",
  "api_key",
  "apikey",
  "access_token",
  "token",
  "mailto",
  "email",
]);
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
  ) {
    super(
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
    if (REDACTED_PARAMS.has(name.toLowerCase())) {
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
}

export interface OfflineSession {
  readonly mode: OfflineMode;
  readonly dir: string;
  readonly deps: OfflineDepsOverrides;
  /** Requests the snapshot could not answer (replay), in order. */
  misses(): readonly OfflineReplayMissError[];
  /** Restore `globalThis.fetch`, seal a capture, drop a replay's temp cache;
   * returns the exit code to use (a replay with misses fails). */
  finish(code: number, log?: (line: string) => void): number;
}

export interface StartOfflineOptions {
  /** The repository's lineage cache (copied into a capture; a replay's
   * `models/` still comes from here, read-only). */
  cacheDir: string;
  env?: NodeJS.ProcessEnv;
  /** Credential presence of the effective environment (`.env` included). */
  credentialPresent?: (name: string) => boolean;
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
    },
    misses: () => [],
    finish(code: number, out = log): number {
      if (finished) return code;
      finished = true;
      if (globalThis.fetch === (captureFetch as typeof fetch)) globalThis.fetch = realFetch;
      writeManifest(dir, { ...manifest, complete: true, requests });
      out(`offline capture: ${requests} request(s) frozen in ${dir}`);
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
    },
    misses: () => missed,
    finish(code: number, out = log): number {
      if (finished) return missed.length > 0 ? EXIT_OFFLINE_MISS : code;
      finished = true;
      if (globalThis.fetch === (replayFetch as typeof fetch)) globalThis.fetch = realFetch;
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
