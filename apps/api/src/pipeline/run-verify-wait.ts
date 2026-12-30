// #1044 second half (design 57 §19.7.3, `verify.prefetch`): the verify run V
// starts TOGETHER with the theme build A (A on `verify_slot`, V on the other
// slot), fetches and restores T while A generates, and waits for A's release.
// Once A's DO-written run manifest exists, the first half's resolver
// (run-verify.ts resolveVerifySource) runs unchanged on the key A's
// (slot, runId, startedAt) names, and only then does the run-result host
// serve A's release to V. The pair is recorded by V's Durable Object; no
// Container request can name A, end the wait or set the marker.
//
// How V's side learns A's outcome across slots (the trust split):
//  - LIVENESS comes from A's own Durable Object, read DO-to-DO
//    (`verifyPeek` on the slot's object, idFromName(slot)): whether A's record
//    is the stored one, open, summarized, ended, its run manifest written, or
//    whether A's runId was consumed and another run took the slot. R2 alone
//    cannot tell a running A apart from one that was stopped, refused or never came:
//    a run that ends without a summary writes no run manifest at all.
//  - CONTENT comes from R2 only, exactly as in the first half: A's run
//    manifest and release, both written by A's Durable Object. A's peek
//    answer never makes a release acceptable; it only decides when to look
//    and when to give up.
//  - The wrapper polls `GET /v1/verify/manifest` every VERIFY_POLL_MS; each
//    poll makes V's DO peek A once. V's alarm does the same every
//    PIPELINE_SETTLE_MS, so V also ends when its wrapper stops polling.
//
// Pure (no `cloudflare:workers` import) so it is unit-tested in Node.

import {
  isPipelineSlot,
  PIPELINE_MAX_RUN_MS,
  PIPELINE_ROUTED_MAX_RUN_MS,
  type PipelineSlot,
} from "./container-env.js";
import { type CandidateSkipReason, candidateIdentity } from "./run-candidate.js";
import { PIPELINE_MANIFEST_NAME, shadowPrefix } from "./run-output.js";
import { releaseIdentity } from "./run-release.js";
import {
  readObjectBytes,
  resolveVerifyCandidate,
  resolveVerifySource,
  VERIFY_RUN_MANIFEST_MAX_BYTES,
  type VerifyBucket,
  type VerifyLookup,
  type VerifyMarker,
  type VerifyWaitEndError,
  verifySourceForRun,
} from "./run-verify.js";

/** The wrapper's poll interval (also the 202's `retryAfter`). */
export const VERIFY_POLL_MS = 5_000;
/** A's runId must be consumed on its slot (its start got past the checks) this soon after V's start. */
export const VERIFY_APPEAR_MS = 5 * 60_000;
/**
 * After A's runId was consumed, its record must exist this soon (container-run
 * PIPELINE_START_STEP_TIMEOUT_MS × 2: the intercept registration and the record
 * write each bounded; pinned equal by a test).
 */
export const VERIFY_START_WINDOW_MS = 2 * 120_000;
/** The bound past A's own ceiling (A's lane limit = PIPELINE_MAX_RUN_MS, both lanes). */
export const VERIFY_WAIT_GRACE_MS = 5 * 60_000;
/** A summarized: its release and run manifest are written within this (drain 60 s + R2). */
export const VERIFY_FINALIZE_MS = 3 * 60_000;
/** The longest wait from V's start: A appears as late as allowed and runs to its ceiling. */
export const VERIFY_WAIT_MAX_MS =
  VERIFY_APPEAR_MS + VERIFY_START_WINDOW_MS + PIPELINE_MAX_RUN_MS + VERIFY_WAIT_GRACE_MS;
/**
 * From the moment A's release was resolved, V's own work (candidate objects,
 * the gate's 30-min command budget, the release upload) must end within this.
 */
export const VERIFY_POST_WAIT_MS = 45 * 60_000;
/** The ceiling of a prefetch V (instead of PIPELINE_MAX_RUN_MS): the longest wait + its work. */
export const PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS = VERIFY_WAIT_MAX_MS + VERIFY_POST_WAIT_MS;
/**
 * #1052 (D-57-3): a paired candidate A serves a request, and a request that
 * is not visible 30 min after it started is failed and reported (D-57-3 ★a).
 * So a V that gates A's ungated candidate waits until A's start + 30 min at
 * most — not until A's own 90-min ceiling: past it the request has failed,
 * and a verdict would only be an observation. A's own ceiling is unchanged.
 */
