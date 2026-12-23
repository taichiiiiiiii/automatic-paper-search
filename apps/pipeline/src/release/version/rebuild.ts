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

import {
  planRollbackRevert,
  type RevertDoneRequest,
  type RevertOutcome,
  type RevertRefusal,
  type RevertVersionFiles,
  type RevertVersionKind,
  revertDoneRequest,
  revertOutcome,
} from "@paperpilot/core/rollback-plan";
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

/** A version of the bad set (or a later good one) as its manifest describes it. */
export interface RevertVersion {
  version_id: string;
  kind: RevertVersionKind;
  files: Readonly<Record<string, ReleaseFileEntry>>;
  /** The `files` of its parent version. */
  parent_files: Readonly<Record<string, ReleaseFileEntry>>;
}

export interface PlanRevertInput {
  /** Vp's `files`. */
  vp: Readonly<Record<string, ReleaseFileEntry>>;
  /** The bad versions in flip order (their manifests). */
  bad: readonly RevertVersion[];
  laterGood?: readonly RevertVersion[];
  /** Served path → sha256 at the develop tip the revert is built on. */
  tip: ReadonlyMap<string, string>;
  /** One-theme rollback. */
  slug?: string | null;
  /** The audited themes (`auditedThemeSlugs(tree)` from T's audit fixture). */
  audited: readonly string[];
}

export interface RevertPlanResult {
  /** Paths to put back to Vp's bytes, sorted. */
  restore: string[];
  wouldDelete: string[];
  held: string[];
  /** #782 S3: §7 step 3 (stay on Vp, keep the hold, alert) — the job ends `stuck`. */
  refuse: RevertRefusal[];
  conflicts: { path: string; version_ids: string[] }[];
  requeueSlugs: string[];
  outcome: RevertOutcome;
  /** `outcome === "unchanged"`: the tip already serves Vp's bytes where the bad versions changed. */
  unchanged: boolean;
}

const shasOf = (files: Readonly<Record<string, ReleaseFileEntry>>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([path, e]) => [path, e.sha256]));

const toShared = (v: RevertVersion): RevertVersionFiles => ({
  version_id: v.version_id,
  kind: v.kind,
  files: shasOf(v.files),
  parent_files: shasOf(v.parent_files),
});

/**
 * design 57 §7 step 2 with D-57-16 (#796, rewritten in #802) and the S3
 * refusals (#782): the Workflow side of the ONE revert plan
 * (`@paperpilot/core/rollback-plan`, #876). The Publisher DO's
 * `planRollbackRevert` calls the same function, so both sides end a job the
 * same way (`revertOutcome`: stuck > held > unchanged > revert):
 *  - `restore`: the paths of every theme with no would-be deletion whose tip
 *    bytes differ from Vp (committed through the ordinary gates).
 *  - `held`: the slugs with at least one would-be deletion (a bad version
 *    added the path; the Publisher never deletes, D-57-15). The WHOLE theme
 *    is left as it is at the tip; a human PR removes the added files and the
 *    operator's `retry_rollback` runs this plan again.
 *  - `refuse` (S3): an audited theme's `lineage.json` changed since Vp, or a
 *    path the last bad version left was removed on develop since — nothing
 *    is committed (`done(stuck)`).
 *  - `unchanged`: nothing to restore, hold or refuse.
 */
export function planRevert(input: PlanRevertInput): RevertPlanResult {
  const plan = planRollbackRevert({
    target: shasOf(input.vp),
    bad: input.bad.map(toShared),
    later_good: (input.laterGood ?? []).map(toShared),
    tip: Object.fromEntries([...input.tip].filter(([path]) => isServedPath(path))),
    slug: input.slug ?? null,
    audited_slugs: input.audited,
  });
  const outcome = revertOutcome(plan);
  return {
    restore: sortedSet(Object.keys(plan.restore)),
    wouldDelete: plan.would_delete,
    held: plan.held_slugs,
    refuse: plan.refuse,
    conflicts: plan.conflicts,
    requeueSlugs: plan.requeue_slugs,
    outcome,
    unchanged: outcome === "unchanged",
  };
}

/**
 * #877: the Publisher `done` body the rollback job sends for a plan that
 * ends without a flip (null for `revert`: flip Vr, then `done(done)`).
 * `stuck` carries `held` as `held_slugs` as well as the refusals — a stuck
 * plan can also hold themes, and without them the DO would let a bare
 * `confirm_ref_reverted` clear the hold (D-57-16, #805).
 */
export function revertDoneBody(
  result: RevertPlanResult,
  tipCommit: string,
): RevertDoneRequest | null {
  return revertDoneRequest(
    {
      restore: Object.fromEntries(result.restore.map((path) => [path, ""])),
      would_delete: result.wouldDelete,
      held_slugs: result.held,
      conflicts: result.conflicts,
      refuse: result.refuse,
      requeue_slugs: result.requeueSlugs,
    },
    tipCommit,
  );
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
