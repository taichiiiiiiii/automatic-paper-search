/**
 * design 57 §5.2: the rebuild — "T's served bytes + this job's candidate +
 * the three aggregates rebuilt" — and the manifest pieces derived from it
 * (`files`, `removed`, the no-change test of §5.1 step 7).
 *
 * Pure: the aggregate CLIs are injected (`refreshAggregates`) so the same
 * function drives the Container (real CLIs) and the simulator (fakes).
 *
 * Candidates are overlays, exactly like today's promote (`cpSync` of the
 * candidate onto T): a file the candidate does not carry keeps T's bytes.
 * So a candidate cannot delete or rename anything (§6.2, D-57-15), and a
 * partial candidate (§5.6: only the new and changed files of P^..P) is
 * valid. PR5 (#796) changed this from the PR2 reading "a file T has in a
 * candidate theme directory but the candidate lacks = a deletion", which
 * would have refused every partial candidate that today's promote accepts
 * (the gate parity test found it). Deletions that are already in T (a human
 * PR) are simply absent from T's bytes and show up in `removed` against the
 * parent version (I8); the G2 deletion check of the gate compares the base
 * with the rebuilt tree, like the data-only check.
 */

import { describeFiles, type ReleaseFileEntry, removedPaths } from "./manifest.js";
import {
  AGGREGATE_PATHS,
  isAggregatePath,
  isServedPath,
  SERVED_MAX_FILE_BYTES,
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

/** G1 for the candidate itself: shape and size (§6). `tip` is kept for the call shape. */
export function candidateFailures(_tip: FileMap, candidate: FileMap): GateFailure[] {
  const failures: GateFailure[] = [];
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

/**
 * design 57 §7 step 2 with the PR5 (#796) decision on G2: which paths a
 * rollback revert restores from Vp, and which it would have to DELETE
 * because a bad version added them (absent from Vp, present at the tip).
 *
 * Decision (conservative, publication criteria unchanged, D-57-15): the
 * Publisher never deletes a served path, not even in a revert. `wouldDelete`
 * non-empty means the revert job does not commit; it fails G2 attributed to
 * the slug, the rollback ends `stuck` (§7 step 3) with the hold kept, and a
 * human PR (full validation) removes the theme on develop. Readers are
 * already protected: step 1 moved the pointer to Vp, which does not serve
 * the added paths. Once the PR lands, the revert job finds the tip equal to
 * Vp on those paths and ends `done(unchanged)` (§7 step 4).
 *
 * `changedByBad` = the P paths the bad versions themselves changed (their
 * `files` vs their parents' plus their `removed`); `tipPaths` = the served
 * paths at the develop tip the revert is built on.
 */
export function planRevert(
  vpFiles: Readonly<Record<string, ReleaseFileEntry>>,
  changedByBad: readonly string[],
  tipPaths: ReadonlySet<string>,
): { restore: string[]; wouldDelete: string[] } {
  const restore: string[] = [];
  const wouldDelete: string[] = [];
  for (const path of sortedSet(changedByBad)) {
    if (!isServedPath(path) || isAggregatePath(path)) continue; // aggregates are rebuilt
    if (Object.hasOwn(vpFiles, path)) restore.push(path);
    else if (tipPaths.has(path)) wouldDelete.push(path);
  }
  return { restore, wouldDelete };
}

/** The G2 failures of a revert plan's deletions (one per path, attributed to its slug). */
export function revertDeletionFailures(wouldDelete: readonly string[]): GateFailure[] {
  return wouldDelete.map((path) => ({
    slug: themeSlugOf(path),
    gate: "G2" as const,
    detail:
      `rollback revert would delete ${path} (added by the bad version); the Publisher never ` +
      "deletes a served path (design 57 §6.2, D-57-15): remove it with a human PR",
  }));
}