export const VERIFY_CANDIDATE_REQUEST_MS = 30 * 60_000;
/** #1052: the longest wait of a candidate V from its start (A appears late, then the request bound). */
export const VERIFY_CANDIDATE_WAIT_MAX_MS =
  VERIFY_APPEAR_MS + VERIFY_START_WINDOW_MS + VERIFY_CANDIDATE_REQUEST_MS;
/** #1052: a candidate V's ceiling (84 min: below every other form's 90). */
export const PIPELINE_VERIFY_CANDIDATE_MAX_RUN_MS =
  VERIFY_CANDIDATE_WAIT_MAX_MS + VERIFY_POST_WAIT_MS;
/** After the DO ended the wait, a Container still running this long is destroyed by the alarm. */
export const VERIFY_END_GRACE_MS = 60_000;
/**
 * A prefetch V is refused when A's own end lies this long before V's start: V
 * starts together with A, so a successful A cannot end before V began. An A
 * that did is an old run of the same runId's slot, not the build being verified.
 */
export const VERIFY_STALE_SOURCE_MS = 10 * 60_000;
/** The R2 reads of one wait step (A's run manifest, the resolver's reads) are bounded together by this. */
export const VERIFY_RESOLVE_TIMEOUT_MS = 30_000;
/** One peek of A's Durable Object (a failed or slow one is retried at the next poll). */
export const VERIFY_PEEK_TIMEOUT_MS = 10_000;

/** Why the DO ended a wait (no release; the slot is freed). Every resolver
 * refusal but `verify_check_failed` (R2 blinked: the wait goes on), plus
 * `verify_source_replaced` and `verify_wait_timeout`. */
export type VerifyWaitError = VerifyWaitEndError;

/** V's wait, in V's run record (the DO's own; never set from a Container request). */
export interface VerifyWaitRecord {
  /** Peeks of A (polls + alarms) and those that failed. */
  polls: number;
  peek_failures: number;
  /** First peek that saw A's record or A's consumed runId (V's DO clock). */
  source_seen_at?: number;
  /** A's startedAt (A's record), once seen. */
  source_started_at?: number;
  /**
   * First peek that saw A's summary recorded (or its run manifest, which
   * implies it). Stamped before the manifest branch, so it exists even when
   * the first peek to see A's summary already sees the manifest too. First
   * seen wins: a concurrent step cannot move or lose it.
   */
  source_summary_seen_at?: number;
  /**
   * The last peek of A that saw NO summary (A's record, open). A's real
   * summary lies in (source_summary_unseen_at, source_summary_seen_at]: the
   * bracket of L2's start. Absent when the first peek of A already saw the
   * summary (A finished before V's restore ended: L2 then only has an upper
   * bound).
   */
  source_summary_unseen_at?: number;
  /** A's release resolved (the marker is in the record from here on). */
  resolved_at?: number;
  /** The DO ended the wait (`error` says why). */
  ended_at?: number;
  error?: VerifyWaitError;
  /**
   * #1052: with `error: "verify_source_candidate_skipped"`, why A's DO wrote
   * no candidate (A's run manifest): what A's own gate would have been the
   * first to show is now visible from V.
   */
  source_reason?: CandidateSkipReason;
  /** V's own summary arrived (L2: summary_at − source_summary_seen_at). */
  summary_at?: number;
}

/** The part of a run record the wait reads. */
export interface VerifyWaitRunRecord {
  runId: string;
  startedAt: number;
  endedAt?: number;
  summary?: unknown;
  gatePhaseAt?: number;
  gate?: {
    tip: string;
    /** #1052: T's tree (a candidate's `base_tree` must be it). */
    tree?: string;
    mode?: string;
    prefetch?: true;
    verify_run?: string;
    verify_slot?: PipelineSlot;
    verify_source?: "candidate";
  };
  verify?: VerifyMarker;
  verifyWait?: VerifyWaitRecord;
  /** #1108: started by RoutedRuns (its own, shorter ceiling). */
  routed?: { request_id: string };
}

