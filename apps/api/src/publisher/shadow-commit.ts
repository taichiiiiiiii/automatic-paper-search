/**
 * design 57 §5.1 steps 8–10, §5.3, §5.4, §5.6 (#951, stage 3 PR8e-1): one
 * version's commit to `cf/shadow`, driven through the Publisher DO's ledger.
 *
 *   register_version (will_commit: true, the job's gate verdict)
 *   → commit object X on T            (commit-client.ts createCommit)
 *   → ledger_created {X, parents, tree} (BEFORE the manifest and the ref)
 *   → manifest to R2, read back       (caller's `writeManifest`)
 *   → prepare_commit                  (DO: manifest + gate binding checks)
 *   → ref update, `force: false`      (refs/heads/cf/shadow, a constant)
 *   → ref_updated                     (DO: committed)
 *
 * Stage 3 re-apply (§5.4 in its stage-3 form): X's parents are
 * `[cf/shadow tip, T]`. A non-fast-forward means only cf/shadow moved
 * (another shadow job); T — the develop commit the bytes were rebuilt and
 * gated from — is unchanged, so the SAME tree is re-applied on the new
 * cf/shadow tip without rerunning the gates: X's version is abandoned
 * (never flipped) and a NEW version id gets X′ (§5.1 step 10: X′'s manifest
 * is written under the new id before its ref update). At most
 * `SHADOW_REAPPLY_MAX` (5, D-57-8) re-applies; then the job gives the item
 * back (`done(retry)` is the caller's).
 *
 * develop is never written: the only ref this code moves is the
 * commit client's constant `STAGE3_REF`, and `assertStage3Write` refuses
 * every other write path.
 *
 * The flip and `done` stay with the caller (PR8e wiring); this module
 * returns the committed version or why it stopped.
 */

import type { PublisherBackend } from "../durable/publisher-object.js";
import {
  AllowListError,
  allowListProblems,
  type BuiltCommit,
  type FileChange,
  type GitHubReader,
  STAGE3_REF,
  type Stage3CommitClient,
} from "./commit-client.js";
import { GitHubApiError } from "./github-app.js";
import type { JobKind } from "./rules.js";

/** D-57-8: re-applies of the same tree on a moved cf/shadow tip. */
export const SHADOW_REAPPLY_MAX = 5;

export interface ShadowCommitRequest {
  lease_id: string;
  kind: JobKind;
  /** T: the develop commit the bytes were rebuilt and gated from (X's second parent). */
  base_tip: string;
  /** Commit message label: the theme slug or `ingest`. */
  label: string;
  /** The changed served files (the allow-list in commit-client.ts applies). */
  changes: readonly FileChange[];
  themes: readonly string[];
  /** The job's gate verdict summary (rules.ts `parseGateSummary` form), bound to the tree. */
  gate: unknown;
  /** A fresh version id per attempt (X and every X′ get their own). */
  newVersionId: () => string;
  /**
   * §5.1 step 9: write the version's objects + manifest (`data_commit` =
   * the commit) to R2, read it back, and return the manifest key. Called
   * only after `ledger_created` succeeded and before any ref update.
   */
  writeManifest: (versionId: string, dataCommit: string) => Promise<string>;
  /** Test seam: runs between steps (e.g. to move cf/shadow under the job). */
  between?: (step: ShadowCommitStep, versionId: string) => Promise<void> | void;
}

export type ShadowCommitStep =
  | "registered"
  | "commit_created"
  | "ledger_created"
  | "manifest_written"
  | "prepared";

export type ShadowCommitOutcome =
  | {
      ok: true;
      version_id: string;
      commit_sha: string;
      tree_sha: string;
      parent_shas: [string, string];
      /** Re-applies used (0 = the first commit landed). */
      reapplies: number;
      abandoned: string[];
    }
  | {
      ok: false;
      /** Which step stopped the job. */
      step:
        | "register_version"
        | "create_commit"
        | "ledger_created"
        | "prepare_commit"
        | "ref_update";
      /**
       * DO error code, `reapply_exhausted`, `ref_missing` (cf/shadow vanished
       * under the job: never silently re-created) or `ref_update_unknown`
       * (the answer was lost; the version is abandoned and the next claim
       * resolves the commit, S6).
       */
      reason: string;
      /** The caller may hand the item back with `done(retry)`. */
      retryable: boolean;
      abandoned: string[];
      version_id: string | null;
    };

interface DoAnswer {
  status: number;
  body: Record<string, unknown>;
}

async function call(publisher: PublisherBackend, op: string, body: unknown): Promise<DoAnswer> {
  const res = await publisher(op as never, body);
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  const b =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  return { status: res.status, body: b };
}

const errorOf = (a: DoAnswer) =>
  typeof a.body.error === "string" ? a.body.error : `http_${a.status}`;

