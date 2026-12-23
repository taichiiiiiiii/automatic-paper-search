/**
 * design 57 §7 step 2 (rollback revert) — the ONE plan both the Workflow
 * side (`apps/pipeline` `planRevert`) and the Publisher DO side
 * (`apps/api` `planRollbackRevert`) use (#876, stage 3 PR8a; §12 "PR8 で扱う
 * こと" (1)). Before #876 the two had drifted: the pipeline plan had no S3
 * refusal, so it would have resurrected a path a human removed on develop
 * after the bad version and restored an audited theme's `lineage.json` that a
 * re-audit had changed since Vp, while the DO plan stopped there (§7 step 3).
 *
 * Pure: path → sha256 maps in, a plan out. No I/O.
 *
 *  - `restore`: path → Vp's sha256, the served paths a bad version itself
 *    changed whose tip bytes differ from Vp (aggregates are rebuilt by the
 *    gate run, §5.2, never copied back).
 *  - `refuse` (#782 S3): cannot be reverted simply → §7 step 3 (stay on Vp,
 *    keep the hold, alert; the job ends `stuck`):
 *      * an audited theme's `lineage.json` differs between the tip and Vp
 *        (G4(a): the audit fixture binds that file only, #802);
 *      * Vp has the path, the last bad version left it, the tip no longer has
 *        it (a human PR removed it after the bad version — do not resurrect
 *        it). A path the bad version ADDED that a human removed is not a
 *        refusal: the tip equals Vp there (D-57-16's way out, #876).
 *  - `would_delete` / `held_slugs` (#802, D-57-16 ★a): a path a bad version
 *    ADDED (absent from Vp) that the tip still serves. The Publisher never
 *    deletes a served path (D-57-15), so the whole theme is held (no entry in
 *    `restore`: a partial restore would serve a mix of Vp's and the bad
 *    version's files) until a human PR removes the files and the operator
 *    calls `retry_rollback`.
 *  - `conflicts` (S1): a later good version also changed the path (Vp still
 *    wins, logged). `requeue_slugs` (S1): themes of reverted ingest/rebuild
 *    versions to requeue after Vr.
 *
 * `revertOutcome` is the single rule for how the job ends:
 * stuck > held > unchanged > revert. A `stuck` plan can ALSO hold themes
 * (#877): `done(stuck)` carries `held_slugs` as well as the refusals, so the
 * Publisher keeps requiring a checked tip before the hold is cleared (#805).
 */

import { isServedRepoPath, servedThemeSlug } from "../served-paths/index.js";

/** path → sha256 of one version's served files (its manifest's `files`). */
export type FileShas = Readonly<Record<string, string>>;

/** The job kinds a bad version can have (the Publisher DO's `JobKind`). */
export type RevertVersionKind = "publish" | "ingest" | "rollback" | "rebuild" | "handback";

export interface RevertVersionFiles {
  version_id: string;
  kind: RevertVersionKind;
  files: FileShas;
  /** The files of the version it was built on (its parent version). */
  parent_files: FileShas;
}

export interface RevertPlanInput {
  /** Vp's files. */
  target: FileShas;
  /** The bad set in flip order (S1: default every version flipped after Vp). */
  bad: readonly RevertVersionFiles[];
  /** Versions flipped after Vp that are NOT in the bad set (an explicit, narrower bad set). */
  later_good?: readonly RevertVersionFiles[];
  /** The served files of the tip T the revert is built on. */
  tip: FileShas;
  /** One-theme rollback: only this theme's directory. */
  slug?: string | null;
  /** The audited themes (G4); the callers pin them to the audit fixture. */
  audited_slugs: readonly string[];
}

export interface RevertRefusal {
  path: string;
  reason: string;
}

export interface RevertPlan {
  /** path → sha256 to put back (Vp's bytes). */
  restore: Record<string, string>;
  /** Paths a bad version added that Vp lacks and the tip still serves (never removed). */
  would_delete: string[];
  /** The themes with a `would_delete` path, held whole (D-57-16). */
  held_slugs: string[];
  /** S1: a later good version also changed the path; Vp's bytes still win, logged. */
  conflicts: { path: string; version_ids: string[] }[];
  /** S3: cannot be reverted simply → §7 step 3 (the job ends `stuck`). */
  refuse: RevertRefusal[];
  /** S1: themes from reverted ingest/rebuild versions to requeue after Vr. */
  requeue_slugs: string[];
}

/** Why `refuse` names a path (kept stable: operators and tests read them). */
export const REVERT_REFUSAL = Object.freeze({
  auditedChanged: "audited theme changed since the target (re-audit)",
  removedOnDevelop: "removed on develop after the bad version",
});

/**
 * How the rollback job ends (§7):
 *  - `stuck`: some path cannot be reverted simply (S3) — nothing is
 *    committed, the pointer stays on Vp with the hold, the operator is told.
 *  - `held`: commit `restore` (when not empty) through the gates, then end
 *    `done(held, held_slugs)` (D-57-16).
 *  - `unchanged`: the tip already serves Vp's bytes on every path the bad
 *    versions changed → `done(unchanged)` (or a no-commit version of the tip).
 *  - `revert`: commit `restore` through the gates, flip Vr.
 */
export type RevertOutcome = "stuck" | "held" | "unchanged" | "revert";

