/**
 * Pure helpers around the Publisher rules that the Workflow and the daily
 * check use (design 57 §7, §8, I12). No I/O.
 *
 * - planRollbackRevert: §7 step 2 with #782 S1/S3 — which served paths the
 *   forward revert Vr puts back to the target's bytes, which it logs as a
 *   conflict, which make the rollback stop at step 3 (stay on Vp), and
 *   (#802, D-57-16) which themes it holds because restoring them would
 *   delete a path a bad version added (the Publisher never deletes).
 * - classifyDrift: the five states of design 56 §2.4's table (I12).
 * - stateHandoff: the stage-5 hand-over / hand-back of one `data/state`
 *   file (§8, I10): at every step exactly one writer, no bytes lost.
 */

import { isServedRepoPath, servedThemeSlug } from "@paperpilot/core/served-paths";
import { AUDITED_SLUGS, type JobKind } from "./rules.js";

/** path → sha256 of one version's served files (its manifest's `files`). */
export type FileShas = Readonly<Record<string, string>>;

export interface VersionFiles {
  version_id: string;
  kind: JobKind;
  files: FileShas;
  /** The files of the version it was built on (its parent version). */
  parent_files: FileShas;
}

export interface RollbackPlanInput {
  /** Vp's files. */
  target: FileShas;
  /** The bad set in flip order (S1: default every version flipped after Vp). */
  bad: readonly VersionFiles[];
  /** Versions flipped after Vp that are NOT in the bad set (an explicit, narrower bad set). */
  later_good?: readonly VersionFiles[];
  /** The files of the tip T the revert is built on. */
  tip: FileShas;
  /** One-theme rollback: only this theme's directory. */
  slug?: string | null;
  audited_slugs?: readonly string[];
}

export interface RollbackPlan {
  /** path → sha256 to put back (Vp's bytes). */
  restore: Record<string, string>;
  /**
   * Paths a bad version added that Vp does not have and the tip still
   * serves. Restoring them would DELETE them, which the Publisher never
   * does (D-57-15): they are reported, never removed (#802).
   */
  would_delete: string[];
  /**
   * #802 D-57-16: the themes with a `would_delete` path. The whole theme is
   * left as the tip has it (no entry in `restore`); the job reports
   * `done(outcome: "held", held_slugs)` and a human PR removes the files.
   */
  held_slugs: string[];
  /** S1: a later good version also changed the path; Vp's bytes still win, logged. */
  conflicts: { path: string; version_ids: string[] }[];
  /** S3: cannot be reverted simply → §7 step 3 (stay on Vp, keep the hold, alert). */
  refuse: { path: string; reason: string }[];
  /** S1: themes from reverted ingest/rebuild versions to requeue after Vr. */
  requeue_slugs: string[];
}

function changedPaths(v: VersionFiles): string[] {
  const out = new Set<string>();
  for (const p of new Set([...Object.keys(v.files), ...Object.keys(v.parent_files)])) {
    if (v.files[p] !== v.parent_files[p]) out.add(p);
  }
  return [...out];
}

const sorted = (xs: Iterable<string>) => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export function planRollbackRevert(input: RollbackPlanInput): RollbackPlan {
  const audited = input.audited_slugs ?? AUDITED_SLUGS;
  const slugFilter = input.slug ?? null;
  const touching = new Map<string, VersionFiles[]>();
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
  const plan: RollbackPlan = {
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
    const targetSha = input.target[p];
    const tipSha = input.tip[p];
    if (audited.includes(slug) && p.endsWith("/lineage.json") && tipSha !== targetSha) {
      // S3 / G4(a): an audited theme's lineage.json is bound to the fixture
      // sha (#802: only lineage.json; theme-feeds rewrites the side files).
      plan.refuse.push({ path: p, reason: "audited theme changed since the target (re-audit)" });
      continue;
    }
    const last = versions[versions.length - 1]!;
    if (tipSha === undefined && last.files[p] !== undefined) {
      // S3: the bad version left it, someone removed it on develop since — do not resurrect.
      plan.refuse.push({ path: p, reason: "removed on develop after the bad version" });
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

// ------------------------------------------------------------- I12 drift

export type DriftState =
  | "normal"
  | "not_ingested"
  | "theme_held_at_limit"
  | "data_commit_missing"
  | "bytes_differ";

export interface DriftInput {
  /** The pointer version's data_commit is an ancestor of (or equal to) the develop tip. */
  data_commit_on_develop: boolean;
  /** R2's files for the pointer version vs the bytes of data_commit (served paths). */
  bytes_match_data_commit: boolean;
  /** Non-Publisher commits after the cursor that changed served paths (ledger commits excluded). */
  unledgered_served_changes_after_cursor: number;
  /** Themes whose requeue reached the daily limit and are still held. */
  held_at_limit: readonly string[];
}

/** design 56 §2.4's table, most severe first. */
export function classifyDrift(input: DriftInput): { state: DriftState; stop_publishing: boolean } {
  if (!input.data_commit_on_develop) return { state: "data_commit_missing", stop_publishing: true };
  if (!input.bytes_match_data_commit) return { state: "bytes_differ", stop_publishing: true };
  if (input.unledgered_served_changes_after_cursor > 0) {
    return { state: "not_ingested", stop_publishing: false };
  }
  if (input.held_at_limit.length > 0)
    return { state: "theme_held_at_limit", stop_publishing: false };
  return { state: "normal", stop_publishing: false };
}

// ------------------------------------------------------- I10 hand-over

export interface HandoffState {
  github_flag_on: boolean;
  github_running: number;
  cloudflare_flag_on: boolean;
  /** Bytes of the state file on develop and in R2 (`state/<job>/`). */
  git_bytes: string | null;
  r2_bytes: string | null;
}

export type HandoffStep =
  | "github_off"
  | "copy_to_r2"
  | "cloudflare_on"
  | "cloudflare_off"
  | "handback_commit"
  | "github_on";

/** Writers of the state file in this state (must never exceed 1). */
export function writers(h: HandoffState): number {
  return (h.github_flag_on || h.github_running > 0 ? 1 : 0) + (h.cloudflare_flag_on ? 1 : 0);
}

/**
 * One step of §8, refused (null) unless its precondition holds: copy and
 * Cloudflare-on only after GitHub is off with zero running runs; the
 * hand-back commit only after Cloudflare is off; GitHub back on only after
 * the bytes are back on develop.
 */
export function stateHandoff(h: HandoffState, step: HandoffStep): HandoffState | null {
  switch (step) {
    case "github_off":
      return { ...h, github_flag_on: false };
    case "copy_to_r2":
      if (h.github_flag_on || h.github_running > 0 || h.cloudflare_flag_on) return null;
      return { ...h, r2_bytes: h.git_bytes };
    case "cloudflare_on":
      if (h.github_flag_on || h.github_running > 0 || h.r2_bytes !== h.git_bytes) return null;
      return { ...h, cloudflare_flag_on: true };
    case "cloudflare_off":
      return { ...h, cloudflare_flag_on: false };
    case "handback_commit":
      if (h.cloudflare_flag_on || h.github_flag_on || h.github_running > 0) return null;
      return { ...h, git_bytes: h.r2_bytes };
    case "github_on":
      if (h.cloudflare_flag_on || h.git_bytes !== h.r2_bytes) return null;
      return { ...h, github_flag_on: true };
  }
}