/** #1052: a verify record whose source is A's ungated candidate. */
export function isCandidateSourceRecord(r: Pick<VerifyWaitRunRecord, "gate"> | null): boolean {
  return r?.gate?.mode === "verify" && r.gate.verify_source === "candidate";
}

/** A prefetch verify record (the start body's `gate.prefetch: true`). */
export function isPrefetchRecord(r: Pick<VerifyWaitRunRecord, "gate"> | null): boolean {
  return r?.gate?.mode === "verify" && r.gate.prefetch === true;
}

/**
 * The run's hard ceiling. Every form but a prefetch V: startedAt +
 * PIPELINE_MAX_RUN_MS (unchanged). A prefetch V: startedAt +
 * PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS while it waits, and once A's release is
 * resolved min(that, resolved_at + VERIFY_POST_WAIT_MS): its own work counts
 * from the moment its input exists, never from A's clock.
 * #1108: a routed run of any form also never outlives startedAt +
 * PIPELINE_ROUTED_MAX_RUN_MS.
 */
export function runCeiling(
  r: Pick<VerifyWaitRunRecord, "startedAt" | "gate" | "routed"> & {
    verifyWait?: VerifyWaitRecord;
  },
): number {
  const ceiling = formCeiling(r);
  return r.routed === undefined
    ? ceiling
    : Math.min(ceiling, r.startedAt + PIPELINE_ROUTED_MAX_RUN_MS);
}

function formCeiling(
  r: Pick<VerifyWaitRunRecord, "startedAt" | "gate"> & { verifyWait?: VerifyWaitRecord },
): number {
  if (!isPrefetchRecord(r)) return r.startedAt + PIPELINE_MAX_RUN_MS;
  const longest =
    r.startedAt +
    (isCandidateSourceRecord(r)
      ? PIPELINE_VERIFY_CANDIDATE_MAX_RUN_MS
      : PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS);
  const resolved = r.verifyWait?.resolved_at;
  return resolved === undefined ? longest : Math.min(longest, resolved + VERIFY_POST_WAIT_MS);
}

/**
 * The wait's deadline: A's ceiling + the grace once A is seen, never past V's
 * longest wait. #1052: for a candidate source, A's start + the 30-min request
 * bound (D-57-3), never past V's start + VERIFY_CANDIDATE_WAIT_MAX_MS.
 */
export function verifyWaitDeadline(
  vStartedAt: number,
  wait: VerifyWaitRecord,
  candidate = false,
): number {
  const a = wait.source_started_at;
  if (candidate) {
    const longest = vStartedAt + VERIFY_CANDIDATE_WAIT_MAX_MS;
    return a === undefined ? longest : Math.min(longest, a + VERIFY_CANDIDATE_REQUEST_MS);
  }
  const longest = vStartedAt + VERIFY_WAIT_MAX_MS;
  return a === undefined
    ? longest
    : Math.min(longest, a + PIPELINE_MAX_RUN_MS + VERIFY_WAIT_GRACE_MS);
}

// ------------------------------------------------------------ A's side

/** A's Durable Object's answer about `runId` (read-only, numbers and flags). */
export interface VerifyPeek {
  /** A's record when it is the stored one, else null. */
  run: null | {
    startedAt: number;
    tip: string | null;
    /** A theme build that gates (no mode, no snapshot): the only kind with a usable release. */
    theme_build: boolean;
    /**
     * #1052: present (true) ONLY for a candidate-mode theme build
     * (`gate.mode: "candidate"`, no snapshot); absent otherwise, so every
     * other run's answer is the #1044 one byte for byte.
     */
    candidate?: true;
    ended: boolean;
    summary: boolean;
    /** When A ended (A's record), else null. */
    ended_at: number | null;
    /** A's run manifest is written (its release step finished before it). */
    manifest: boolean;
  };
  /** When A's runId was consumed on this slot (its start got past the checks), else null. */
  consumed_at: number | null;
  /** The stored record's startedAt when it is ANOTHER run, else null. */
  other_started_at: number | null;
}

