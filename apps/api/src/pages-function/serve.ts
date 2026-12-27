/**
 * design 57 §3.3・§3.5, design 56 §2.3 (#800, stage 3 PR7): the Pages
 * Function's request handler for the served-path set P, as a plain class
 * over injected reads so it runs in tests without Cloudflare.
 *
 * - Only P is answered (`servedRepoPathForUrl`); every other request the
 *   routes send here goes to the static assets unchanged.
 * - The current version comes from the Publisher's pointer, cached for
 *   10 s per isolate (design 56 §2.3). Its manifest (`releases/...json`,
 *   immutable) is the only source of truth: a path not in its `files` is a
 *   404, never the static copy (§3.3).
 * - Missing-path guard (design 56 §2.3): a path not in the cached version
 *   triggers at most one pointer refresh per 2 s per isolate; a path still
 *   missing after a refresh is remembered as 404 for 5 s (bounded map).
 *   Paths outside P never refresh (the slug shape is part of P).
 * - Headers: headers.ts (PUB-CF-6). ETag = the file's sha256, so
 *   If-None-Match answers 304 without reading R2.
 * - Fail closed: no pointer / a manifest that does not validate / a missing
 *   object → 503 `no-store` (a stale pointer is kept and used while a
 *   refresh fails, but at most `maxStaleMs` = 60 s after it was read; then
 *   503, #805).
 * - Non-canonical spellings of P (#805, #808): a routed request whose
 *   decoded and `new URL`-normalised path (dot segments, backslashes,
 *   repeated or trailing slashes, case folded) is in P but whose raw path
 *   is not (`/themes/%61lpha/lineage.json`, `/themes//alpha/...`,
 *   `/themes/Alpha/lineage.json`, `/themes/alpha/lineage.json/`) is a 404 —
 *   it is never handed to the static assets, which would decode it and
 *   serve the old static copy of a P file.
 * - The pointer's `manifest_key` must be `releases/<this channel>/<stamp>-
 *   <its version id>.json` (#805).
 * - R2 trust (#805): the bucket is private and only the Publisher writes it;
 *   objects are content-addressed (`objects/sha256/<hex>`) and written before
 *   the manifest that names them is verified (design 57 §5.1 step 9). The
 *   Function does NOT re-hash a body (that would buffer up to 20 MiB per
 *   request); it trusts the key. A corrupted object would serve wrong bytes
 *   under the right ETag, so integrity of R2 rests on the Publisher's
 *   write-side check and the bucket staying private.
 */

import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  servedRepoPathForUrl,
} from "@paperpilot/core/served-paths";
import { notFoundHeaders, notModifiedHeaders, okHeaders, unavailableHeaders } from "./headers.js";

export const FUNCTION_LIMITS = Object.freeze({
  pointerTtlMs: 10_000,
  refreshMinIntervalMs: 2_000,
  negativeTtlMs: 5_000,
  maxNegativeEntries: 1_000,
  maxCachedManifests: 4,
  /** #805: a pointer older than this (refreshes failing) is no longer used: 503. */
  maxStaleMs: 60_000,
});

export type FunctionChannel = "shadow" | "prod";

export interface PointerView {
  version_id: string;
  manifest_key: string;
}

export type ObjectBody = ReadableStream | ArrayBuffer | string;

export interface ThemeDataDeps {
  channel: FunctionChannel;
  /** The Publisher's pointer for `channel` (null: none yet). Throws on a read failure. */
  pointer(): Promise<PointerView | null>;
  /** Text of `releases/...json`, or null. */
  manifest(key: string): Promise<string | null>;
  /** Bytes of `objects/sha256/<sha256>`, or null. */
  object(sha256: string): Promise<ObjectBody | null>;
  /** The static assets (`env.ASSETS.fetch`). */
  assets(request: Request): Promise<Response>;
  now(): number;
}

interface VersionView {
  version_id: string;
  manifest_key: string;
  files: Map<string, string>;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const VERSION_ID_RE = /^v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
/** `releases/<channel>/<UTC stamp>-<version id>.json` (pipeline `manifestKey`, #805). */
const MANIFEST_KEY_RE =
  /^releases\/(shadow|prod)\/[0-9]{8}T[0-9]{6}Z-(v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6})\.json$/;