/**
 * #877: the Workflow's `done` body for a plan that ends the job without a
 * flip (`revert` → null: the job flips Vr, then `done(done)`). `stuck`
 * carries `held_slugs` too — a stuck plan that also holds themes must not
 * let a bare `confirm_ref_reverted` clear the hold (D-57-16, #805).
 */
export type RevertDoneRequest =
  | { outcome: "stuck"; refused: RevertRefusal[]; held_slugs: string[] }
  | { outcome: "held"; held_slugs: string[] }
  | { outcome: "unchanged"; tip: string };

export function revertDoneRequest(plan: RevertPlan, tipCommit: string): RevertDoneRequest | null {
  switch (revertOutcome(plan)) {
    case "stuck":
      return { outcome: "stuck", refused: [...plan.refuse], held_slugs: [...plan.held_slugs] };
    case "held":
      return { outcome: "held", held_slugs: [...plan.held_slugs] };
    case "unchanged":
      return { outcome: "unchanged", tip: tipCommit };
    case "revert":
      return null;
  }
}

export function revertOutcome(plan: RevertPlan): RevertOutcome {
  if (plan.refuse.length > 0) return "stuck";
  if (plan.held_slugs.length > 0) return "held";
  if (Object.keys(plan.restore).length === 0) return "unchanged";
  return "revert";
}

function changedPaths(v: RevertVersionFiles): string[] {
  const out = new Set<string>();
  for (const p of new Set([...Object.keys(v.files), ...Object.keys(v.parent_files)])) {
    if (v.files[p] !== v.parent_files[p]) out.add(p);
  }
  return [...out];
}

const sorted = (xs: Iterable<string>) => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const own = (m: FileShas, p: string): string | undefined =>
  Object.hasOwn(m, p) ? m[p] : undefined;

export function planRollbackRevert(input: RevertPlanInput): RevertPlan {
  const audited = input.audited_slugs;
  const slugFilter = input.slug ?? null;
  const touching = new Map<string, RevertVersionFiles[]>();
  for (const v of input.bad) {
    for (const p of changedPaths(v)) {
      // Aggregates are rebuilt by the gate run (§5.2), never copied back.
      const slug = isServedRepoPath(p) ? servedThemeSlug(p) : null;
      if (slug === null) continue;
      if (slugFilter !== null && slug !== slugFilter) continue;
      const list = touching.get(p) ?? [];
      list.push(v);
      touching.set(p, list);
    }
  }
  const goodTouch = new Map<string, string[]>();
  for (const v of input.later_good ?? []) {
    for (const p of changedPaths(v)) {
      const list = goodTouch.get(p) ?? [];
      list.push(v.version_id);
      goodTouch.set(p, list);
    }
  }
  const plan: RevertPlan = {
    restore: {},
    would_delete: [],
    held_slugs: [],
    conflicts: [],
    refuse: [],
    requeue_slugs: [],
  };
  const requeue = new Set<string>();
  for (const p of sorted(touching.keys())) {
    const versions = touching.get(p)!;
    const slug = servedThemeSlug(p)!;
    const targetSha = own(input.target, p);
    const tipSha = own(input.tip, p);
    if (audited.includes(slug) && p.endsWith("/lineage.json") && tipSha !== targetSha) {
      // S3 / G4(a): an audited theme's lineage.json is bound to the fixture
      // sha (#802: only lineage.json; theme-feeds rewrites the side files).
      plan.refuse.push({ path: p, reason: REVERT_REFUSAL.auditedChanged });
      // #877: a path Vp lacks that the tip serves is still a bad version's
      // added file: hold its theme too, so a `stuck` plan carries it in
      // `held_slugs` and clearing the hold needs a checked tip (#805).
      if (targetSha === undefined && tipSha !== undefined) plan.would_delete.push(p);
      continue;
    }
    const last = versions[versions.length - 1]!;
    if (tipSha === undefined && targetSha !== undefined && own(last.files, p) !== undefined) {
      // S3: Vp has it, the bad version left it, someone removed it on develop
      // since — do not resurrect. #876: only when Vp HAS the path. A path the
      // bad version ADDED (absent from Vp) that a human PR removed is exactly
      // D-57-16's way out: the tip equals Vp there, so the retry_rollback job
      // ends `unchanged` instead of `stuck` (the DO's pre-#876 plan refused
      // it, so a held rollback could never finish).
      plan.refuse.push({ path: p, reason: REVERT_REFUSAL.removedOnDevelop });
      continue;
    }
    const good = goodTouch.get(p);
    if (good) plan.conflicts.push({ path: p, version_ids: good });
    if (tipSha !== targetSha) {
      if (targetSha === undefined) plan.would_delete.push(p);
      else plan.restore[p] = targetSha;
    }
    if (versions.some((v) => v.kind === "ingest" || v.kind === "rebuild")) requeue.add(slug);
  }
  // #802 D-57-16: a theme with a would-be deletion is held whole.
  const held = new Set(plan.would_delete.map((p) => servedThemeSlug(p)!));
  for (const p of Object.keys(plan.restore)) {
    if (held.has(servedThemeSlug(p)!)) delete plan.restore[p];
  }
  plan.held_slugs = sorted(held);
  plan.requeue_slugs = sorted(requeue);
  return plan;
}
