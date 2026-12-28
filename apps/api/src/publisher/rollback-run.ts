/**
 * design 57 §7 step 2 in its stage-3 form (#999, D-57-25 ★a): the shadow
 * rollback job. `rollback` (the DO op) already points the shadow channel
 * back to Vp at once, stands the `*` hold and queues the rollback item; this
 * job runs that item to an end. One operator call
 * (`POST /api/publisher-jobs/rollback-run`, PUBLISHER_TOKEN, only while
 * PUBLISHER_ENABLED=1) names the rollback and a finished pipeline run of the
 * Container gate's INGEST form on the develop commit T:
 *
 *   input {channel: "shadow", rollback_id, slot, run_id, manifest_key}
 *   re-read + re-check the ingest run's release   (as ingest-verdict)
 *   rollback_run_precheck                          (shadow, reverting, item pending,
 *                                                   verdict cursor == the DO's cursor)
 *   claim                                          (the rollback item, else defer it back)
 *   App token, `contents: write`
 *     ref_observed for unresolved commits (S6)
 *     rollback_plan_input                          (Vp, the bad versions, their parents)
 *     the manifests' files → planRollbackRevert    (tip = T's served blobs on GitHub)
 *     the ingest form's GitHub checks              (T on develop, cursor ≤ T, release = T)
 *   by the plan (revertOutcome):
 *     stuck                → done(stuck, refused, held_slugs)
 *     restore not empty    → done(stuck): stage 3 has no candidate-form revert gate
 *     held, nothing to restore → done(held, held_slugs)
 *     unchanged            → Vr = T's tree as the ingest form gated it:
 *                              cf/shadow already serves it at the pointer → done(unchanged)
 *                              else commit Vr on [cf/shadow, T] → flip → done
 *                              (the flip clears the `*` hold: finishRollback)
 *
 * Every refusal before the claim writes nothing. After the claim every path
 * ends the item: `done(stuck|held|unchanged|done)`, `done(retry)` (attempts
 * are bounded; when they run out the DO marks the record stuck) or
 * `done(failed)` (the DO marks the record stuck: pointer on Vp, hold kept,
 * alert). The record is never left `reverting` without a live item.
 *
 * Why Vr is T's tree here (D-57-25): the shadow channel serves develop's
 * bytes rebuilt (D-57-9); a shadow theme build or ingest that went bad is
 * undone by serving T again on every path it changed. When T itself still
 * differs from Vp on such a path (develop moved there), restoring Vp's
 * older bytes needs a gate run on the restored tree (the candidate form);
 * the stage-3 Container has no such mode, so the job stops `stuck` and
 * names the paths — never commits bytes no gate saw.
 *
 * Only the shadow channel: the input refuses another channel, the DO's
 * precheck and plan input refuse a non-shadow record, and the commit client
 * only writes `cf/shadow`. Never writes develop, never serves anything.
 */

import { servedThemeSlug } from "@paperpilot/core/served-paths";
import type { PublisherBackend } from "../durable/publisher-object.js";
import { AppConfigError, type PublisherAppConfig, withPublisherJobToken } from "./app-config.js";
import { STAGE3_REF, Stage3CommitClient } from "./commit-client.js";
import { type FetchLike, GitHubApiError, TokenScopeError } from "./github-app.js";
import {
  diffPaths,
  type IngestRunRelease,
  ingestReleaseOnGitHub,
  loadIngestRunRelease,
  servedOf,
} from "./ingest-verdict.js";
import {
  planRollbackRevert,
  type RollbackPlan,
  revertOutcome,
  type VersionFiles,
} from "./plans.js";
import { keepNewestHeld, PUBLISHER_LIMITS, type RollbackJobVersionRow } from "./rules.js";
import {
  parseShadowBuildInput,
  type ReleaseBucket,
  type ShadowBuildInput,
  ShadowBuildRefusal,
  servedBlobsAt,
  writePublisherManifest,
} from "./shadow-build.js";
import { commitVersionToShadow, observeUnresolvedOnShadow } from "./shadow-commit.js";