/** #805: the key names this channel and this version, in the pipeline's exact shape. */
export function manifestKeyMatches(
  key: unknown,
  expect: { channel: FunctionChannel; version_id: string },
): boolean {
  if (typeof key !== "string") return false;
  const m = MANIFEST_KEY_RE.exec(key);
  return m !== null && m[1] === expect.channel && m[2] === expect.version_id;
}

/** Base for resolving a decoded path; only `.pathname` of the result is used. */
const NORMALISE_ORIGIN = "https://pages-function.invalid";

/**
 * #805/#808: the P path a non-canonical spelling would reach, or null when
 * there is none or the raw path is exactly a P URL. The raw path is
 * percent-decoded, backslashes become `/`, repeated slashes collapse, and
 * the result is normalised by `new URL(decoded, origin).pathname` (dot
 * segments, `%2e`); then the normalised form, without trailing slashes and
 * lower-cased, is checked against P. Any hit that is not the raw path
 * itself (case variants, dot segments hidden behind `%2F`, backslashes, a
 * trailing slash, `?`/`#` encoded into the path) is a disguised P path: the
 * Function answers 404 instead of letting the static assets (which decode,
 * fold or redirect differently) serve an old static copy.
 */
export function nonCanonicalServedPath(rawPath: string): string | null {
  if (servedRepoPathForUrl(rawPath) !== null) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  // Collapse first: `//host/...` would otherwise parse as another authority.
  const flat = decoded.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  let normalised: string;
  try {
    normalised = new URL(flat.startsWith("/") ? flat : `/${flat}`, NORMALISE_ORIGIN).pathname;
  } catch {
    return null;
  }
  const trimmed = normalised.replace(/\/+$/, "");
  for (const c of [normalised, trimmed, normalised.toLowerCase(), trimmed.toLowerCase()]) {
    const hit = servedRepoPathForUrl(c);
    if (hit !== null) return hit;
  }
  return null;
}

/** The subset of `paperpilot-release-v1` the Function relies on; null when it does not hold. */
export function parseManifestFiles(
  text: string,
  expect: { channel: FunctionChannel; version_id: string },
): Map<string, string> | null {
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof m !== "object" || m === null) return null;
  const r = m as Record<string, unknown>;
  if (r.schema !== "paperpilot-release-v1") return null;
  if (r.channel !== expect.channel || r.version_id !== expect.version_id) return null;
  if (typeof r.files !== "object" || r.files === null || Array.isArray(r.files)) return null;
  const out = new Map<string, string>();
  for (const [path, entry] of Object.entries(r.files as Record<string, unknown>)) {
    const sha = (entry as { sha256?: unknown } | null)?.sha256;
    if (!isServedRepoPath(path) || typeof sha !== "string" || !SHA256_RE.test(sha)) return null;
    out.set(path, sha);
  }
  // Every version carries the three aggregates (§3.3); a manifest without them is broken.
  if (!SERVED_EXACT_PATHS.every((p) => out.has(p))) return null;
  return out;
}

