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
 * design 57 §7 step 2 with D-57-16 (#796, rewritten in #802): which paths a
 * rollback revert restores from Vp, and which themes it holds because
 * restoring them would DELETE a served path a bad version added (absent
 * from Vp, present at the tip).
 *
 * The Publisher never deletes a served path, not even in a revert
 * (D-57-15). So the revert is split:
 *  - `restore`: the paths of every theme with no would-be deletion, whose
 *    tip bytes differ from Vp (when `tipSha256` is given). The revert job
 *    commits these (ordinary gates, no deletion) — e.g. bad versions
 *    {modify A, add B}: A is restored now.
 *  - `held`: the slugs with at least one would-be deletion. The WHOLE theme
 *    is left as it is at the tip (restoring part of it would serve a mix of
 *    Vp's and the bad version's files) and named in the job's `held` outcome;
 *    a human PR (full validation) removes the added files on develop, and
 *    the operator's `retry_rollback` runs this plan again.
 *  - `unchanged`: nothing to restore and nothing held — the tip already
 *    serves Vp's bytes on every path the bad versions changed (the job ends
 *    `done(unchanged)`; e.g. the retry after the human PR).
 *
 * `changedByBad` = the P paths the bad versions themselves changed (their
 * `files` vs their parents' plus their `removed`); `tipPaths` = the served
 * paths at the develop tip the revert is built on; `tipSha256` = their
 * sha256 (optional: without it every Vp path counts as to-restore).
 */
export function planRevert(
  vpFiles: Readonly<Record<string, ReleaseFileEntry>>,
  changedByBad: readonly string[],
  tipPaths: ReadonlySet<string>,
  tipSha256?: ReadonlyMap<string, string>,
): { restore: string[]; wouldDelete: string[]; held: string[]; unchanged: boolean } {
  const candidates: string[] = [];
  const wouldDelete: string[] = [];
  for (const path of sortedSet(changedByBad)) {
    if (!isServedPath(path) || isAggregatePath(path)) continue; // aggregates are rebuilt
    if (Object.hasOwn(vpFiles, path)) candidates.push(path);
    else if (tipPaths.has(path)) wouldDelete.push(path);
  }
  const held = sortedSet(wouldDelete.map((path) => themeSlugOf(path) ?? path));
  const heldSet = new Set(held);
  const restore = candidates.filter((path) => {
    if (heldSet.has(themeSlugOf(path) ?? path)) return false;
    const tip = tipSha256?.get(path);
    return !(tipPaths.has(path) && tip !== undefined && tip === vpFiles[path]!.sha256);
  });
  return { restore, wouldDelete, held, unchanged: restore.length === 0 && held.length === 0 };
}

/**
 * The operator-facing detail of a revert plan's held themes (#802): one line
 * per slug with the added paths a human PR has to remove before
 * `retry_rollback`. Not a gate failure: the restorable part is committed.
 */
export function revertHeldDetails(wouldDelete: readonly string[]): string[] {
  const bySlug = new Map<string, string[]>();
  for (const path of wouldDelete) {
    const slug = themeSlugOf(path) ?? path;
    bySlug.set(slug, [...(bySlug.get(slug) ?? []), path]);
  }
  return [...bySlug.keys()]
    .sort()
    .map(
      (slug) =>
        `${slug}: the bad version added ${bySlug.get(slug)!.sort().join(", ")}; the Publisher never ` +
        "deletes a served path (design 57 §6.2, D-57-15): remove them with a human PR, then retry_rollback",
    );
}
