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

import {
  planRollbackRevert as planSharedRevert,
  type RevertPlan,
  type RevertPlanInput,
  type RevertVersionFiles,
} from "@paperpilot/core/rollback-plan";
import { AUDITED_SLUGS } from "./rules.js";

export {
  REVERT_REFUSAL,
  type RevertOutcome,
  revertOutcome,
} from "@paperpilot/core/rollback-plan";

/** path → sha256 of one version's served files (its manifest's `files`). */
export type FileShas = Readonly<Record<string, string>>;

export type VersionFiles = RevertVersionFiles;

export type RollbackPlanInput = Omit<RevertPlanInput, "audited_slugs"> & {
  audited_slugs?: readonly string[];
};

export type RollbackPlan = RevertPlan;

/**
 * #876: the DO side of the ONE revert plan (`@paperpilot/core/rollback-plan`,
 * shared with the pipeline's `planRevert`), defaulting the audited themes to
 * `AUDITED_SLUGS` (pinned to the audit fixture by a test).
 */
export function planRollbackRevert(input: RollbackPlanInput): RollbackPlan {
  return planSharedRevert({ ...input, audited_slugs: input.audited_slugs ?? AUDITED_SLUGS });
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