/** The peek answer of the slot's DO (pure; `record` is its stored run). */
export function peekVerifySource(
  record: {
    runId: string;
    startedAt: number;
    endedAt?: number;
    summary?: unknown;
    manifestKey?: string;
    snapshot?: unknown;
    gate?: { tip?: string; mode?: string };
  } | null,
  runId: string,
  consumedAt: number | null,
): VerifyPeek {
  const consumed_at =
    typeof consumedAt === "number" && Number.isFinite(consumedAt) ? consumedAt : null;
  if (record === null) return { run: null, consumed_at, other_started_at: null };
  if (record.runId !== runId) return { run: null, consumed_at, other_started_at: record.startedAt };
  return {
    run: {
      startedAt: record.startedAt,
      tip: typeof record.gate?.tip === "string" ? record.gate.tip : null,
      theme_build:
        record.gate !== undefined &&
        record.gate.mode === undefined &&
        record.snapshot === undefined,
      ...(record.gate?.mode === "candidate" && record.snapshot === undefined
        ? { candidate: true as const }
        : {}),
      ended: record.endedAt !== undefined,
      summary: record.summary !== undefined,
      ended_at: record.endedAt ?? null,
      manifest: record.manifestKey !== undefined,
    },
    consumed_at,
    other_started_at: null,
  };
}

// ------------------------------------------------------------ the decision

export type VerifyWaitStep =
  | { kind: "wait"; patch: Partial<VerifyWaitRecord> }
  | { kind: "resolve"; startedAt: number | null; final: boolean; patch: Partial<VerifyWaitRecord> }
  | { kind: "end"; error: VerifyWaitError; patch: Partial<VerifyWaitRecord> };

/**
 * One step of the wait from one peek (null = the peek failed). `resolve`
 * reads R2 with the first half's resolver; `final` = its `missing` answer
 * ends the wait (otherwise A may still be writing).
 */
export function decideVerifyWait(input: {
  now: number;
  vStartedAt: number;
  tip: string;
  wait: VerifyWaitRecord;
  peek: VerifyPeek | null;
  /** #1052: V gates A's ungated candidate (A must be a candidate-mode build). */
  candidate?: boolean;
}): VerifyWaitStep {
  const { now, vStartedAt, wait, peek } = input;
  const candidate = input.candidate === true;
  const patch: Partial<VerifyWaitRecord> = { polls: wait.polls + 1 };
  const timedOut = (w: VerifyWaitRecord) => now >= verifyWaitDeadline(vStartedAt, w, candidate);
  if (peek === null) {
    patch.peek_failures = wait.peek_failures + 1;
    return timedOut(wait)
      ? { kind: "end", error: "verify_wait_timeout", patch }
      : { kind: "wait", patch };
  }
  const run = peek.run;
  if (run !== null) {
    if (wait.source_seen_at === undefined) patch.source_seen_at = now;
    patch.source_started_at = run.startedAt;
    const seen = { ...wait, ...patch };
    // #1052: a candidate V needs a candidate-mode A; a release V a gating one.
    if (candidate ? run.candidate !== true : !run.theme_build)
      return { kind: "end", error: "verify_source_invalid", patch };
    if (run.tip !== input.tip) return { kind: "end", error: "verify_source_mismatch", patch };
    // A finished long before V started: not the build V was started with.
    if (typeof run.ended_at === "number" && run.ended_at + VERIFY_STALE_SOURCE_MS < vStartedAt)
      return { kind: "end", error: "verify_prefetch_stale_source", patch };
    // L2's start: stamped before any branch below (a manifest implies a summary).
    if (run.summary || run.manifest) {
      if (wait.source_summary_seen_at === undefined) patch.source_summary_seen_at = now;
    } else if (wait.source_summary_seen_at === undefined) {
      patch.source_summary_unseen_at = now;
    }
    if (run.manifest) return { kind: "resolve", startedAt: run.startedAt, final: true, patch };
    if (run.summary) {
      const since = wait.source_summary_seen_at ?? now;
      if (now >= since + VERIFY_FINALIZE_MS)
        return { kind: "resolve", startedAt: run.startedAt, final: true, patch };
    } else if (run.ended) {
      // Failed, stopped or timed out before any summary: no release can follow.
      return { kind: "end", error: "verify_source_not_passed", patch };
    }
    return timedOut(seen)
      ? { kind: "end", error: "verify_wait_timeout", patch }
      : { kind: "wait", patch };
  }
  if (peek.consumed_at !== null) {
    if (wait.source_seen_at === undefined) patch.source_seen_at = now;
    // A ran on the slot and another run started after it: A has ended; its
    // release (if any) is in R2 and the resolver's answer is final.
    if (peek.other_started_at !== null && peek.other_started_at >= peek.consumed_at)
      return { kind: "resolve", startedAt: wait.source_started_at ?? null, final: true, patch };
    // A's start passed its checks but its record is not there (yet): the
    // start is in progress, or it failed before the record (nothing ran).
    if (now >= peek.consumed_at + VERIFY_START_WINDOW_MS)
      return { kind: "end", error: "verify_source_missing", patch };
    return timedOut({ ...wait, ...patch })
      ? { kind: "end", error: "verify_wait_timeout", patch }
      : { kind: "wait", patch };
  }
  // A never got past its start's checks on that slot.
  if (wait.source_seen_at !== undefined)
    // Seen before, gone now with no trace: the slot's object lost it (only a
    // tombstone prune could do that): fail closed.
    return { kind: "end", error: "verify_source_replaced", patch };
  if (peek.other_started_at !== null && peek.other_started_at >= vStartedAt)
    return { kind: "end", error: "verify_source_replaced", patch };
  if (now >= vStartedAt + VERIFY_APPEAR_MS)
    return { kind: "end", error: "verify_source_missing", patch };
  return { kind: "wait", patch };
}

