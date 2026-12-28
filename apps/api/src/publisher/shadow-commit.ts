/**
 * design 57 §5.1 steps 8–10, §5.3, §5.4, §5.6 (#951, stage 3 PR8e-1): one
 * version's commit to `cf/shadow`, driven through the Publisher DO's ledger.
 *
 *   register_version_internal (will_commit: true, the job's gate verdict and proofs, #986)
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
  type FileChange,
  type GitHubReader,
  type RefUpdate,
  STAGE3_REF,
  type Stage3CommitClient,
} from "./commit-client.js";
import { GitHubApiError } from "./github-app.js";
import { CHANNEL_REF, type Channel, type JobKind, parseGateSummary } from "./rules.js";

/** D-57-8: re-applies of the same tree on a moved cf/shadow tip. */
export const SHADOW_REAPPLY_MAX = 5;

/**
 * #961 (#952 review note 4): the wait before re-apply n (n ≥ 1) is "full
 * jitter" — a uniform draw in [0, min(cap, base · 2^(n−1))) — so two shadow
 * jobs that raced on cf/shadow do not race again in lockstep. Worst case over
 * the 5 re-applies: 0.5 + 1 + 2 + 4 + 8 = 15.5 s, far inside the 15-minute
 * lease, which is extended before every attempt anyway.
 */
export const SHADOW_REAPPLY_BACKOFF_BASE_MS = 500;
export const SHADOW_REAPPLY_BACKOFF_CAP_MS = 8_000;

export function reapplyBackoffMs(reapply: number, random: () => number): number {
  if (reapply < 1) return 0;
  const ceiling = Math.min(
    SHADOW_REAPPLY_BACKOFF_CAP_MS,
    SHADOW_REAPPLY_BACKOFF_BASE_MS * 2 ** (reapply - 1),
  );
  const r = random();
  const u = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0.5;
  return Math.floor(u * ceiling);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
  /**
   * #973 5 (D-57-20): the DO cursor (from the claim) that the job checked
   * `base_tip` to descend from on GitHub; null = no cursor yet. Omitted =
   * no proof (the flip then never moves the shadow cursor).
   * #986 5: required — the version is registered through the internal
   * `register_version_internal`, which refuses a call without it.
   */
  cursor_from: string | null;
  /** #973 6 (D-57-21): aggregate paths whose committed bytes are not GitHub's at `base_tip` (#986 5: required). */
  aggregates_unverified: readonly string[];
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
  /** #961: the wait before a re-apply (default: setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /** #961: the jitter source in [0, 1) (default: Math.random). */
  random?: () => number;
  /**
   * #1058: the prod job's own proofs (freshness and V's provenance),
   * added to `register_version_internal` as they are. The shadow jobs never
   * pass it (their register body is unchanged).
   */
  proofs?: Readonly<Record<string, unknown>>;
  /**
   * #1073: the prod job's last look before the ref update, after
   * `prepare_commit`. A refusal (or a throw: the look failed) gives the
   * version up and sends no ref update. The shadow jobs never pass it.
   */
  beforeRefUpdate?: () => Promise<{ reason: string; retryable: boolean } | null>;
}

/**
 * #1058: what a commit client must offer the shared sequence below. The
 * shadow client (`Stage3CommitClient`, cf/shadow only) and the prod client
 * (prod-commit.ts, develop only, closed unless the prod channel is open)
 * each guard their own single ref.
 */
export interface CommitWriter {
  readonly ref: string;
  createCommit(req: {
    kind: JobKind;
    base_tip: string;
    label: string;
    version_id: string;
    changes: readonly FileChange[];
  }): Promise<{ commit_sha: string; parent_shas: string[]; tree_sha: string; create_ref: boolean }>;
  updateRef(commit: { commit_sha: string; create_ref: boolean }): Promise<RefUpdate>;
}

/**
 * #958 (#952 review low 6): the `prepare_commit` refusals after which the
 * job may hand the item back (`done(retry)`): the lease or the channel state
 * moved under the job. Everything else (a manifest that does not match the
 * gate, a bad version state, a missing ledger row) is a defect of this
 * build; retrying the same bytes cannot fix it.
 */
