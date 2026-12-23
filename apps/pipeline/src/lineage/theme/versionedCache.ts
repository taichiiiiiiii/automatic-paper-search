/**
 * Schema-versioned JSON file cache — TS port of
 * `paperpilot/utils/versioned_cache.py` (`read_versioned_cache`,
 * `write_versioned_cache`). Shared by the GitHub-stars cache and the S2
 * seed-search cache, both of which wrap their payload as
 * `{schema_version, data}` so a version bump invalidates old files
 * instead of misinterpreting their shape.
 */

import { readFileSync } from "node:fs";
import { pyJsonDumps } from "@paperpilot/core";
import { atomicWriteText } from "../../collect/state/atomic.js";

/** Return the cached `data`, or `null` for ANY kind of miss: missing,
 * unreadable, legacy (unwrapped), or a different `version`. The caller
 * still validates the returned data against its own predicate — the
 * version only proves which writer produced it. */
export function readVersionedCache(path: string, version: string): unknown {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schema_version !== version || !("data" in obj)) return null;
  return obj.data;
}

/** #618/#914: {@link readVersionedCache} plus other top-level keys of the
 * same file, from ONE read and parse (`null` = any miss, as there; a key
 * the file lacks is `undefined` in `extra`). */
export function readVersionedCacheWithKeys(
  path: string,
  version: string,
  keys: readonly string[],
): { data: unknown; extra: Record<string, unknown> } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schema_version !== version || !("data" in obj)) return null;
  const extra: Record<string, unknown> = {};
  for (const k of keys) extra[k] = obj[k];
  return { data: obj.data, extra };
}

/** Like {@link readVersionedCache}, plus the optional `saved_at` stamp
 * (epoch ms; `null` for an entry written without one). `null` = any miss. */
export function readVersionedCacheEntry(
  path: string,
  version: string,
): { data: unknown; savedAt: number | null } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schema_version !== version || !("data" in obj)) return null;
  const at = obj.saved_at;
  return { data: obj.data, savedAt: typeof at === "number" && Number.isFinite(at) ? at : null };
}

/** Atomically write `data` wrapped with `version`. `savedAt` (epoch ms)
 * adds a `saved_at` key for callers that expire entries (#533); `extra`
 * adds further top-level keys after it (#618: the relation cache's
 * `left_out`). Without them the bytes are exactly what they always were. */
export function writeVersionedCache(
  path: string,
  version: string,
  data: unknown,
  savedAt?: number,
  extra?: Readonly<Record<string, unknown>>,
): void {
  const wrapped: Record<string, unknown> = { schema_version: version, data };
  if (savedAt !== undefined) wrapped.saved_at = savedAt;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (k !== "schema_version" && k !== "data" && k !== "saved_at") wrapped[k] = v;
    }
  }
  atomicWriteText(path, pyJsonDumps(wrapped, { ensureAscii: false, indent: 2 }));
}