// ------------------------------------------------------------ the orchestration

export type VerifyWaitAnswer =
  /** Not a waiting prefetch run (the first half's lookup answers). */
  | { state: "not_waiting" }
  | { state: "waiting"; retryAfterMs: number }
  | { state: "ended"; error: VerifyWaitError };

export interface VerifyWaitStore<R extends VerifyWaitRunRecord> {
  get(): Promise<R | null>;
  put(record: R): Promise<void>;
  setAlarm(at: number): Promise<void>;
}

function waiting(r: VerifyWaitRunRecord | null, runId: string): boolean {
  return (
    r !== null &&
    r.runId === runId &&
    isPrefetchRecord(r) &&
    r.endedAt === undefined &&
    r.verify === undefined &&
    r.verifyWait !== undefined &&
    r.verifyWait.ended_at === undefined &&
    r.summary === undefined &&
    r.gatePhaseAt === undefined
  );
}

function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** A's startedAt from its DO-written run manifest (null = none / unreadable). */
async function sourceStartedAt(
  bucket: VerifyBucket,
  slot: PipelineSlot,
  run: string,
): Promise<number | null> {
  const bytes = await readObjectBytes(
    bucket,
    `${shadowPrefix(slot, run)}${PIPELINE_MANIFEST_NAME}`,
    VERIFY_RUN_MANIFEST_MAX_BYTES,
  );
  if (bytes === null) return null;
  try {
    const m = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as {
      startedAt?: unknown;
    };
    return typeof m.startedAt === "number" && Number.isInteger(m.startedAt) && m.startedAt > 0
      ? m.startedAt
      : null;
  } catch {
    return null;
  }
}

/**
 * One step of a prefetch V's wait (a poll of the wrapper or V's alarm): peeks
 * A's DO, decides, and on `resolve` runs the first half's resolver on the key
 * A's (slot, runId, startedAt) names. Writes only V's own record, and only
 * while it is still waiting (a concurrent step that resolved or ended first
 * wins). Never throws for A's or R2's failures (they are a `wait` until the
 * deadline).
 */