const SHA1_RE = /^[0-9a-f]{40}$/;
const VERSION_ID_RE = /^v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const ROLLBACK_ID_RE = /^r-[A-Za-z0-9_-]{1,62}$/;
const MAX_MANIFEST_BYTES = 512 * 1024;
/** Bound on the bad versions one stage-3 rollback plans (each costs one R2 read, its parent one more). */
export const MAX_ROLLBACK_BAD_VERSIONS = 30;
const SHADOW_BRANCH = STAGE3_REF.slice("refs/heads/".length);

/** The refusal reason for a plan that would restore bytes T does not serve (stage 3). */
export const RESTORE_NEEDS_CANDIDATE_GATE =
  "stage 3: restoring bytes T does not serve needs the candidate-form revert gate (not built)";
/** The refusal reason when the plan's inputs cannot be read (a pruned row, a missing manifest). */
export const PLAN_INPUT_MISSING = "stage 3: the revert plan's input could not be read";

// ------------------------------------------------------------ the request

export interface RollbackRunInput {
  channel: "shadow";
  rollback_id: string;
  run: ShadowBuildInput;
}

export function parseRollbackRunInput(raw: unknown): RollbackRunInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ShadowBuildRefusal("invalid_body");
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).sort().join(",") !== "channel,manifest_key,rollback_id,run_id,slot")
    throw new ShadowBuildRefusal("invalid_body");
  // #999: prod (or anything else) is refused before any read or write.
  if (r.channel !== "shadow") throw new ShadowBuildRefusal("channel_not_shadow");
  if (typeof r.rollback_id !== "string" || !ROLLBACK_ID_RE.test(r.rollback_id))
    throw new ShadowBuildRefusal("bad_rollback_id");
  const run = parseShadowBuildInput({
    slot: r.slot,
    run_id: r.run_id,
    manifest_key: r.manifest_key,
  });
  return { channel: "shadow", rollback_id: r.rollback_id, run };
}

// ------------------------------------------------------------ the job

export interface RollbackRunDeps {
  publisher: PublisherBackend;
  bucket: ReleaseBucket;
  config: PublisherAppConfig;
  fetch: FetchLike;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  newVersionId?: () => string;
  log?: (message: string) => void;
}

export type RollbackRunOutcome = (
  | {
      ok: true;
      /** `reverted` = Vr committed and flipped; `unchanged` = cf/shadow already served T at Vp. */
      state: "reverted" | "unchanged";
      tip: string;
      version_id: string | null;
      commit_sha: string | null;
      reapplies: number;
      /** The served paths cf/shadow changed by (vs its tip before the job). */
      changed: string[];
      aggregate_changes: string[];
      /** S1: other later versions also changed these paths (logged, Vp still wins). */
      conflicts: number;
      /**
       * #1001 4: the cursor moved cursor → T; the served paths it had and T
       * does not (the ingest verdict's `removed`, clipped to MAX_REPORTED_REMOVED)
       * with their total. Empty when the cursor already was T.
       */
      removed: string[];
      removed_count: number;
    }
  | {
      ok: false;
      stage: "input" | "release" | "precheck" | "claim" | "job";
      error: string;
      detail?: string;
      /** The item's end when one was claimed: stuck / held / retry / failed / defer_<status>. */
      item_outcome?: string;
      /** For `rollback_stuck`: the plan's refusals (path, reason). */
      refused?: Array<{ path: string; reason: string }>;
      /** For `rollback_held` / `rollback_stuck`: the themes held whole (D-57-16). */
      held_slugs?: string[];
    }
) & { rollback_id: string | null };

/** #1001 4: at most this many removed paths ride in the answer. */
export const MAX_REPORTED_REMOVED = 50;

/** #1001 4: what the cursor's move cursor → T dropped (answer only; the verdict gated it). */
function removedNote(
  removed: readonly string[],
  from: string,
  to: string,
): { removed: string[]; removed_count: number } {
  if (from === to) return { removed: [], removed_count: 0 };
  return { removed: removed.slice(0, MAX_REPORTED_REMOVED), removed_count: removed.length };
}

type Unnamed<T> = T extends unknown ? Omit<T, "rollback_id"> : never;
type JobOutcome = Unnamed<RollbackRunOutcome>;

interface DoAnswer {
  status: number;
  body: Record<string, unknown>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

async function call(publisher: PublisherBackend, op: string, body: unknown): Promise<DoAnswer> {
  const res = await publisher(op as never, body);
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: isRecord(parsed) ? parsed : {} };
}

