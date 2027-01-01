// #1158 (design 57 §19.10.4): the "show first" record of a theme, and every read
// of it. `fresh/v1/<slug>.json` in the private prod bucket says that four files
// may be shown before the site has them. It holds no theme data, and it is the
// only way to those files: a caller names a slug and one of four names, never a
// key, a hash or a version.
//
// Written by theme-route/fresh.ts only, after the commit is on develop. A record
// of another shape is never served and never written over by the keeper.

import { SERVED_EXACT_PATHS } from "@paperpilot/core/served-paths";
import { RELEASE_OBJECT_PREFIX } from "../publisher/manifest-check.js";
import type { Env } from "../types.js";
import { readFreshMode } from "./theme-fresh-mode.js";
import { isSlug, withTimeout } from "./theme-route.js";
import { BUNDLED_BLOCK_LIST, isThemeBlocked, type ThemeBlockList } from "./theme-suppressions.js";

export const FRESH_NAMES = ["manifest", "rollup", "quality", "lineage"] as const;
export type FreshName = (typeof FRESH_NAMES)[number];
export const isFreshName = (name: unknown): name is FreshName =>
  (FRESH_NAMES as readonly unknown[]).includes(name);

/** The four files of a new theme's publish commit. */
export function freshPaths(slug: string): Record<FreshName, string> {
  const [manifest, rollup, quality] = SERVED_EXACT_PATHS as [string, string, string];
  return { manifest, rollup, quality, lineage: `data/published/themes/${slug}/lineage.json` };
}

export interface FreshFile {
  sha256: string;
  size: number;
  /** The file's blob id in the commit. */
  git_blob: string;
}
export interface FreshRecord {
  v: 1;
  slug: string;
  commit: string;
  first_at: number;
  /** When develop was last looked at. */
  checked_at: number;
  expires_at: number;
  files: Record<FreshName, FreshFile>;
}
/** The operator's mark. Nothing removes it, and the keeper never writes over it. */
export interface DroppedRecord {
  v: 1;
  slug: string;
  dropped_at: number;
}

/** What is used of an R2 binding. */
export interface FreshBucket {
  get(key: string): Promise<{
    etag: string;
    size: number;
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
  } | null>;
  put(
    key: string,
    value: string,
    options?: {
      httpMetadata?: { contentType?: string };
      onlyIf?: Headers | { etagMatches: string };
    },
  ): Promise<unknown | null>;
}

/** No record is shown longer than this after it was first written. */
export const FRESH_MAX_MS = 24 * 60 * 60_000;
/** The page reads no larger file (apps/web lib/lineage/core.ts `MAX_JSON_BYTES`). */
export const FRESH_MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_RECORD_BYTES = 4_096;
const RECORD_TIMEOUT_MS = 3_000;
const FILE_TIMEOUT_MS = 10_000;

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const matches = (re: RegExp, v: unknown): boolean => typeof v === "string" && re.test(v);
const isTime = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) > 0;
const keysAre = (o: unknown, keys: readonly string[]): boolean =>
  typeof o === "object" && o !== null && Object.keys(o).sort().join() === [...keys].sort().join();

export const freshKey = (slug: string): string => `fresh/v1/${slug}.json`;

export function isFreshFile(file: unknown): file is FreshFile {
  const f = file as FreshFile;
  return (
    keysAre(f, ["sha256", "size", "git_blob"]) &&
    matches(SHA256_RE, f.sha256) &&
    matches(SHA1_RE, f.git_blob) &&
    isTime(f.size) &&
    f.size <= FRESH_MAX_FILE_BYTES
  );
}

export function parseFreshRecord(raw: unknown, slug: string): FreshRecord | DroppedRecord | null {
  const r = raw as FreshRecord & DroppedRecord;
  if (typeof raw !== "object" || raw === null || r.v !== 1 || r.slug !== slug) return null;
  if (keysAre(r, ["v", "slug", "dropped_at"])) return isTime(r.dropped_at) ? r : null;
  return keysAre(r, ["v", "slug", "commit", "first_at", "checked_at", "expires_at", "files"]) &&
    matches(SHA1_RE, r.commit) &&
    isTime(r.first_at) &&
    isTime(r.checked_at) &&
    isTime(r.expires_at) &&
    keysAre(r.files, FRESH_NAMES) &&
    FRESH_NAMES.every((name) => isFreshFile(r.files[name]))
    ? r
    : null;
}

/** null = there is none. Throws when it can not be read or is not in shape. */
export async function readFreshRecord(
  bucket: FreshBucket,
  slug: string,
): Promise<{ record: FreshRecord | DroppedRecord; etag: string } | null> {
  const read = async () => {
    const o = await bucket.get(freshKey(slug));
    if (o === null) return null;
    if (o.size > MAX_RECORD_BYTES) throw new Error("fresh record: size");
    const record = parseFreshRecord(JSON.parse(await o.text()), slug);
    if (record === null) throw new Error("fresh record: shape");
    return { record, etag: o.etag };
  };
  return withTimeout(read(), RECORD_TIMEOUT_MS);
}

export function isLive(r: FreshRecord | DroppedRecord, now: number): r is FreshRecord {
  return !("dropped_at" in r) && now < r.expires_at && now < r.first_at + FRESH_MAX_MS;
}

export const freshBucketOf = (env: Pick<Env, "PROD_RELEASES_BUCKET">): FreshBucket => {
  if (!env.PROD_RELEASES_BUCKET) throw new TypeError("PROD_RELEASES_BUCKET binding is required");
  return env.PROD_RELEASES_BUCKET as FreshBucket;
};

/**
 * The record a reader may use now, or null: the switch, the slug's shape, the
 * bundled block list (other names of a listed theme included), the record. Never
 * throws and never says why.
 */
export async function liveFresh(
  env: Env,
  slug: unknown,
  now: number,
  list: ThemeBlockList = BUNDLED_BLOCK_LIST,
): Promise<FreshRecord | null> {
  try {
    if (!isSlug(slug)) return null;
    if ((await readFreshMode(env.CONFIG_KV)).mode !== "on") return null;
    if (await isThemeBlocked(slug, list)) return null;
    const found = await readFreshRecord(freshBucketOf(env), slug);
    return found !== null && isLive(found.record, now) ? found.record : null;
  } catch {
    return null;
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The object's bytes, all of them checked; throws unless they are the file's. */
export async function freshBytes(
  bucket: FreshBucket,
  file: Pick<FreshFile, "sha256" | "size">,
): Promise<Uint8Array> {
  const read = async () => {
    const o = await bucket.get(`${RELEASE_OBJECT_PREFIX}${file.sha256}`);
    if (o === null) throw new Error("fresh file: missing");
    if (o.size !== file.size) throw new Error("fresh file: size");
    const bytes = new Uint8Array(await o.arrayBuffer());
    if (bytes.byteLength !== file.size || (await sha256Hex(bytes)) !== file.sha256)
      throw new Error("fresh file: bytes");
    return bytes;
  };
  return withTimeout(read(), FILE_TIMEOUT_MS);
}

/** The operator's takedown: no condition, so it wins over any write under way
 * (the keeper's writes name the version they have read). */
export async function dropFresh(bucket: FreshBucket, slug: string, now: number): Promise<void> {
  const record: DroppedRecord = { v: 1, slug, dropped_at: now };
  const written = await withTimeout(
    bucket.put(freshKey(slug), `${JSON.stringify(record)}\n`, {
      httpMetadata: { contentType: "application/json" },
    }),
    FILE_TIMEOUT_MS,
  );
  if (written === null) throw new Error("fresh drop: not written");
}