export async function advanceVerifyWait<R extends VerifyWaitRunRecord>(
  deps: {
    store: VerifyWaitStore<R>;
    peek: (slot: PipelineSlot, runId: string) => Promise<VerifyPeek>;
    bucket: VerifyBucket | undefined;
    now: () => number;
    log?: (line: string) => void;
    peekTimeoutMs?: number;
    /** All R2 reads of one step together (default {@link VERIFY_RESOLVE_TIMEOUT_MS}). */
    resolveTimeoutMs?: number;
  },
  runId: string,
): Promise<VerifyWaitAnswer> {
  const cur = await deps.store.get();
  if (cur !== null && cur.runId === runId && isPrefetchRecord(cur)) {
    const w = cur.verifyWait;
    if (w?.ended_at !== undefined && w.error !== undefined && cur.verify === undefined)
      return { state: "ended", error: w.error };
  }
  if (!waiting(cur, runId)) return { state: "not_waiting" };
  const rec = cur as R;
  const gate = rec.gate!;
  const slot = gate.verify_slot;
  const run = gate.verify_run;
  if (!isPipelineSlot(slot) || typeof run !== "string") return { state: "not_waiting" };
  let peek: VerifyPeek | null;
  try {
    peek = await bounded(deps.peek(slot, run), deps.peekTimeoutMs ?? VERIFY_PEEK_TIMEOUT_MS);
  } catch (error) {
    deps.log?.(
      `pipeline: run ${runId} verify wait: peek of ${slot} failed (${error instanceof Error ? error.message : String(error)})`,
    );
    peek = null;
  }
  const now = deps.now();
  const wait = rec.verifyWait!;
  const candidate = isCandidateSourceRecord(rec);
  const step = decideVerifyWait({
    now,
    vStartedAt: rec.startedAt,
    tip: gate.tip,
    wait,
    peek,
    ...(candidate ? { candidate: true } : {}),
  });
  let marker: VerifyMarker | undefined;
  let error: VerifyWaitError | undefined = step.kind === "end" ? step.error : undefined;
  let sourceReason: CandidateSkipReason | undefined;
  if (step.kind === "resolve") {
    let resolved: Awaited<ReturnType<typeof resolveVerifySource>>;
    try {
      const bucket = deps.bucket;
      // A hung R2 read must not hold the step (and the wrapper's poll): it is
      // a `verify_check_failed` (the wait goes on) like a failed one.
      resolved = await bounded(
        (async (): Promise<Awaited<ReturnType<typeof resolveVerifySource>>> => {
          const startedAt =
            step.startedAt ??
            (bucket === undefined ? null : await sourceStartedAt(bucket, slot, run));
          if (startedAt === null)
            return {
              ok: false,
              error: bucket === undefined ? "verify_check_failed" : "verify_source_missing",
            };
          // #1052: a candidate source: A's ungated candidate key, its own resolver.
          if (candidate)
            return await resolveVerifyCandidate(bucket, {
              tip: gate.tip,
              tree: gate.tree ?? "",
              verify_run: run,
              verify_slot: slot,
              verify_manifest: (await candidateIdentity(slot, run, startedAt)).key,
            });
          return await resolveVerifySource(bucket, {
            tip: gate.tip,
            verify_run: run,
            verify_slot: slot,
            verify_manifest: (await releaseIdentity(slot, run, startedAt)).key,
          });
        })(),
        deps.resolveTimeoutMs ?? VERIFY_RESOLVE_TIMEOUT_MS,
      );
    } catch {
      resolved = { ok: false, error: "verify_check_failed" };
    }
    if (resolved.ok) marker = resolved.marker;
    else if (resolved.error === "verify_check_failed") error = undefined;
    else if (resolved.error === "verify_source_candidate_skipped") {
      error = resolved.error;
      sourceReason = resolved.reason;
    } else if (resolved.error === "verify_source_missing" && !step.final) error = undefined;
    else error = resolved.error as VerifyWaitError;
    if (
      !resolved.ok &&
      error === undefined &&
      now >= verifyWaitDeadline(rec.startedAt, { ...wait, ...step.patch }, candidate)
    )
      error = "verify_wait_timeout";
  }
  // Re-read: a concurrent step may have resolved or ended the wait meanwhile.
  const after = await deps.store.get();
  if (!waiting(after, runId)) {
    if (
      after !== null &&
      after.runId === runId &&
      after.verifyWait?.error !== undefined &&
      after.verify === undefined
    )
      return { state: "ended", error: after.verifyWait.error };
    return { state: "not_waiting" };
  }
  const base = (after as R).verifyWait!;
  const nextWait: VerifyWaitRecord = { ...base, ...step.patch };
  // First seen wins: a concurrent step that stamped these first (its `now` may
  // be later than ours, or we peeked before it) is never moved or lost.
  for (const k of ["source_seen_at", "source_started_at", "source_summary_seen_at"] as const)
    if (base[k] !== undefined) nextWait[k] = base[k];
  // The counters add up across concurrent steps (each read the same base).
  nextWait.polls = base.polls + 1;
  if (step.patch.peek_failures !== undefined) nextWait.peek_failures = base.peek_failures + 1;
  // The bracket's lower end: a step that peeked before A's summary cannot add
  // one after another step saw the summary, and only moves it forward.
  if (base.source_summary_seen_at !== undefined) {
    if (base.source_summary_unseen_at === undefined) delete nextWait.source_summary_unseen_at;
    else nextWait.source_summary_unseen_at = base.source_summary_unseen_at;
  } else if (
    base.source_summary_unseen_at !== undefined &&
    step.patch.source_summary_unseen_at !== undefined
  ) {
    nextWait.source_summary_unseen_at = Math.max(
      base.source_summary_unseen_at,
      step.patch.source_summary_unseen_at,
    );
  }
  if (marker !== undefined) {
    nextWait.resolved_at = now;
    const next = { ...(after as R), verify: marker, verifyWait: nextWait };
    await deps.store.put(next);
    await deps.store.setAlarm(runCeiling(next));
    deps.log?.(
      `pipeline: run ${runId} verify wait: ${run}'s release resolved after ${now - rec.startedAt}ms`,
    );
    return { state: "not_waiting" };
  }
  if (error !== undefined) {
    nextWait.ended_at = now;
    nextWait.error = error;
    if (sourceReason !== undefined) nextWait.source_reason = sourceReason;
    await deps.store.put({ ...(after as R), verifyWait: nextWait });
    // The wrapper's next poll gets the refusal and exits; if it does not,
    // the alarm destroys the Container after VERIFY_END_GRACE_MS.
    await deps.store.setAlarm(Math.min(runCeiling(after as R), now + VERIFY_END_GRACE_MS));
    deps.log?.(`pipeline: run ${runId} verify wait ended: ${error}`);
    return { state: "ended", error };
  }
  await deps.store.put({ ...(after as R), verifyWait: nextWait });
  return { state: "waiting", retryAfterMs: VERIFY_POLL_MS };
}