const errorOf = (a: DoAnswer) =>
  typeof a.body.error === "string" ? a.body.error : `http_${a.status}`;

/** A DO refusal inside the token scope (its code is the job's error). */
class JobStop extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(code);
    this.name = "JobStop";
  }
}

function codeOf(err: unknown): { code: string; retryable: boolean; detail: string } {
  if (err instanceof JobStop) return { code: err.code, retryable: err.retryable, detail: "" };
  if (err instanceof ShadowBuildRefusal)
    return { code: err.code, retryable: false, detail: err.detail };
  if (err instanceof GitHubApiError)
    return { code: `github_${err.status}`, retryable: err.retryable, detail: "" };
  if (err instanceof TokenScopeError) return { code: "token_scope", retryable: false, detail: "" };
  if (err instanceof AppConfigError) return { code: err.code, retryable: false, detail: "" };
  return { code: "unexpected", retryable: false, detail: "" };
}

function stamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

function defaultVersionId(now: () => number): () => string {
  return () => {
    const r = new Uint8Array(3);
    crypto.getRandomValues(r);
    return `v-${stamp(now())}-${[...r].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  };
}

/** The DO refusals of the flip after which the item may be handed back. */
const FLIP_RETRYABLE = new Set(["epoch_mismatch", "stale_lease"]);

/** #1003 1: how often one flip is sent while no answer comes back. */
export const FLIP_ATTEMPTS = 3;
const FLIP_RESEND_MS = 200;

/**
 * #1003 1: the flip, sent again when its answer was lost (the call threw, or
 * a 5xx: the DO may or may not have applied it). The DO answers the same
 * flip again with ok, so a repeat either applies it or confirms it. A
 * refusal (4xx) is an answer and is never repeated.
 */
async function flipUntilAnswered(
  deps: RollbackRunDeps,
  body: { lease_id: string; version_id: string; expected_epoch: number },
): Promise<DoAnswer> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last: DoAnswer = { status: 503, body: {} };
  for (let attempt = 0; attempt < FLIP_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await sleep(FLIP_RESEND_MS * attempt);
    try {
      last = await call(deps.publisher, "flip", body);
      if (last.status < 500) return last;
    } catch {
      last = { status: 503, body: {} };
    }
  }
  // Still unknown: the caller hands the item back, never `failed` on a guess.
  return { ...last, body: { error: "no_answer", ...last.body } };
}

interface ClaimedItem {
  item_id: string;
  kind: string;
  channel?: string;
  payload: Record<string, unknown>;
}

// ------------------------------------------------------------ the plan's input

/** A version's served files (path → git blob id) and its parent, from its manifest in R2. */
interface ManifestFiles {
  files: Record<string, string>;
  parent: string | null;
}

/**
 * The manifest of a shadow version as the Publisher wrote it (the files the
 * DO checked at `prepare_commit`): same version id and channel as the row,
 * every entry a git blob id. Null when missing or not that shape (the plan
 * then stops `stuck`; nothing is guessed).
 */
async function manifestFiles(
  bucket: ReleaseBucket,
  row: RollbackJobVersionRow | null,
): Promise<ManifestFiles | null> {
  if (row === null || row.manifest_key === null) return null;
  const o = await bucket.get(row.manifest_key);
  if (o === null) return null;
  if (typeof o.size === "number" && o.size > MAX_MANIFEST_BYTES) return null;
  const text = await o.text();
  if (new TextEncoder().encode(text).byteLength > MAX_MANIFEST_BYTES) return null;
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(m) || m.schema !== "paperpilot-release-v1") return null;
  if (m.version_id !== row.version_id || m.channel !== "shadow") return null;
  if (!isRecord(m.files)) return null;
  const files: Record<string, string> = {};
  for (const [p, e] of Object.entries(m.files)) {
    if (!isRecord(e) || typeof e.git_blob !== "string" || !SHA1_RE.test(e.git_blob)) return null;
    files[p] = e.git_blob;
  }
  const parent = m.parent_version_id;
  if (parent !== null && (typeof parent !== "string" || !VERSION_ID_RE.test(parent))) return null;
  return { files, parent: parent as string | null };
}

interface PlanInput {
  rollback_id: string;
  to_version_id: string;
  slug: string | null;
  target: RollbackJobVersionRow | null;
  bad: Array<{ version_id: string; row: RollbackJobVersionRow | null }>;
}

function parsePlanInput(body: Record<string, unknown>): PlanInput | null {
  const r = body.rollback;
  if (!isRecord(r) || typeof r.rollback_id !== "string" || typeof r.to_version_id !== "string")
    return null;
  if (!Array.isArray(body.bad)) return null;
  return {
    rollback_id: r.rollback_id,
    to_version_id: r.to_version_id,
    slug: typeof r.slug === "string" ? r.slug : null,
    target: isRecord(body.target) ? (body.target as unknown as RollbackJobVersionRow) : null,
    bad: (body.bad as unknown[]).filter(isRecord).map((b) => ({
      version_id: String(b.version_id),
      row: isRecord(b.row) ? (b.row as unknown as RollbackJobVersionRow) : null,
    })),
  };
}

type Planned =
  | { kind: "stuck"; refused: Array<{ path: string; reason: string }>; held: string[] }
  | { kind: "held"; held: string[] }
  | { kind: "unchanged"; plan: RollbackPlan }
  | {
      kind: "committed";
      plan: RollbackPlan;
      version_id: string;
      commit_sha: string;
      reapplies: number;
      changed: string[];
      aggregate_changes: string[];
    };

/**
 * Vp's files, each bad version's files and its parent's (the version it was
 * built on, named by its manifest; a parent outside the rollback is read with
 * a second `rollback_plan_input`). Null + the reason when any input is missing.
 */
async function planFiles(
  deps: RollbackRunDeps,
  lease: string,
  input: PlanInput,
): Promise<{ target: Record<string, string>; bad: VersionFiles[] } | { missing: string }> {
  if (input.bad.length === 0) return { missing: "no bad versions" };
  if (input.bad.length > MAX_ROLLBACK_BAD_VERSIONS)
    return { missing: `${input.bad.length} bad versions > ${MAX_ROLLBACK_BAD_VERSIONS}` };
  const target = await manifestFiles(deps.bucket, input.target);
  if (target === null) return { missing: `target ${input.to_version_id}` };
  const known = new Map<string, ManifestFiles>([[input.to_version_id, target]]);
  const bad: Array<{ id: string; kind: VersionFiles["kind"]; m: ManifestFiles }> = [];
  for (const b of input.bad) {
    const m = await manifestFiles(deps.bucket, b.row);
    if (m === null || b.row === null) return { missing: `bad version ${b.version_id}` };
    known.set(b.version_id, m);
    bad.push({ id: b.version_id, kind: b.row.kind, m });
  }
  const unknownParents = [
    ...new Set(bad.map((b) => b.m.parent).filter((p): p is string => p !== null && !known.has(p))),
  ];
  if (unknownParents.length > 0) {
    const more = await call(deps.publisher, "rollback_plan_input", {
      lease_id: lease,
      version_ids: unknownParents,
    });
    if (more.status !== 200) throw new JobStop(`plan_input_${errorOf(more)}`, false);
    const rows = isRecord(more.body.versions) ? more.body.versions : {};
    for (const id of unknownParents) {
      const row = isRecord(rows[id]) ? (rows[id] as unknown as RollbackJobVersionRow) : null;
      const m = await manifestFiles(deps.bucket, row);
      if (m === null) return { missing: `parent version ${id}` };
      known.set(id, m);
    }
  }
  return {
    target: target.files,
    bad: bad.map((b) => ({
      version_id: b.id,
      kind: b.kind,
      files: b.m.files,
      // The very first version of the channel has no parent: every path counts as changed.
      parent_files: b.m.parent === null ? {} : known.get(b.m.parent)!.files,
    })),
  };
}

// ------------------------------------------------------------ entry

/**
 * One stage-3 rollback job (see the file comment). Refusals before the
 * claim write nothing; after the claim the item always ends.
 */
export async function runRollbackRun(
  deps: RollbackRunDeps,
  rawInput: unknown,
): Promise<RollbackRunOutcome> {
  let input: RollbackRunInput;
  try {
    input = parseRollbackRunInput(rawInput);
  } catch (err) {
    return { ok: false, stage: "input", error: codeOf(err).code, rollback_id: null };
  }
  const named = (o: JobOutcome): RollbackRunOutcome => ({ ...o, rollback_id: input.rollback_id });
  let release: IngestRunRelease;
  try {
    release = await loadIngestRunRelease(deps.bucket, input.run);
  } catch (err) {
    const c = codeOf(err);
    return named({
      ok: false,
      stage: "release",
      error: c.code,
      ...(c.detail ? { detail: c.detail } : {}),
    });
  }
  const pre = await call(deps.publisher, "rollback_run_precheck", {
    rollback_id: input.rollback_id,
  });
  if (pre.status !== 200) return named({ ok: false, stage: "precheck", error: errorOf(pre) });
  // The verdict's G4(a) range (cursor..T) must be the DO's own cursor (as ingest-verdict).
  const preCursor = typeof pre.body.cursor === "string" ? pre.body.cursor : null;
  if (preCursor === null) return named({ ok: false, stage: "precheck", error: "cursor_unset" });
  if (release.cursor !== preCursor) {
    return named({
      ok: false,
      stage: "precheck",
      error: "cursor_mismatch",
      detail: `do ${preCursor.slice(0, 12)} verdict ${release.cursor.slice(0, 12)}`,
    });
  }
  const claimed = await call(deps.publisher, "claim", { channel: "shadow" });
  if (claimed.status !== 200) return named({ ok: false, stage: "claim", error: errorOf(claimed) });
  if (!isRecord(claimed.body.item)) {
    return named({
      ok: false,
      stage: "claim",
      error: typeof claimed.body.reason === "string" ? claimed.body.reason : "no_item",
    });
  }
  const item = claimed.body.item as unknown as ClaimedItem;
  const lease = claimed.body.lease_id as string;
  if (
    item.kind !== "rollback" ||
    item.channel !== "shadow" ||
    item.payload.rollback_id !== input.rollback_id
  ) {
    // Another item (a race after the precheck): hand it back untouched (no attempt used).
    const d = await call(deps.publisher, "defer", { lease_id: lease, reason: "not_this_rollback" });
    return named({
      ok: false,
      stage: "claim",
      error: "claimed_another_item",
      detail: `${item.kind} ${item.item_id}`,
      item_outcome: `defer_${d.status}`,
    });
  }
  return named(
    await runClaimed(deps, {
      item,
      lease,
      epoch: claimed.body.epoch as number,
      cursor: typeof claimed.body.cursor === "string" ? claimed.body.cursor : null,
      pointerCommit:
        typeof claimed.body.pointer_commit === "string" ? claimed.body.pointer_commit : null,
      release,
      holds: Array.isArray(claimed.body.holds)
        ? (claimed.body.holds as Array<{ slug?: unknown }>).map((h) => String(h.slug))
        : [],
      unresolved: Array.isArray(claimed.body.unresolved_commits)
        ? (claimed.body.unresolved_commits as string[])
        : [],
    }),
  );
}

async function runClaimed(
  deps: RollbackRunDeps,
  job: {
    item: ClaimedItem;
    lease: string;
    epoch: number;
    cursor: string | null;
    pointerCommit: string | null;
    release: IngestRunRelease;
    holds: string[];
    unresolved: string[];
  },
): Promise<JobOutcome> {
  const { publisher } = deps;
  const log = deps.log ?? (() => {});
  const rel = job.release;
  const T = rel.tip;
  const end = async (
    outcome: "retry" | "failed",
    error: string,
    detail = "",
    plan?: { refused: Array<{ path: string; reason: string }>; held: string[] },
  ): Promise<JobOutcome> => {
    // `failed` on a rollback item = the DO marks the record stuck (Vp, hold kept, alert).
    // #1001 2: a refused stuck|held hands its plan to the failed end (record + alert).
    const max = PUBLISHER_LIMITS.maxHeldSlugs;
    const d = await call(publisher, "done", {
      lease_id: job.lease,
      outcome,
      // #1024 2: held themes are cut like the DO cuts them (the last ones stay).
      ...(plan
        ? { refused: plan.refused.slice(0, max), held_slugs: keepNewestHeld(plan.held) }
        : {}),
    });
    log(`publisher rollback-run: ${job.item.item_id} ${outcome} (${error})`);
    return {
      ok: false,
      stage: "job",
      error,
      ...(detail ? { detail } : {}),
      item_outcome: d.status === 200 ? outcome : `${outcome}_${errorOf(d)}`,
      ...(plan ? { refused: plan.refused, held_slugs: plan.held } : {}),
    };
  };
  // The cursor moved between the precheck and the claim: nothing written, run again.
  if (job.cursor === null || rel.cursor !== job.cursor) return end("retry", "cursor_moved");
  const cursor = job.cursor;
  const newVersionId = deps.newVersionId ?? defaultVersionId(deps.now);
  let planned: Planned;
  try {
    planned = await withPublisherJobToken(
      deps.config,
      "shadow_commit",
      { fetch: deps.fetch, nowMs: deps.now() },
      async (token): Promise<Planned> => {
        const client = new Stage3CommitClient(deps.fetch, token, deps.config.repo);
        if (job.unresolved.length > 0) {
          await observeUnresolvedOnShadow(publisher, client, job.lease, job.unresolved);
        }
        const pin = await call(publisher, "rollback_plan_input", { lease_id: job.lease });
        if (pin.status !== 200) throw new JobStop(`plan_input_${errorOf(pin)}`, false);
        const input = parsePlanInput(pin.body);
        if (input === null) throw new JobStop("plan_input_invalid", false);
        // The ingest form's checks on GitHub (T on develop, cursor ≤ T, the release is T).
        const { atT, aggregate_changes, changes } = await ingestReleaseOnGitHub(
          client,
          deps.bucket,
          rel,
          cursor,
        );
        const files = await planFiles(deps, job.lease, input);
        if ("missing" in files) {
          return {
            kind: "stuck",
            refused: [{ path: files.missing, reason: PLAN_INPUT_MISSING }],
            held: [],
          };
        }
        const tip = Object.fromEntries([...atT].map(([p, b]) => [p, b.sha]));
        const plan = planRollbackRevert({
          target: files.target,
          bad: files.bad,
          tip,
          slug: input.slug,
        });
        const outcome = revertOutcome(plan);
        const restore = Object.keys(plan.restore).sort();
        if (outcome === "stuck") {
          return {
            kind: "stuck",
            refused: [
              ...plan.refuse,
              ...restore.map((path) => ({ path, reason: RESTORE_NEEDS_CANDIDATE_GATE })),
            ],
            held: [...plan.held_slugs],
          };
        }
        if (restore.length > 0) {
          // revert (or held with a partial restore): Vp's older bytes are not T's.
          return {
            kind: "stuck",
            refused: restore.map((path) => ({ path, reason: RESTORE_NEEDS_CANDIDATE_GATE })),
            held: [...plan.held_slugs],
          };
        }
        if (outcome === "held") return { kind: "held", held: [...plan.held_slugs] };
        // unchanged: on every path a bad version changed, T serves Vp's bytes. Vr = T's tree.
        const shadowTip = await client.branchTip(SHADOW_BRANCH);
        const atShadow = shadowTip === null ? null : await servedBlobsAt(client, shadowTip);
        const next = servedOf(rel.files);
        const changed = atShadow === null ? [...next.keys()].sort() : diffPaths(atShadow, next);
        if (changed.length === 0 && shadowTip !== null && shadowTip === job.pointerCommit) {
          return { kind: "unchanged", plan };
        }
        // Themes Vr flips: vs cf/shadow's tip AND vs the pointer's commit (Vp).
        const atPointer =
          job.pointerCommit === null ? null : await servedBlobsAt(client, job.pointerCommit);
        const vsPointer = atPointer === null ? [...next.keys()] : diffPaths(atPointer, next);
        const themes = [
          ...new Set(
            [...changed, ...vsPointer].map((p) => servedThemeSlug(p)).filter((x) => x !== null),
          ),
        ].sort() as string[];
        const held = themes.filter((x) => job.holds.includes(x));
        if (held.length > 0) throw new ShadowBuildRefusal("theme_held", held.join(","));
        const out = await commitVersionToShadow(publisher, client, {
          lease_id: job.lease,
          kind: "rollback",
          base_tip: T,
          label: "rollback",
          changes,
          themes,
          gate: rel.gate,
          // cursor ≤ T was checked above (the flip moves the cursor to T, D-57-20).
          cursor_from: cursor,
          aggregates_unverified: aggregate_changes,
          newVersionId,
          writeManifest: (vid, dataCommit) => {
            if (!VERSION_ID_RE.test(vid)) throw new TypeError("bad version id");
            return writePublisherManifest(
              deps,
              { manifest: { ...rel.manifest, kind: "rollback" } },
              {
                versionId: vid,
                dataCommit,
                epoch: job.epoch,
                parent: input.to_version_id,
                queueItemId: job.item.item_id,
                requestId: null,
              },
            );
          },
          ...(deps.sleep ? { sleep: deps.sleep } : {}),
          ...(deps.random ? { random: deps.random } : {}),
        });
        if (!out.ok) throw new JobStop(out.reason, out.retryable);
        return {
          kind: "committed",
          plan,
          version_id: out.version_id,
          commit_sha: out.commit_sha,
          reapplies: out.reapplies,
          changed,
          aggregate_changes,
        };
      },
    );
  } catch (err) {
    const c = codeOf(err);
    return end(c.retryable ? "retry" : "failed", c.code, c.detail);
  }
  switch (planned.kind) {
    case "stuck": {
      // The DO keeps at most maxHeldSlugs refusals / held themes (a longer list = 400).
      // #1024 2: the held themes are cut like the DO cuts them (the last ones stay).
      const max = PUBLISHER_LIMITS.maxHeldSlugs;
      const d = await call(publisher, "done", {
        lease_id: job.lease,
        outcome: "stuck",
        refused: planned.refused.slice(0, max),
        held_slugs: keepNewestHeld(planned.held),
      });
      if (d.status !== 200)
        return end("failed", `stuck_${errorOf(d)}`, "", {
          refused: planned.refused,
          held: planned.held,
        });
      log(`publisher rollback-run: ${job.item.item_id} stuck (${planned.refused.length} refused)`);
      return {
        ok: false,
        stage: "job",
        error: "rollback_stuck",
        item_outcome: "stuck",
        refused: planned.refused,
        held_slugs: planned.held,
      };
    }
    case "held": {
      const d = await call(publisher, "done", {
        lease_id: job.lease,
        outcome: "held",
        held_slugs: planned.held,
      });
      if (d.status !== 200)
        return end("failed", `held_${errorOf(d)}`, "", { refused: [], held: planned.held });
      return {
        ok: false,
        stage: "job",
        error: "rollback_held",
        item_outcome: "held",
        held_slugs: planned.held,
      };
    }
    case "unchanged": {
      // The internal done: the cursor proof (cursor ≤ T, checked on GitHub) moves it to T.
      const d = await call(publisher, "done_internal", {
        lease_id: job.lease,
        outcome: "unchanged",
        tip: T,
        cursor_from: cursor,
      });
      if (d.status !== 200) {
        const code = errorOf(d);
        return end(code === "cursor_moved" ? "retry" : "failed", `unchanged_${code}`);
      }
      return {
        ok: true,
        state: "unchanged",
        tip: T,
        version_id: null,
        commit_sha: null,
        reapplies: 0,
        changed: [],
        aggregate_changes: [],
        conflicts: planned.plan.conflicts.length,
        ...removedNote(rel.removed, cursor, T),
      };
    }
    case "committed": {
      const f = await flipUntilAnswered(deps, {
        lease_id: job.lease,
        version_id: planned.version_id,
        expected_epoch: job.epoch,
      });
      if (f.status !== 200) {
        // Vr stays committed and is never repaired (a rollback version flips only in its
        // job, condition 5); a retry builds Vr' from the then-tip.
        const code = errorOf(f);
        return end(
          f.status >= 500 || FLIP_RETRYABLE.has(code) ? "retry" : "failed",
          `flip_${code}`,
        );
      }
      const d = await call(publisher, "done", { lease_id: job.lease, outcome: "done" });
      if (d.status !== 200) return { ok: false, stage: "job", error: `done_${errorOf(d)}` };
      log(`publisher rollback-run: ${job.item.item_id} reverted → ${planned.version_id}`);
      return {
        ok: true,
        state: "reverted",
        tip: T,
        version_id: planned.version_id,
        commit_sha: planned.commit_sha,
        reapplies: planned.reapplies,
        changed: planned.changed,
        aggregate_changes: planned.aggregate_changes,
        conflicts: planned.plan.conflicts.length,
        ...removedNote(rel.removed, cursor, T),
      };
    }
  }
}