function etagMatches(header: string | null, etag: string): boolean {
  if (header === null) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((t) => t.trim().replace(/^W\//, "") === etag);
}

/**
 * #1025: filled in by {@link ThemeDataServer.handle} with the manifest key of
 * the version that produced THIS answer (set only for a 200/304 answered from
 * R2). Only the preview's diagnostic header reads it (entry.ts `PP_PREVIEW`).
 */
export interface ServedMark {
  manifestKey: string | null;
}

export class ThemeDataServer {
  private current: { version: VersionView; fetchedAt: number } | null = null;
  private lastRefreshAt = Number.NEGATIVE_INFINITY;
  private inflight: Promise<void> | null = null;
  private readonly negative = new Map<string, number>();
  private readonly manifests = new Map<string, Map<string, string>>();

  /** Counters for tests and logs. */
  readonly stats = { pointerReads: 0, manifestReads: 0, objectReads: 0, refreshOnMiss: 0 };

  constructor(private readonly deps: ThemeDataDeps) {}

  private async loadVersion(): Promise<void> {
    this.stats.pointerReads += 1;
    const p = await this.deps.pointer();
    if (p === null) {
      this.current = null;
      return;
    }
    if (
      !VERSION_ID_RE.test(p.version_id) ||
      !manifestKeyMatches(p.manifest_key, { channel: this.deps.channel, version_id: p.version_id })
    ) {
      throw new Error("bad pointer");
    }
    let files = this.manifests.get(p.manifest_key);
    if (!files) {
      this.stats.manifestReads += 1;
      const text = await this.deps.manifest(p.manifest_key);
      const parsed =
        text === null
          ? null
          : parseManifestFiles(text, { channel: this.deps.channel, version_id: p.version_id });
      if (parsed === null) throw new Error("manifest missing or invalid");
      files = parsed;
      this.manifests.set(p.manifest_key, files);
      while (this.manifests.size > FUNCTION_LIMITS.maxCachedManifests) {
        this.manifests.delete(this.manifests.keys().next().value as string);
      }
    }
    const changed = this.current?.version.manifest_key !== p.manifest_key;
    this.current = {
      version: { version_id: p.version_id, manifest_key: p.manifest_key, files },
      fetchedAt: this.deps.now(),
    };
    if (changed) this.negative.clear();
  }

  /** One refresh at a time; a failed refresh keeps the stale version (and its age). */
  private async refresh(): Promise<void> {
    if (!this.inflight) {
      this.lastRefreshAt = this.deps.now();
      this.inflight = this.loadVersion()
        .catch(() => undefined)
        .finally(() => {
          this.inflight = null;
        });
    }
    await this.inflight;
  }

  private async version(): Promise<VersionView | null> {
    const now = this.deps.now();
    const stale =
      this.current === null || now - this.current.fetchedAt >= FUNCTION_LIMITS.pointerTtlMs;
    // A failing pointer read is retried at most once per refresh interval.
    if (stale && now - this.lastRefreshAt >= FUNCTION_LIMITS.refreshMinIntervalMs) {
      await this.refresh();
    } else if (stale && this.inflight) {
      await this.inflight;
    }
    // #805: a stale pointer bridges a short outage; it is not a fallback forever.
    if (
      this.current !== null &&
      this.deps.now() - this.current.fetchedAt > FUNCTION_LIMITS.maxStaleMs
    ) {
      return null;
    }
    return this.current?.version ?? null;
  }

  private rememberMissing(path: string): void {
    this.negative.set(path, this.deps.now() + FUNCTION_LIMITS.negativeTtlMs);
    while (this.negative.size > FUNCTION_LIMITS.maxNegativeEntries) {
      this.negative.delete(this.negative.keys().next().value as string);
    }
  }

  async handle(request: Request, served?: ServedMark): Promise<Response> {
    const url = new URL(request.url);
    const repoPath = servedRepoPathForUrl(url.pathname);
    if (repoPath === null) {
      // #805: never let the static copy answer a disguised P path.
      if (nonCanonicalServedPath(url.pathname) !== null) return notFound();
      return this.deps.assets(request);
    }
    if (request.method !== "GET" && request.method !== "HEAD") return this.deps.assets(request);

    let v = await this.version();
    if (v === null) {
      return new Response("theme data unavailable", { status: 503, headers: unavailableHeaders() });
    }
    let sha = v.files.get(repoPath);
    if (sha === undefined) {
      const until = this.negative.get(repoPath);
      const now = this.deps.now();
      if (until !== undefined && until > now) return notFound();
      if (until !== undefined) this.negative.delete(repoPath);
      if (now - this.lastRefreshAt >= FUNCTION_LIMITS.refreshMinIntervalMs) {
        this.stats.refreshOnMiss += 1;
        await this.refresh();
        v = this.current?.version ?? v;
        sha = v.files.get(repoPath);
      }
      if (sha === undefined) {
        this.rememberMissing(repoPath);
        return notFound();
      }
    }
    const etag = `"${sha}"`;
    // The key of the very version `sha` came from: this call's own view, so a
    // pointer switch while the object is read cannot change it.
    const key = v.manifest_key;
    const markServed = () => {
      if (served) served.manifestKey = key;
    };
    if (etagMatches(request.headers.get("if-none-match"), etag)) {
      markServed();
      return new Response(null, { status: 304, headers: notModifiedHeaders(etag) });
    }
    if (request.method === "HEAD") {
      markServed();
      return new Response(null, { status: 200, headers: okHeaders(url.pathname, etag) });
    }
    this.stats.objectReads += 1;
    const body = await this.deps.object(sha).catch(() => null);
    if (body === null) {
      return new Response("theme data unavailable", { status: 503, headers: unavailableHeaders() });
    }
    markServed();
    return new Response(body, { status: 200, headers: okHeaders(url.pathname, etag) });
  }
}

function notFound(): Response {
  return new Response("<!doctype html><title>404</title><h1>404 Not Found</h1>", {
    status: 404,
    headers: notFoundHeaders(),
  });
}
