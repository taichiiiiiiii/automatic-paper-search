/**
 * design 57 §5.2: the rebuild — "T's served bytes + this job's candidate +
 * the three aggregates rebuilt" — and the manifest pieces derived from it
 * (`files`, `removed`, the no-change test of §5.1 step 7).
 *
 * Pure: the aggregate CLIs are injected (`refreshAggregates`) so the same
 * function drives the Container (real CLIs) and the simulator (fakes).
 *
 * Deletions follow the current rule (§6.2, D-57-15): a candidate may not
 * delete or rename anything — a file that T has in a candidate theme
 * directory but the candidate lacks fails G2 for that slug. Deletions that
 * are already in T (a human PR) are simply absent from T's bytes and show up
 * in `removed` against the parent version (I8).
 */

import { describeFiles, type ReleaseFileEntry, removedPaths } from "./manifest.js";
import {
  AGGREGATE_PATHS,
  isAggregatePath,
  isServedPath,
  SERVED_MAX_FILE_BYTES,
  THEMES_PREFIX,
  themeDirSlugOf,
  themeSlugOf,
} from "./servedPaths.js";

export type FileMap = ReadonlyMap<string, Uint8Array>;

/** A gate failure, attributed to a theme when possible (`slug: null` = I6). */
export interface GateFailure {
  slug: string | null;
  gate: "G1" | "G2";
  detail: string;
}

export interface RebuildInput {
  /** Every file of T under `data/published/` (non-served paths are ignored). */
  tip: FileMap;
  /** Candidate files (publish / rebuild); absent for ingest. */
  candidate?: FileMap;
  /**
   * Rebuilds the three aggregates from the overlaid served tree (the real
   * one runs generateThemesManifest / computeThemeQuality --now <as_of> /
   * buildLineageQuality --as-of <as_of> on a restored tree). T's aggregate
   * bytes are never reused.
   */
  refreshAggregates: (overlay: FileMap) => Record<string, Uint8Array>;
}

export interface RebuildResult {
  /** The version's whole P (theme files + aggregates); empty on failure. */
  files: Map<string, Uint8Array>;
  /** Slugs the candidate touched, sorted. */
  candidateSlugs: string[];
  failures: GateFailure[];
}

function sortedSet(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** G1/G2 for the candidate itself: shape, size, and no deletion (§6, §6.2). */
export function candidateFailures(tip: FileMap, candidate: FileMap): GateFailure[] {
  const failures: GateFailure[] = [];
  const slugs = new Set<string>();
  for (const [path, bytes] of candidate) {
    const slug = themeDirSlugOf(path);
    if (isAggregatePath(path)) {
      failures.push({ slug: null, gate: "G1", detail: `candidate carries the aggregate ${path}` });
      continue;
    }
    if (!isServedPath(path) || themeSlugOf(path) === null) {
      failures.push({ slug, gate: "G1", detail: `candidate path outside P: ${path}` });
      continue;
    }
    if (bytes.byteLength > SERVED_MAX_FILE_BYTES) {
      failures.push({ slug, gate: "G1", detail: `${path} exceeds ${SERVED_MAX_FILE_BYTES} bytes` });
      continue;
    }
    slugs.add(themeSlugOf(path)!);
  }
  for (const slug of sortedSet(slugs)) {
    const dir = `${THEMES_PREFIX}${slug}/`;
    for (const path of sortedSet(tip.keys())) {
      if (path.startsWith(dir) && isServedPath(path) && !candidate.has(path)) {
        failures.push({ slug, gate: "G2", detail: `candidate deletes ${path}` });
      }
    }
  }
  return failures;
}

/** §5.2. */
export function rebuildServedTree(input: RebuildInput): RebuildResult {
  const candidate = input.candidate ?? new Map<string, Uint8Array>();
  const failures = candidateFailures(input.tip, candidate);
  const candidateSlugs = sortedSet(
    [...candidate.keys()].map((p) => themeSlugOf(p)).filter((s): s is string => s !== null),
  );
  if (failures.length > 0) return { files: new Map(), candidateSlugs, failures };

  const overlay = new Map<string, Uint8Array>();
  for (const [path, bytes] of input.tip) {
    if (isServedPath(path) && !isAggregatePath(path)) overlay.set(path, bytes);
  }
  for (const [path, bytes] of candidate) overlay.set(path, bytes);

  const aggregates = input.refreshAggregates(overlay);
  for (const path of AGGREGATE_PATHS) {
    const bytes = aggregates[path];
    if (bytes === undefined) {
      return {
        files: new Map(),
        candidateSlugs,
        failures: [{ slug: null, gate: "G1", detail: `aggregate refresh did not produce ${path}` }],
      };
    }
    overlay.set(path, bytes);
  }
  for (const path of Object.keys(aggregates)) {
    if (!isAggregatePath(path)) {
      return {
        files: new Map(),
        candidateSlugs,
        failures: [{ slug: null, gate: "G1", detail: `aggregate refresh wrote ${path}` }],
      };
    }
  }
  const files = new Map<string, Uint8Array>();
  for (const path of sortedSet(overlay.keys())) files.set(path, overlay.get(path)!);
  return { files, candidateSlugs, failures: [] };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** Served paths whose bytes differ between T and the rebuild (incl. added / dropped). */
export function changedServedPaths(tip: FileMap, files: FileMap): string[] {
  const out: string[] = [];
  const tipServed = new Map([...tip].filter(([p]) => isServedPath(p)));
  for (const path of sortedSet([...tipServed.keys(), ...files.keys()])) {
    const a = tipServed.get(path);
    const b = files.get(path);
    if (a === undefined || b === undefined || !bytesEqual(a, b)) out.push(path);
  }
  return out;
}

/** §5.1 step 7: no Publisher commit when the rebuild equals T's P. */
export function needsCommit(tip: FileMap, files: FileMap): boolean {
  return changedServedPaths(tip, files).length > 0;
}

/** `files` + `removed` of a version, from its bytes and its parent's `files`. */
export function versionFiles(
  files: FileMap,
  parentFiles: Record<string, ReleaseFileEntry> | null,
): { files: Record<string, ReleaseFileEntry>; removed: string[] } {
  const described = describeFiles(files);
  return {
    files: described,
    removed: parentFiles ? removedPaths(Object.keys(parentFiles), described) : [],
  };
}