/** §5.1 steps 8–10 for one version on cf/shadow, with the stage-3 re-apply. */
export async function commitVersionToShadow(
  publisher: PublisherBackend,
  client: Stage3CommitClient,
  req: ShadowCommitRequest,
): Promise<ShadowCommitOutcome> {
  if (client.ref !== STAGE3_REF) throw new TypeError("stage 3 commits only to cf/shadow");
  // Refuse a bad tree before any DO row or GitHub object exists.
  const problems = allowListProblems(req.kind, req.changes);
  if (problems.length > 0) throw new AllowListError(problems);
  const abandoned: string[] = [];
  const stop = (
    step: Extract<ShadowCommitOutcome, { ok: false }>["step"],
    reason: string,
    retryable: boolean,
    versionId: string | null,
  ): ShadowCommitOutcome => ({
    ok: false,
    step,
    reason,
    retryable,
    abandoned: [...abandoned],
    version_id: versionId,
  });
  const abandon = async (versionId: string, reason: string) => {
    await call(publisher, "abandon", { lease_id: req.lease_id, version_id: versionId, reason });
    abandoned.push(versionId);
  };
  const hook = async (step: ShadowCommitStep, vid: string) => {
    if (req.between) await req.between(step, vid);
  };

  for (let attempt = 0; attempt <= SHADOW_REAPPLY_MAX; attempt += 1) {
    const vid = req.newVersionId();
    const reg = await call(publisher, "register_version", {
      lease_id: req.lease_id,
      version_id: vid,
      base_tip: req.base_tip,
      will_commit: true, // D-57-9 ★a: stage 3 commits every time
      themes: [...req.themes],
      gate: req.gate,
    });
    if (reg.status !== 200) return stop("register_version", errorOf(reg), false, vid);
    await hook("registered", vid);

    let built: BuiltCommit;
    try {
      built = await client.createCommit({
        kind: req.kind,
        base_tip: req.base_tip,
        label: req.label,
        version_id: vid,
        changes: req.changes,
      });
    } catch (err) {
      // No ledger row yet: nothing can reach the ref. The version never flips.
      await abandon(vid, "commit_failed");
      if (err instanceof GitHubApiError) {
        return stop("create_commit", `github_${err.status}`, err.retryable, vid);
      }
      throw err;
    }
    await hook("commit_created", vid);

    const led = await call(publisher, "ledger_created", {
      lease_id: req.lease_id,
      version_id: vid,
      commit_sha: built.commit_sha,
      parent_shas: built.parent_shas,
      commit_tree: built.tree_sha,
    });
    if (led.status !== 200) {
      await abandon(vid, "ledger_refused");
      return stop("ledger_created", errorOf(led), false, vid);
    }
    await hook("ledger_created", vid);

    const manifestKey = await req.writeManifest(vid, built.commit_sha);
    await hook("manifest_written", vid);
    const prep = await call(publisher, "prepare_commit", {
      lease_id: req.lease_id,
      version_id: vid,
      manifest_key: manifestKey,
    });
    if (prep.status !== 200) {
      // N1: no ref update without a recorded, verified manifest.
      await abandon(vid, "prepare_refused");
      return stop("prepare_commit", errorOf(prep), prep.status === 409, vid);
    }
    await hook("prepared", vid);

    let update: Awaited<ReturnType<Stage3CommitClient["updateRef"]>>;
    try {
      update = await client.updateRef(built);
    } catch (err) {
      if (err instanceof GitHubApiError && err.retryable) {
        // S6: the update may have landed. Give V up; the next claim's
        // ref_observed finds X on the ref (→ rebuild) or not (stays abandoned).
        await abandon(vid, "ref_update_unknown");
        return stop("ref_update", "ref_update_unknown", true, vid);
      }
      await abandon(vid, "ref_update_failed");
      if (err instanceof GitHubApiError) {
        return stop("ref_update", `github_${err.status}`, false, vid);
      }
      throw err;
    }
    if (update.ok) {
      const done = await call(publisher, "ref_updated", {
        lease_id: req.lease_id,
        version_id: vid,
      });
      if (done.status !== 200) return stop("ref_update", errorOf(done), false, vid);
      return {
        ok: true,
        version_id: vid,
        commit_sha: built.commit_sha,
        tree_sha: built.tree_sha,
        parent_shas: built.parent_shas,
        reapplies: attempt,
        abandoned: [...abandoned],
      };
    }
    await abandon(vid, update.reason);
    if (update.reason === "ref_missing") {
      // cf/shadow was deleted after X was built: do not re-create it here
      // (the daily check reports `shadow_missing`; an operator looks first).
      return stop("ref_update", "ref_missing", false, vid);
    }
    // not_fast_forward / ref_already_exists: only cf/shadow moved; T and
    // the tree are the same, so re-apply on the new tip (no gate rerun).
  }
  return stop("ref_update", "reapply_exhausted", true, null);
}

/**
 * I11 / S6: the claim's `unresolved_commits` looked up on cf/shadow
 * (`true` = reachable from its tip), answered with `ref_observed`. A
 * missing cf/shadow answers false for all (none of them can be on it).
 */
export async function observeUnresolvedOnShadow(
  publisher: PublisherBackend,
  reader: GitHubReader,
  leaseId: string,
  unresolved: readonly string[],
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  if (unresolved.length === 0) return null;
  const branch = STAGE3_REF.slice("refs/heads/".length);
  const tip = await reader.branchTip(branch);
  const commits: Record<string, boolean> = {};
  for (const sha of unresolved) {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new TypeError("bad unresolved commit sha");
    if (tip === null) {
      commits[sha] = false;
      continue;
    }
    if (sha === tip) {
      commits[sha] = true;
      continue;
    }
    const { status, body } = await reader.get(`/compare/${sha}...${tip}`, [404]);
    // 404: the commit object is unknown to GitHub — it never reached any ref.
    const s = status === 404 ? null : (body as { status?: unknown }).status;
    commits[sha] = s === "ahead" || s === "identical";
  }
  return call(publisher, "ref_observed", { lease_id: leaseId, channel: "shadow", commits });
}