export const PREPARE_RETRYABLE_ERRORS: ReadonlySet<string> = new Set([
  "stale_lease",
  "rollback_hold",
  "epoch_mismatch",
  "version_changed",
  "tip_not_reverted_tip",
  "storage_error",
]);

export type ShadowCommitStep =
  | "registered"
  | "commit_created"
  | "ledger_created"
  | "manifest_written"
  | "prepared";

export type ShadowCommitOutcome = CommitOutcome<[string, string]>;

/** #1058: the outcome of the shared sequence (`P` = the parents' shape of the channel). */
export type CommitOutcome<P extends string[] = string[]> =
  | {
      ok: true;
      version_id: string;
      commit_sha: string;
      tree_sha: string;
      parent_shas: P;
      /** Re-applies used (0 = the first commit landed). */
      reapplies: number;
      abandoned: string[];
    }
  | {
      ok: false;
      /** Which step stopped the job. */
      step:
        | "extend_lease"
        | "register_version"
        | "create_commit"
        | "ledger_created"
        | "write_manifest"
        | "prepare_commit"
        | "ref_update";
      /**
       * DO error code, `gate_tip_mismatch` (the verdict was not made at
       * `base_tip`: nothing written), `manifest_failed` (writing the manifest
       * threw; abandoned, retryable), `reapply_exhausted`, `ref_missing`
       * (cf/shadow vanished under the job: never silently re-created) or
       * `ref_update_unknown` (the answer was lost or unreadable; the next
       * claim resolves the commit, S6 — shadow abandons the version, prod
       * (`reapplyMax: 0`, #1065) keeps it `committing`).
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
  return (await commitVersionWith(publisher, client, req, {
    reapplyMax: SHADOW_REAPPLY_MAX,
  })) as ShadowCommitOutcome;
}

/**
 * #1058: the sequence above for any guarded commit client (the shadow one,
 * and the prod job's develop client). `reapplyMax: 0` = no §5.4 re-apply: a
 * non-fast-forward abandons the version and stops (not retryable) — the
 * prod job's gate saw exactly T, so a moved develop needs a new build.
 */
export async function commitVersionWith(
  publisher: PublisherBackend,
  client: CommitWriter,
  req: ShadowCommitRequest,
  opts: { reapplyMax: number },
): Promise<CommitOutcome> {
  // Refuse a bad tree before any DO row or GitHub object exists.
  const problems = allowListProblems(req.kind, req.changes);
  if (problems.length > 0) throw new AllowListError(problems);
  const abandoned: string[] = [];
  // #958 (#952 review low 1): the verdict must be about T itself. The DO
  // checks the tip only for rollbacks, so a verdict made at another commit
  // (e.g. T's parent) would bind this tree to gates that never saw T.
  // Refused before any DO row or GitHub object exists.
  if (req.kind !== "handback") {
    const g = parseGateSummary(req.gate);
    if (g !== null && g.tip !== req.base_tip) {
      return {
        ok: false,
        step: "register_version",
        reason: "gate_tip_mismatch",
        retryable: false,
        abandoned: [],
        version_id: null,
      };
    }
  }
  const stop = (
    step: Extract<CommitOutcome, { ok: false }>["step"],
    reason: string,
    retryable: boolean,
    versionId: string | null,
  ): CommitOutcome => ({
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

  const sleep = req.sleep ?? defaultSleep;
  const random = req.random ?? Math.random;
  for (let attempt = 0; attempt <= opts.reapplyMax; attempt += 1) {
    // #961 (#952 review note 4): a jittered wait before each re-apply, then
    // the lease is extended before EVERY attempt (up to 1 + 5 = 6), so a job
    // that re-applies on a busy cf/shadow never runs past its lease — a
    // stale lease would be fenced by the DO anyway, but only after the commit
    // object exists.
    if (attempt > 0) await sleep(reapplyBackoffMs(attempt, random));
    const ext = await call(publisher, "extend", { lease_id: req.lease_id });
    if (ext.status !== 200) return stop("extend_lease", errorOf(ext), false, null);
    const vid = req.newVersionId();
    // #986 5: the internal op — the proofs below are this Worker's own
    // computation (the claim's cursor it compared T against on GitHub, the
    // aggregates it found differing from T's blob), never a caller's field.
    const reg = await call(publisher, "register_version_internal", {
      lease_id: req.lease_id,
      version_id: vid,
      base_tip: req.base_tip,
      will_commit: true, // D-57-9 ★a: stage 3 commits every time
      themes: [...req.themes],
      gate: req.gate,
      cursor_from: req.cursor_from,
      aggregates_unverified: [...req.aggregates_unverified],
      ...(req.proofs ?? {}),
    });
    if (reg.status !== 200) {
      // #986 4: `cursor_moved` = the cursor moved between the claim and this
      // register (nothing was written). Retryable: the item goes back to the
      // queue and the next call compares T with the NEW cursor (it commits, or
      // fails `cursor_regress` when T is now behind it). Not retryable before,
      // so the run failed and a second call answered `request_already_failed`.
      const reason = errorOf(reg);
      return stop("register_version", reason, reason === "cursor_moved", vid);
    }
    await hook("registered", vid);

    let built: Awaited<ReturnType<CommitWriter["createCommit"]>>;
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

    let manifestKey: string;
    try {
      manifestKey = await req.writeManifest(vid, built.commit_sha);
    } catch {
      // #958 (#952 review low 2): no manifest → no prepare_commit → no ref
      // update (N1). X is in the ledger but never reaches the ref; the
      // version is given up and the item may be handed back.
      await abandon(vid, "manifest_failed");
      return stop("write_manifest", "manifest_failed", true, vid);
    }
    await hook("manifest_written", vid);
    const prep = await call(publisher, "prepare_commit", {
      lease_id: req.lease_id,
      version_id: vid,
      manifest_key: manifestKey,
    });
    if (prep.status !== 200) {
      // N1: no ref update without a recorded, verified manifest.
      await abandon(vid, "prepare_refused");
      const code = errorOf(prep);
      return stop("prepare_commit", code, PREPARE_RETRYABLE_ERRORS.has(code), vid);
    }
    await hook("prepared", vid);
    if (req.beforeRefUpdate) {
      let refusal: { reason: string; retryable: boolean } | null;
      try {
        refusal = await req.beforeRefUpdate();
      } catch {
        refusal = { reason: "before_ref_check_failed", retryable: true };
      }
      if (refusal !== null) {
        // Nothing was sent: the ref did not move.
        await abandon(vid, refusal.reason);
        return stop("ref_update", refusal.reason, refusal.retryable, vid);
      }
    }

    let update: RefUpdate;
    try {
      update = await client.updateRef(built);
    } catch (err) {
      // S6: the update may have landed. Give V up; the next claim's
      // ref_observed finds X on the ref (→ rebuild) or not (stays abandoned).
      // #958 (#952 review low 3): that includes every failure that is not
      // GitHub's own refusal — an unreadable 200/201 body, an answer for
      // another sha, a runtime error after the request was sent.
      if (!(err instanceof GitHubApiError) || err.retryable) {
        // #1065 (the #1060 review): without re-apply (prod) the version stays
        // `committing`: X may already be on develop and the bytes must not be
        // given up. The next claim's ref_observed settles it — on develop:
        // committed, and the repair flips it; not on it: abandoned (the lease
        // differs) and the next attempt builds anew. Shadow is unchanged.
        if (opts.reapplyMax === 0) return stop("ref_update", "ref_update_unknown", true, vid);
        await abandon(vid, "ref_update_unknown");
        return stop("ref_update", "ref_update_unknown", true, vid);
      }
      // GitHub answered and refused (4xx): the ref did not move.
      await abandon(vid, "ref_update_failed");
      return stop("ref_update", `github_${err.status}`, false, vid);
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
    // #1058: no re-apply for this client (prod): the ref moved under the job.
    if (opts.reapplyMax === 0) return stop("ref_update", update.reason, false, vid);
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
  return observeUnresolvedOn(publisher, reader, leaseId, unresolved, "shadow");
}

/** #1058: the same look-up on the channel's own ref (prod: develop, read only). */
export async function observeUnresolvedOn(
  publisher: PublisherBackend,
  reader: GitHubReader,
  leaseId: string,
  unresolved: readonly string[],
  channel: Channel,
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  if (unresolved.length === 0) return null;
  const branch = CHANNEL_REF[channel].slice("refs/heads/".length);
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
  return call(publisher, "ref_observed", { lease_id: leaseId, channel, commits });
}
