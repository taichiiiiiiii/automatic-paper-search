/**
 * design 57 §3.1: the served-path set P. There is ONE definition —
 * `isDataOnlyPath` (`../dataOnly.ts`) — and everything the version format
 * needs (manifest `files`, Publisher allow-list, URL) derives from it here.
 */

import { DATA_ONLY_EXACT_PATHS, DATA_ONLY_MAX_FILE_BYTES, isDataOnlyPath } from "../dataOnly.js";

export const PUBLISHED_PREFIX = "data/published/";
export const THEMES_PREFIX = "data/published/themes/";

/** The three aggregates every version carries; always rebuilt (§5.2). */
export const AGGREGATE_PATHS: readonly string[] = DATA_ONLY_EXACT_PATHS;

/** Per-file cap (same as the data-only check). */
export const SERVED_MAX_FILE_BYTES = DATA_ONLY_MAX_FILE_BYTES;

/** The only git mode a served file may have. */
export const SERVED_FILE_MODE = "100644";

/** True when `path` (repo-relative, POSIX) is in P. */
export function isServedPath(path: string): boolean {
  return isDataOnlyPath(path);
}

export function isAggregatePath(path: string): boolean {
  return AGGREGATE_PATHS.includes(path);
}

/** URL path the site serves `path` at (`copy-data.ts`: strip `data/published/`). */
export function urlPathFor(path: string): string {
  if (!isServedPath(path)) throw new TypeError(`not a served path: ${path}`);
  return `/${path.slice(PUBLISHED_PREFIX.length)}`;
}

/** Theme slug of a served theme-directory file, or null (aggregates). */
export function themeSlugOf(path: string): string | null {
  if (!isServedPath(path) || isAggregatePath(path)) return null;
  const rest = path.slice(THEMES_PREFIX.length);
  const slash = rest.indexOf("/");
  return slash > 0 ? rest.slice(0, slash) : null;
}

/** Best-effort slug of any path under the themes directory (for blame). */
export function themeDirSlugOf(path: string): string | null {
  if (!path.startsWith(THEMES_PREFIX)) return null;
  const rest = path.slice(THEMES_PREFIX.length);
  const slash = rest.indexOf("/");
  return slash > 0 ? rest.slice(0, slash) : null;
}

/**
 * Content type the Function answers with. Pages derives it from the
 * extension; PR7 (PUB-CF-6) pins the exact header set against production.
 */
export function contentTypeFor(path: string): string {
  return path.endsWith(".xml") ? "application/xml" : "application/json";
}