/** The wait ended by the DO and the Container outlived the grace: the alarm destroys it. */
export function verifyWaitOverdue(r: VerifyWaitRunRecord | null, now: number): boolean {
  return (
    r !== null &&
    isPrefetchRecord(r) &&
    r.endedAt === undefined &&
    r.verify === undefined &&
    r.verifyWait?.ended_at !== undefined &&
    now >= r.verifyWait.ended_at + VERIFY_END_GRACE_MS
  );
}

/** Still waiting for A (the alarm peeks A once per firing). */
export function verifyWaiting(r: VerifyWaitRunRecord | null): boolean {
  return r !== null && waiting(r, r.runId);
}

/**
 * The run-result host's lookup for V (`GET /v1/verify/*`): a waiting prefetch
 * V first takes one wait step (202 `verify_waiting` while A's release does not
 * exist, the DO's refusal once the wait ended); every other run, and a
 * prefetch V once A's release is resolved, answers exactly as the first half
 * (verifySourceForRun).
 */
export async function verifyLookupWithWait<R extends VerifyWaitRunRecord>(
  deps: Parameters<typeof advanceVerifyWait<R>>[0],
  runId: string,
): Promise<VerifyLookup> {
  const a = await advanceVerifyWait(deps, runId);
  if (a.state === "waiting")
    return { ok: false, error: "verify_waiting", retryAfterMs: a.retryAfterMs };
  if (a.state === "ended") return { ok: false, error: a.error };
  return verifySourceForRun(await deps.store.get(), runId);
}
