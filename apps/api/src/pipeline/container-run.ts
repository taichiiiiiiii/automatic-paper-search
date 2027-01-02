// Stage 2 pipeline Container control (design 56 §1.3/§1.4, #816): what the
// PipelineContainer Durable Object does, written against small interfaces
// so the order of the calls (intercepts BEFORE start, specific hosts BEFORE
// the catch-all deny, `enableInternet: false`, the CA entrypoint, the hard
// ceiling) is unit-tested without the Workers runtime. `worker.ts` adapts
// `ctx.container` / `ctx.exports` / `ctx.storage` to these.

import type { RunUsage } from "@paperpilot/core/run-timing";
import { buildEgressPolicy, egressInterceptHosts } from "../egress/index.js";
import {
  containerInstance,
  isCandidateGate,
  isCandidateVerifyGate,
  isNoCliGate,
  PIPELINE_INSTANCE,
  PIPELINE_MAX_RUN_MS,
  PIPELINE_RESULT_HOST,
  PIPELINE_SLOTS,
  type PipelineEnv,
  type PipelineFeatures,
  type PipelineInstance,
  type PipelineInstanceSize,
  type PipelineRunSpec,
  type PipelineSlot,
  pipelineContainerEnv,
  pipelineEntrypoint,
  pipelineReplayEnv,
} from "./container-env.js";
import { type CandidateRecord, type CandidateStatus, candidateStatus } from "./run-candidate.js";
import type { PipelineInt8Kernel } from "./run-kernel.js";
import {
  type ShadowBucket,
  type ShadowObject,
  type ShadowStatus,
  shadowPrefix,
  shadowStatus,
} from "./run-output.js";
import { type ReleaseRecord, type ReleaseStatus, releaseStatus } from "./run-release.js";
import type { DeliverResult, RunSummary } from "./run-result.js";
import { resolveSnapshot, type SnapshotBucket, type SnapshotRef } from "./run-snapshot.js";
import {
  resolveVerifyCandidate,
  resolveVerifySource,
  type VerifyMarker,
  type VerifySourceError,
} from "./run-verify.js";
import {
  PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS,
  runCeiling,
  type VerifyWaitRecord,
  verifyWaiting,
  verifyWaitOverdue,
} from "./run-verify-wait.js";

/** The subset of the runtime's `Container` used here. */
export interface ContainerControl {
  readonly running: boolean;
  readonly images: Record<string, string>;
  start(options: {
    image: string;
    enableInternet: boolean;
    entrypoint: string[];
    env: Record<string, string>;
    instance: string | PipelineInstanceSize;
    labels: Record<string, string>;
  }): void;
  monitor(): Promise<void>;
  destroy(error?: unknown): Promise<void>;
  setInactivityTimeout(durationMs: number): Promise<void>;
  interceptOutboundHttp(addr: string, binding: Fetcher): Promise<void>;
  interceptOutboundHttps(addr: string, binding: Fetcher): Promise<void>;
  interceptAllOutboundHttp(binding: Fetcher): Promise<void>;
}

/** `ctx.exports.Egress({ props: { registeredHost } })` / `ctx.exports.EgressDeny`. */
export interface EgressEntrypoints {
  /** #895: `runId` binds the intercept to the run (its gate-phase lock). */
  egressFor(host: string, runId?: string): Fetcher;
  deny: Fetcher;
  /** #841: `ctx.exports.RunResult({ props: { doId, runId } })`. */
  runResult?(runId: string): Fetcher;
}

/**
 * How a run ended (#841: explicit, with the exit code):
 *  - `exited`: the main process exited 0 (`monitor()` resolved). exitCode 0.
 *  - `failed`: it exited non-zero (`monitor()` rejected with an `exitCode`;
 *    exitCode = that code), or the Container failed for another reason
 *    (rejection without an `exitCode`; exitCode null).
 *  - `stopped` / `timed_out`: operator stop / the 90-min ceiling destroyed
 *    it (exitCode absent: the process was killed).
 *  - `unknown`: it ended while no `monitor()` was observing it (Durable
 *    Object restarted or evicted) and no summary arrived; exitCode null.
 *    With a summary, its exitCode decides exited/failed instead.
 */
export type PipelineRunOutcome = "exited" | "failed" | "stopped" | "timed_out" | "unknown";

/** What survives in the Durable Object's storage between requests. */
export interface PipelineRunRecord {
  runId: string;
  lane: string;
  startedAt: number;
  /** Absent while running / unknown. */
  endedAt?: number;
  outcome?: PipelineRunOutcome;
  /** #841: the main process's exit code; null = not known (see outcome). */
  exitCode?: number | null;
  /** #841: the feature switches the run was started with (on/off, ints). */
  features?: PipelineFeatures;
  /** #1033: the instance size REQUESTED of `container.start()` (a size the
   * account refuses fails the start, so this is what was asked for, not a
   * proof it ran). Written only when the start body named one; absent = the
   * default at that time ({@link PIPELINE_INSTANCE}: standard-3 since #1036,
   * standard-1 before). */
  instance?: PipelineInstance;
  /** #841: the wrapper's summary (run-result channel), at most once. */
  summary?: RunSummary;
  /** #845: the slot it runs on (names its R2 prefix). */
  slot?: PipelineSlot;
  /** #845: the output files stored in R2 (key, sha256, size). */
  outputs?: ShadowObject[];
  /** #845: `shadow/<slot>/<runId>/manifest.json`, written with the summary. */
  manifestKey?: string;
  /** #849: the offline snapshot this run replays (no egress at all). */
  snapshot?: SnapshotRef;
  /**
   * #884: the Container gate the run was started with (T and its tree);
   * #968: with `mode: "ingest"`, `cursor` and `cursor_tree` for the ingest form.
   */
  gate?: {
    tip: string;
    tree: string;
    overlap?: false;
    mode?: "ingest" | "replay" | "verify" | "candidate";
    cursor?: string;
    cursor_tree?: string;
    /** #992: the replay form's promote commit P and its tree. */
    promoted?: string;
    promoted_tree?: string;
    /** #1044: the verify form's theme build A (the start body's names). */
    verify_run?: string;
    verify_slot?: PipelineSlot;
    verify_manifest?: string;
    /** #1044 (prefetch): V started together with A; `verify_manifest` is absent. */
    prefetch?: true;
    /** #1052: V gates A's ungated candidate (A was started `mode: "candidate"`). */
    verify_source?: "candidate";
    /** #1027: the start body's `code: "image"` (absent = the tree form). */
    code?: "image";
  };
  /** #890: the shadow release version of a gated run (objects, draft, outcome). */
  release?: ReleaseRecord;
  /**
   * #1052: a candidate-mode run's UNGATED candidate (objects, draft, outcome):
   * the DO writes `candidates/shadow/*.json` after the summary; never a release.
   */
  candidate?: CandidateRecord;
  /**
   * #1044: a verify run's marker — A and the exact release bytes of A's this
   * run re-checks, resolved by the DO from R2 at the start (run-verify.ts).
   * Never set from a Container request.
   */
  verify?: VerifyMarker;
  /**
   * #1044 (prefetch): a prefetch V's wait for A (run-verify-wait.ts), written
   * only by this DO: the peeks of A's DO, when A was seen / summarized, when
   * A's release was resolved (`verify` is set at the same time), or why the
   * wait ended. Absent for every other run.
   */
  verifyWait?: VerifyWaitRecord;
  /** #895: when the wrapper entered the gate phase (gate-phase.ts): from
   * then on every Egress intercept of this run refuses (Pacer and API hosts). */
  gatePhaseAt?: number;
  /**
   * #947: the int8 kernel class the wrapper reported at startup (run-kernel.ts),
   * before the gate phase; absent when no report arrived (a theme build's
   * release is then refused `int8_kernel_unrecorded`).
   */
  int8Kernel?: PipelineInt8Kernel;
  int8KernelAt?: number;
  /**
   * #1027 (review M1): the sha256 of the image's code record, reported by a
   * wrapper that runs the gate's image form (run-code.ts), before the gate
   * phase. An image-form run's release needs it (and the summary's equal
   * `image_code`); absent = not confirmed (`gate_code_unconfirmed`).
   */
  imageCode?: string;
  imageCodeAt?: number;
  /** #851: when /status or the alarm first saw the Container `running`
   * (evidence that a later `running: false` means it ended, not that it
   * has not come up yet). */
  runningSeenAt?: number;
  /** #906: the stop found the run open with no evidence that its Container
   * ever ran (it may still have been booting): destroy() was called anyway
   * and the alarm keeps watching (destroys a Container that comes up after
   * the stop) until {@link watchDeadline}. #1108: a routed run's ceiling does
   * the same (`timed_out`). */
  stoppedUnconfirmedAt?: number;
  /** #1108: started by RoutedRuns (routed-runs.ts), for this request; its
   * ceiling is PIPELINE_ROUTED_MAX_RUN_MS. Absent for an operator's run. */
  routed?: { request_id: string; private?: true };
}

/**
 * #847: a runId names its R2 tree (`shadow/<slot>/<runId>/`), so it is
 * single-use: refused when this slot's stored record already carries it,
 * or when ANY slot's prefix for it already holds an object (an earlier run,
 * possibly on the other slot or before this Durable Object's record was
 * replaced). Checked before anything is registered or written. A failing
 * R2 listing fails closed (503) — a start never proceeds on an unknown
 * prefix.
 */
export async function runIdUsed(
  deps: {
    store: Pick<RunStore, "get"> & Partial<Pick<RunStore, "runIdConsumed">>;
    bucket?: Pick<ShadowBucket, "list">;
    /** #904 review: bound of each R2 listing (default: unbounded). */
    stepTimeoutMs?: number;
  },
  runId: string,
): Promise<"used" | "free" | "check_failed"> {
  const cur = await deps.store.get();
  if (cur !== null && cur.runId === runId) return "used";
  // #906: an earlier attempt with this runId reached the intercept
  // registration (tombstone): its late intercepts may still bind to it.
  if ((await deps.store.runIdConsumed?.(runId)) === true) return "used";
  if (deps.bucket === undefined) return "free";
  const bucket = deps.bucket;
  try {
    for (const slot of PIPELINE_SLOTS) {
      const listing = bucket.list({ prefix: shadowPrefix(slot, runId), limit: 1 });
      const listed =
        deps.stepTimeoutMs === undefined
          ? await listing
          : await withStepTimeout(listing, deps.stepTimeoutMs, "runId listing");
      if (listed.objects.length > 0) return "used";
    }
  } catch {
    return "check_failed";
  }
  return "free";
}

/** #841: an end that was not observed by monitor(): the summary (posted by
 * the wrapper just before the process exits) carries the exit code. */
function unobservedEnd(record: PipelineRunRecord): Pick<PipelineRunRecord, "outcome" | "exitCode"> {
  if (record.summary === undefined) return { outcome: "unknown", exitCode: null };
  return {
    outcome: record.summary.exitCode === 0 ? "exited" : "failed",
    exitCode: record.summary.exitCode,
  };
}

/** #841: the exit code `monitor()`'s rejection carries (runtime: an Error
 * with a numeric `exitCode` when the main process exited non-zero). */
export function monitorExitCode(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { exitCode?: unknown }).exitCode;
  return typeof code === "number" && Number.isInteger(code) ? code : null;
}

/**
 * #1036: the one log line for a monitor() rejection that carries no exit code
 * (the Container never ran its main process: a refused size, an image that
 * did not boot). Message only (never the stack), control characters and long
 * token-like runs removed, at most {@link MONITOR_NOTE_MAX} characters. The
 * record stays `failed` with a null exitCode; this is the only trace of why.
 */
export const MONITOR_NOTE_MAX = 200;
export function monitorRejectionNote(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "non-error rejection";
  const clean = raw
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b(bearer|basic)\s+\S+/gi, "$1 [redacted]")
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return clean.slice(0, MONITOR_NOTE_MAX);
}

export interface RunStore {
  get(): Promise<PipelineRunRecord | null>;
  put(record: PipelineRunRecord): Promise<void>;
  /** Removes the record (rollback of a start that never ran). */
  clear(): Promise<void>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
  /** #906: marks `runId` used by an attempt that reached the intercept
   * registration, whether or not it started (tombstone; never removed). */
  consumeRunId?(runId: string): Promise<void>;
  /** #906: whether {@link consumeRunId} marked `runId`. */
  runIdConsumed?(runId: string): Promise<boolean>;
}

/**
 * #817 review L3: one start at a time per Durable Object. The flag lives on
 * the (single, live) Durable Object instance and is set synchronously
 * before the first `await`, so a second `start` that arrives while the
 * first awaits the intercept registration sees it and gets a 409 instead of
 * starting a second Container (`container.running` is still false then).
 * `stop` during a start is refused the same way (it would otherwise mark a
 * run ended and delete its ceiling alarm just before `start()` runs it),
 * and so are the alarm and the record reconcile of /status.
 *
 * #901: this flag is THE serialisation of a start. worker.ts no longer runs
 * `start` inside `blockConcurrencyWhile`: the first start after a deploy
 * waited on the new image's first boot (`setInactivityTimeout` after
 * `start()`) for more than blockConcurrencyWhile's 30 s, the runtime reset
 * the Durable Object, the Container never came up and the operator got 503
 * with the run record left open. Every runtime call of the start is bounded
 * by {@link PIPELINE_START_STEP_TIMEOUT_MS} instead, so the flag cannot
 * stay set forever.
 */
export interface StartGate {
  starting: boolean;
  /** #1108: the run being started (set and cleared with `starting`). */
  runId?: string;
}

/**
 * #901: the longest one runtime call of a start may take (the intercept
 * registration as a whole, then `setInactivityTimeout` after `start()`,
 * which waits for a new image's first boot after a deploy: 14 s on
 * 2026-12-23, over 30 s on 2026-12-24). Beyond it the start goes on (the
 * call itself is not cancelled): failed intercepts mean 503 with nothing
 * written; a late inactivity timeout is logged and re-applied by every
 * /status, alarm and summary (#869), and the ceiling alarm bounds the run.
 */
export const PIPELINE_START_STEP_TIMEOUT_MS = 120_000;

/**
 * #904 review: how long after its start an open run with no evidence that
 * it ever ran (no `runningSeenAt`, no summary) is taken as possibly still
 * booting. A start answers 202 once `setInactivityTimeout` gave up after
 * {@link PIPELINE_START_STEP_TIMEOUT_MS}, while a new image's first boot
 * may still be going on (`running: false`); a retry in that window would
 * overwrite the record, and its `container.start()` throws against the
 * booting Container. Within this grace a new start answers 409 `starting`.
 * 3 × the step limit: the intercept registration and setInactivityTimeout
 * steps, plus as much again for the boot to be reported.
 */
export const PIPELINE_START_BOOT_GRACE_MS = 3 * PIPELINE_START_STEP_TIMEOUT_MS;

/**
 * How long a Container that was never seen running is still looked for, and
 * destroyed if it comes up. An operator's run: its ceiling, as before. #1108: a
 * routed run's ceiling (14 min) is a limit on the run, not on how late the
 * platform may boot it, so it is watched as long as an operator's run.
 */
export function watchDeadline(record: Parameters<typeof runCeiling>[0]): number {
  const ceiling = runCeiling(record);
  return record.routed === undefined
    ? ceiling
    : Math.max(ceiling, record.startedAt + PIPELINE_MAX_RUN_MS);
}

/**
 * #906: an open run with no evidence that its Container ever ran (no
 * `runningSeenAt`, no summary) before its {@link watchDeadline}. `running: false` cannot
 * tell such a Container apart from one still booting (the runtime exposes
 * no "exists" state), so a new start would re-bind its intercepts to the
 * new run: refused (`stop_required`) until the operator stopped it.
 */
export function unconfirmedOpenRun(record: PipelineRunRecord | null, now: number): boolean {
  return (
    record !== null &&
    record.endedAt === undefined &&
    record.runningSeenAt === undefined &&
    record.summary === undefined &&
    now < watchDeadline(record)
  );
}

/** #904 review: whether `record` may still be a run whose Container is booting. */
export function mayStillBeBooting(record: PipelineRunRecord | null, now: number): boolean {
  return (
    unconfirmedOpenRun(record, now) &&
    record !== null &&
    now < record.startedAt + PIPELINE_START_BOOT_GRACE_MS
  );
}

/** #906: a run stopped while unconfirmed whose alarm still watches for a
 * Container coming up after the stop (until {@link watchDeadline}). */
export function bootWatched(record: PipelineRunRecord | null, now: number): boolean {
  return (
    record !== null &&
    record.endedAt !== undefined &&
    record.stoppedUnconfirmedAt !== undefined &&
    now < watchDeadline(record)
  );
}

/** #907 review: how many runId tombstones a Durable Object keeps at most. */
export const RUN_ID_TOMBSTONE_KEEP = 200;

/**
 * #907 review: a tombstone older than this is dropped. A late intercept of
 * an abandoned attempt can only matter while a Container that carries it
 * may live — at most until that attempt's ceiling — so the ceiling plus a
 * margin (boot grace + 30 min) is enough; a reused runId whose run wrote
 * outputs is still refused by the R2 listing (#847).
 */
export const RUN_ID_TOMBSTONE_TTL_MS =
  PIPELINE_VERIFY_PREFETCH_MAX_RUN_MS + PIPELINE_START_BOOT_GRACE_MS + 30 * 60_000;

/**
 * #907 review: the tombstone keys to delete — every one older than
 * {@link RUN_ID_TOMBSTONE_TTL_MS} (or not a consumedAt time, e.g. the
 * `true` an undeployed #906 build wrote), then all but the newest
 * {@link RUN_ID_TOMBSTONE_KEEP}. Pure; the newest entry (the one just
 * written) is never among them.
 */
export function tombstonesToPrune(
  entries: Iterable<readonly [string, unknown]>,
  now: number,
  keep: number = RUN_ID_TOMBSTONE_KEEP,
  ttlMs: number = RUN_ID_TOMBSTONE_TTL_MS,
): string[] {
  const prune: string[] = [];
  const live: Array<[string, number]> = [];
  for (const [key, value] of entries) {
    if (typeof value === "number" && Number.isFinite(value) && now - value <= ttlMs)
      live.push([key, value]);
    else prune.push(key);
  }
  // Newest first; ties by key so the choice is deterministic.
  live.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [key] of live.slice(Math.max(0, keep))) prune.push(key);
  return prune;
}

class StartStepTimeout extends Error {}

/** Settles like `p`, or rejects with {@link StartStepTimeout} after `ms`. */
export function withStepTimeout<T>(p: Promise<T>, ms: number, step: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StartStepTimeout(`${step} took over ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Registers the egress intercepts: one per allow-listed host (HTTPS and
 * HTTP, each with its own `registeredHost`, so the handler can refuse a
 * Host header that differs from the TLS server name), THEN the catch-all
 * deny for every other host (a specific host registered after a `*` rule
 * would never be reached — Cloudflare's handler precedence). */
export async function registerEgressIntercepts(
  container: Pick<
    ContainerControl,
    "interceptOutboundHttp" | "interceptOutboundHttps" | "interceptAllOutboundHttp"
  >,
  entrypoints: EgressEntrypoints,
  hosts: readonly string[],
  runId?: string,
  signal?: AbortSignal,
): Promise<void> {
  // #904 review: a registration the start gave up on (step timeout) must
  // not go on registering when its hung runtime call finally answers: its
  // late calls would interleave with a retry's intercepts. Checked before
  // every call; at most the one call already in flight can still land, and
  // its handler is bound to the abandoned runId, which the Egress entry
  // refuses (gate-phase.ts: not the stored run = locked).
  const check = () => {
    if (signal?.aborted) throw new Error("intercept registration abandoned");
  };
  // #841: the run-result hostname (plain HTTP, never forwarded anywhere),
  // bound to this run by props; before the catch-all like every host.
  if (runId !== undefined && entrypoints.runResult !== undefined) {
    check();
    await container.interceptOutboundHttp(PIPELINE_RESULT_HOST, entrypoints.runResult(runId));
  }
  for (const host of hosts) {
    const handler = entrypoints.egressFor(host, runId);
    check();
    await container.interceptOutboundHttps(host, handler);
    // HTTP goes to the same handler, which refuses it (https only): a key
    // can never leave in clear text.
    check();
    await container.interceptOutboundHttp(host, handler);
  }
  check();
  await container.interceptOutboundHttps("*", entrypoints.deny);
  check();
  await container.interceptAllOutboundHttp(entrypoints.deny);
}

/**
 * #819 (#817 re-review): deletes the ceiling alarm only while the stored
 * record still belongs to `runId` (or no record exists). A Durable Object
 * has ONE alarm: when another run's start wrote its record and alarm while
 * this run's stop / exit handler was awaiting (destroy() opens the input
 * gate), deleting unconditionally would leave that new Container without
 * its hard ceiling.
 */
export async function deleteAlarmIfRun(
  store: Pick<RunStore, "get" | "deleteAlarm">,
  runId: string | undefined,
): Promise<void> {
  const cur = await store.get();
  if (cur === null || cur.runId === runId) await store.deleteAlarm();
}

export type StartResult =
  | { status: 202; body: { ok: true; runId: string; startedAt: number } }
  | {
      status: 409;
      body: {
        ok: false;
        error:
          | "already_running"
          | "starting"
          /** #1203: a private build holds this slot. */
          | "busy"
          | "run_id_used"
          | "snapshot_missing"
          | "stop_required"
          | "verify_source_missing"
          | "verify_source_not_passed"
          | "verify_source_release_skipped"
          | "verify_source_mismatch"
          | "verify_prefetch_slot"
          | "verify_self"
          | "verify_source_candidate_skipped"
          | "verify_source_kernel";
      };
    }
  | {
      // #906: the stored run may still be booting; retry after `retryAfter` s.
      status: 409;
      body: { ok: false; error: "booting"; retryAfter: number };
    }
  | { status: 422; body: { ok: false; error: "snapshot_invalid" | "verify_source_invalid" } }
  | PermitRefusal
  | {
      status: 503;
      body: {
        ok: false;
        error:
          | "pacer_origin_missing"
          | "pacer_token_missing"
          | "image_missing"
          | "start_failed"
          | "intercept_failed"
          | "shadow_check_failed"
          | "snapshot_check_failed"
          | "verify_check_failed";
      };
    };

/** #1194: why the cost permit stops a start. */
export type PermitRefusal =
  | { status: 429; body: { ok: false; error: "cost_ceiling" } }
  | { status: 503; body: { ok: false; error: "cost_permit_unavailable" } };

/** #1203: why a start may not have this slot (private-pair.ts privateRefusal). */
export type HoldRefusal =
  | { status: 409; body: { ok: false; error: "busy" } }
  | Extract<PermitRefusal, { status: 503 }>;

/** #1194: the start's side of the cost permit (cost-permit.ts SlotPermits). Only
 * `take` can stop a start; nothing here throws. */
export interface StartPermit {
  /** `prior` is the slot's record, which this start replaces. */
  take(
    spec: PipelineRunSpec,
    ceilingMs: number,
    prior: PipelineRunRecord | null,
  ): Promise<PermitRefusal | null>;
  /** Called just before the Container is launched. */
  launched(startedAt: number): void;
  /** The start failed: no Container of this run exists. */
  released(): void;
  /** The run's end was recorded. */
  ended(): void;
}

/** #1044: the start's answer to a verify source it refused (nothing written). */
function verifyRefusal(error: VerifySourceError): StartResult {
  if (error === "verify_source_invalid") return { status: 422, body: { ok: false, error } };
  if (error === "verify_check_failed") return { status: 503, body: { ok: false, error } };
  return { status: 409, body: { ok: false, error } };
}

export async function startPipelineRun(
  deps: {
    container: ContainerControl;
    entrypoints: EgressEntrypoints;
    store: RunStore;
    env: PipelineEnv;
    gate: StartGate;
    now: () => number;
    log?: (line: string) => void;
    /** #847: the shadow bucket (runId single-use check). #849: also the
     * snapshot's metadata (head). */
    bucket?: Pick<ShadowBucket, "list"> & Partial<Pick<SnapshotBucket, "head" | "get">>;
    /** #901: default {@link PIPELINE_START_STEP_TIMEOUT_MS} (tests shorten it). */
    stepTimeoutMs?: number;
    /** #1194: absent only while the switch is off. */
    permit?: StartPermit;
    /** #1203: asked inside the start gate, so no hold can come in between. */
    refusal?: () => Promise<HoldRefusal | null>;
  },
  spec: PipelineRunSpec,
): Promise<StartResult> {
  const { container, store, env, gate } = deps;
  // L3: checked and set before the first await (see StartGate).
  if (gate.starting) return { status: 409, body: { ok: false, error: "starting" } };
  if (container.running) return { status: 409, body: { ok: false, error: "already_running" } };
  gate.starting = true;
  gate.runId = spec.runId;
  try {
    const refused = (await deps.refusal?.()) ?? null;
    if (refused !== null) return refused;
    return await startLocked(deps, spec);
  } finally {
    gate.starting = false;
    delete gate.runId;
  }
}

async function startLocked(
  deps: {
    container: ContainerControl;
    entrypoints: EgressEntrypoints;
    store: RunStore;
    env: PipelineEnv;
    now: () => number;
    log?: (line: string) => void;
    bucket?: Pick<ShadowBucket, "list"> & Partial<Pick<SnapshotBucket, "head" | "get">>;
    stepTimeoutMs?: number;
    permit?: StartPermit;
  },
  spec: PipelineRunSpec,
): Promise<StartResult> {
  const { container, store, env, permit } = deps;
  const stepMs = deps.stepTimeoutMs ?? PIPELINE_START_STEP_TIMEOUT_MS;
  // #901: how long each phase took (logged with the start line), so the
  // next slow start names its slow phase.
  const t0 = deps.now();
  const phases: string[] = [];
  let mark = t0;
  const phase = (name: string) => {
    const t = deps.now();
    phases.push(`${name}=${t - mark}ms`);
    mark = t;
  };
  // #849: a snapshot replay needs neither the Pacer nor any key: it sends
  // nothing. A networked build fails closed without the Pacer as before.
  let built:
    | { ok: true; env: Record<string, string> }
    | { ok: false; error: "pacer_origin_missing" | "pacer_token_missing" };
  let snapshot: SnapshotRef | undefined;
  // #904 review: the stored run may still be booting (202 after the
  // bounded setInactivityTimeout, `running: false`): a second start now
  // would overwrite its record and its start() throws against the booting
  // Container. #906: refused as `booting` with the seconds left in the
  // grace; after the grace, an open run with no evidence is still not
  // re-bound (its Container may be booting yet): `stop_required` — the
  // operator's stop destroys it and closes the record.
  const prior = await store.get();
  const checkedAt = deps.now();
  if (prior !== null && mayStillBeBooting(prior, checkedAt)) {
    const left = prior.startedAt + PIPELINE_START_BOOT_GRACE_MS - checkedAt;
    return {
      status: 409,
      body: { ok: false, error: "booting", retryAfter: Math.max(1, Math.ceil(left / 1000)) },
    };
  }
  if (unconfirmedOpenRun(prior, checkedAt))
    return { status: 409, body: { ok: false, error: "stop_required" } };
  // #907 review: a run stopped while unconfirmed may still be booting
  // inside the grace (destroy() before the Container exists does not cancel
  // its boot): a new start would re-bind that Container to the new run
  // (its record, its later ceiling). Refused as `booting` like an open one.
  if (
    prior !== null &&
    bootWatched(prior, checkedAt) &&
    checkedAt < prior.startedAt + PIPELINE_START_BOOT_GRACE_MS
  ) {
    const left = prior.startedAt + PIPELINE_START_BOOT_GRACE_MS - checkedAt;
    return {
      status: 409,
      body: { ok: false, error: "booting", retryAfter: Math.max(1, Math.ceil(left / 1000)) },
    };
  }
  if (spec.snapshot !== undefined) {
    const head = deps.bucket?.head;
    // #904 review: the head is bounded like every runtime call of a start.
    const found = await resolveSnapshot(
      head === undefined
        ? undefined
        : { head: (key) => withStepTimeout(head.call(deps.bucket, key), stepMs, "snapshot head") },
      spec.snapshot,
    );
    if (!found.ok) {
      if (found.error === "snapshot_missing")
        return { status: 409, body: { ok: false, error: found.error } };
      if (found.error === "snapshot_invalid")
        return { status: 422, body: { ok: false, error: found.error } };
      return { status: 503, body: { ok: false, error: found.error } };
    }
    snapshot = found.snapshot;
    built = { ok: true, env: pipelineReplayEnv(spec, snapshot.sha256) };
  } else {
    built = pipelineContainerEnv(env, spec);
  }
  if (!built.ok) return { status: 503, body: { ok: false, error: built.error } };
  const image = container.images.base;
  if (typeof image !== "string" || image === "")
    return { status: 503, body: { ok: false, error: "image_missing" } };
  // #847: a reused runId is refused before anything is registered/written.
  const used = await runIdUsed(
    { store, stepTimeoutMs: stepMs, ...(deps.bucket !== undefined ? { bucket: deps.bucket } : {}) },
    spec.runId,
  );
  if (used === "used") return { status: 409, body: { ok: false, error: "run_id_used" } };
  if (used === "check_failed")
    return { status: 503, body: { ok: false, error: "shadow_check_failed" } };
  // #1044: a verify run names an earlier theme build A; the DO resolves it
  // from R2 (A's DO-written run manifest and release) before anything is
  // registered or written. A that is missing, still running, failed, refused
  // or not this T's is refused here; nothing is consumed.
  let verify: VerifyMarker | undefined;
  // #1044 (prefetch): V starts with A on the OTHER slot (A's release does not
  // exist yet); the DO resolves it later (run-verify-wait.ts), with the same
  // resolver. Same slot: A could never run there while V waits.
  const prefetch = spec.gate?.mode === "verify" && spec.gate.prefetch === true;
  if (prefetch && (spec.slot === undefined || spec.slot === spec.gate!.verify_slot))
    return { status: 409, body: { ok: false, error: "verify_prefetch_slot" } };
  // #1044 review L-e: parseRunSpec refuses it too; a V can never wait for itself.
  if (prefetch && spec.gate!.verify_run === spec.runId)
    return { status: 409, body: { ok: false, error: "verify_self" } };
  if (spec.gate?.mode === "verify" && !prefetch) {
    const get = deps.bucket?.get;
    let resolved: Awaited<ReturnType<typeof resolveVerifySource>>;
    // #1052: a candidate source has its own resolver (A never gated).
    const resolver = isCandidateVerifyGate(spec.gate)
      ? resolveVerifyCandidate
      : resolveVerifySource;
    try {
      resolved = await withStepTimeout(
        resolver(
          get === undefined ? undefined : { get: (key) => get.call(deps.bucket, key) },
          spec.gate,
        ),
        stepMs,
        "verify source",
      );
    } catch {
      resolved = { ok: false, error: "verify_check_failed" };
    }
    if (!resolved.ok) return verifyRefusal(resolved.error);
    verify = resolved.marker;
  }
  // #849: a replay gets NO allow-listed host — only the run-result host and
  // the catch-all deny, so every other outbound request is refused.
  // #884: T's tarball host only for a run that gates.
  // #968: an ingest run (no theme CLI) gets ONLY the gate's tarball host:
  // no Pacer, no API host. #992: so does a replay run.
  const policy = buildEgressPolicy(env.EGRESS_PACER_ORIGIN);
  const cliHosts = new Set(egressInterceptHosts(policy));
  const hosts =
    snapshot !== undefined
      ? []
      : isNoCliGate(spec.gate)
        ? egressInterceptHosts(policy, { gate: true }).filter((h) => !cliHosts.has(h))
        : // #1052: a candidate-mode A never fetches T (no gate host).
          egressInterceptHosts(policy, {
            gate: spec.gate !== undefined && !isCandidateGate(spec.gate),
          });
  phase("checks");
  // #1194: the last check, and before the runId is consumed, so the same request
  // can come again. (A routed pair was counted for the day before this.)
  if (permit !== undefined) {
    const worst = runCeiling({ startedAt: 0, gate: spec.gate, routed: spec.routed });
    const refusal = await permit.take(spec, worst, prior);
    if (refusal !== null) return refusal;
    phase("permit");
  }
  // #906: from here on this attempt may leave intercepts bound to its
  // runId (a timed-out registration's in-flight call, a start() rollback):
  // the runId is consumed, so a retry must use a fresh one and a late
  // intercept can never bind to a retry with a different spec.
  await store.consumeRunId?.(spec.runId);
  const abandon = new AbortController();
  try {
    await withStepTimeout(
      registerEgressIntercepts(container, deps.entrypoints, hosts, spec.runId, abandon.signal),
      stepMs,
      "intercept registration",
    );
  } catch (error) {
    // #904 review: a late answer must not resume the registration.
    abandon.abort();
    permit?.released();
    // Nothing is written yet and no Container runs: the operator retries.
    deps.log?.(
      `pipeline: run ${spec.runId} not started: intercept registration failed (${error instanceof Error ? error.message : String(error)})`,
    );
    return { status: 503, body: { ok: false, error: "intercept_failed" } };
  }
  phase("intercepts");
  const startedAt = deps.now();
  // L2: the run record and the hard-ceiling alarm exist BEFORE the
  // Container does, so no Container ever runs without its ceiling (a
  // failure after start() used to leave one running with no alarm). A
  // start() that throws rolls both back.
  const previous = await store.get();
  permit?.launched(startedAt);
  await store.put({
    runId: spec.runId,
    lane: spec.lane,
    startedAt,
    ...(spec.features !== undefined ? { features: spec.features } : {}),
    ...(spec.instance !== undefined ? { instance: spec.instance } : {}),
    ...(spec.slot !== undefined ? { slot: spec.slot } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
    ...(spec.gate !== undefined ? { gate: spec.gate } : {}),
    ...(verify !== undefined ? { verify } : {}),
    ...(prefetch ? { verifyWait: { polls: 0, peek_failures: 0 } } : {}),
    ...(spec.routed !== undefined ? { routed: spec.routed } : {}),
  });
  // #1044 (prefetch): a waiting V's alarm also peeks A every PIPELINE_SETTLE_MS.
  const ceiling = runCeiling({ startedAt, gate: spec.gate, routed: spec.routed });
  await store.setAlarm(prefetch ? Math.min(ceiling, startedAt + PIPELINE_SETTLE_MS) : ceiling);
  try {
    container.start({
      image,
      enableInternet: false,
      entrypoint: pipelineEntrypoint(spec),
      env: built.env,
      instance: containerInstance(spec.instance ?? PIPELINE_INSTANCE),
      labels: { run: spec.runId.slice(0, 64), lane: spec.lane },
    });
  } catch {
    permit?.released();
    if (previous === null) {
      await store.deleteAlarm();
      await store.clear();
    } else if (previous.endedAt === undefined) {
      // #904 review: the previous run's end was never recorded. start()
      // throwing does NOT prove its Container is gone (it may be booting or
      // running unreported), so it is restored as it was, still open, and
      // keeps an alarm: the alarm closes it once there is evidence of its
      // end (#851) or at its ceiling. (#819 closed it as unknown and
      // deleted the alarm here: a Container that came up afterwards had no
      // ceiling.)
      await store.put(previous);
      await store.setAlarm(Math.min(runCeiling(previous), deps.now() + PIPELINE_SETTLE_MS));
    } else if (bootWatched(previous, deps.now())) {
      // #906: a run stopped while unconfirmed keeps its watch alarm (a
      // throwing start() suggests its Container is still booting).
      await store.put(previous);
      await store.setAlarm(Math.min(watchDeadline(previous), deps.now() + PIPELINE_SETTLE_MS));
    } else {
      await store.deleteAlarm();
      await store.put(previous);
    }
    return { status: 503, body: { ok: false, error: "start_failed" } };
  }
  phase("record+launch");
  // #819: from here on the Container RUNS, with its record and ceiling
  // alarm already stored. A throw below must not escape: it would answer
  // the operator 503 for a run that is in fact running (a retry would then
  // get 409 already_running). Log it and answer 202; the alarm still bounds
  // it.
  const record = async (outcome: "exited" | "failed", exitCode: number | null) => {
    const cur = await store.get();
    // L4: a run already ended by stop/alarm (endedAt set BEFORE destroy)
    // keeps that outcome; destroy()'s rejection of monitor() is not a
    // failure of the run.
    if (cur && cur.runId === spec.runId && cur.endedAt === undefined) {
      await store.put({ ...cur, endedAt: deps.now(), outcome, exitCode });
      await deleteAlarmIfRun(store, spec.runId);
    }
    permit?.ended();
  };
  const afterStart = (step: string, error: unknown) =>
    deps.log?.(
      `pipeline: run ${spec.runId} ${step} failed after start (${error instanceof Error ? error.message : String(error)}); the ceiling alarm still applies`,
    );
  try {
    container
      .monitor()
      .then(
        // Resolves only on exit code 0 (Durable Object Container API).
        () => record("exited", 0),
        async (error: unknown) => {
          const code = monitorExitCode(error);
          // #1036: no exit code = the Container did not run to an exit
          // (e.g. a refused size or a failed boot); say why in the log. A run
          // already ended by stop/alarm is skipped: destroy() rejects too.
          if (code === null) {
            const cur = await store.get();
            if (cur && cur.runId === spec.runId && cur.endedAt === undefined)
              deps.log?.(
                `pipeline: run ${spec.runId} container ended without an exit code: ${monitorRejectionNote(error)}`,
              );
          }
          await record("failed", code);
        },
      )
      .catch((error: unknown) => afterStart("exit record", error));
  } catch (error) {
    afterStart("monitor", error);
  }
  try {
    // #901: waits for the Container to come up (a new image's first boot
    // after a deploy took over 30 s); bounded, never a reason to fail.
    // #1044 review L-g: a prefetch V's ceiling is longer than PIPELINE_MAX_RUN_MS
    // (runCeiling), but this idle timeout stays PIPELINE_MAX_RUN_MS on purpose:
    // a waiting V's object is polled every VERIFY_POLL_MS and its alarm fires
    // every PIPELINE_SETTLE_MS, so it is never idle for that long; the ceiling
    // alarm, not this timeout, bounds the run.
    await withStepTimeout(
      container.setInactivityTimeout(PIPELINE_MAX_RUN_MS),
      stepMs,
      "setInactivityTimeout",
    );
  } catch (error) {
    afterStart("setInactivityTimeout", error);
  }
  phase("timeout");
  deps.log?.(
    `pipeline: started run ${spec.runId} lane=${spec.lane} (${hosts.length} egress hosts${snapshot !== undefined ? ", snapshot replay" : ""}) in ${deps.now() - t0}ms: ${phases.join(" ")}`,
  );
  return { status: 202, body: { ok: true, runId: spec.runId, startedAt } };
}

/**
 * #869: re-applies the inactivity timeout of a Container that is already
 * running, from a Durable Object instance that did not start it.
 *
 * `setInactivityTimeout()` belongs to the Durable Object INSTANCE: "Each
 * Durable Object instance sets its own timeout. A Durable Object that
 * restarts ... starts without one. Set the timeout after `start()`, and set
 * it again in the constructor when the container is already running"
 * (Durable Object Container API docs). Without one, "Cloudflare stops the
 * container shortly after the Durable Object becomes inactive". Before
 * this, only `startPipelineRun` set it. When the instance that ran the start
 * was evicted while nobody called it (shadow replays left unpolled for
 * 140–170 s), the next `/status` built a new instance with NO timeout, and
 * the Container got SIGTERM (exit 143) ~20 s after that request ended; a
 * run polled every 20 s from the start never lost its first instance and
 * finished. The worker calls this in the constructor (inside
 * `blockConcurrencyWhile`, so no request runs before it) and again at the
 * top of status/alarm/summary (idempotent). The ceiling alarm still bounds
 * the run: the timeout only keeps an idle object from stopping it early.
 * Never throws (a failure is logged; the alarm still applies).
 */
export async function resumeInactivityTimeout(deps: {
  container: Pick<ContainerControl, "running" | "setInactivityTimeout">;
  log?: (line: string) => void;
}): Promise<boolean> {
  if (!deps.container.running) return false;
  try {
    await deps.container.setInactivityTimeout(PIPELINE_MAX_RUN_MS);
    return true;
  } catch (error) {
    deps.log?.(
      `pipeline: setInactivityTimeout on a running Container failed (${error instanceof Error ? error.message : String(error)}); the ceiling alarm still applies`,
    );
    return false;
  }
}

/** #841: /status's compact, secret-free view of the summary. */
export interface PipelineStatusSummary {
  nodes: number | null;
  edges: number | null;
  gate: RunSummary["gate"];
  /** CLI wall time, milliseconds. */
  duration: number;
  status: RunSummary["status"];
  /** #849: snapshot restore time, ms (absent for a networked build). */
  restore?: number | null;
  /** #860: a snapshot replay's embedding drift (report only). */
  embedding_drift?: RunSummary["embedding_drift"];
  /** #864: a snapshot replay's batch sensitivity (report only). */
  batch_sensitivity?: RunSummary["batch_sensitivity"];
  /** #884: the Container gate's verdict (a run started with `gate`). */
  gate_verdict?: RunSummary["gate_verdict"];
  /** #1187: the Container's memory peak, size, CPU time and memory kills. */
  usage?: RunUsage;
}

function endedByStop(run: PipelineRunRecord | null): boolean {
  return run?.outcome === "stopped" || run?.outcome === "timed_out";
}

export async function pipelineStatus(deps: {
  container: Pick<ContainerControl, "running">;
  store: Pick<RunStore, "get">;
}): Promise<{
  ok: true;
  running: boolean;
  run: PipelineRunRecord | null;
  exitCode: number | null;
  summary: PipelineStatusSummary | null;
  /** #845: where the run's output tree is in R2 (null: no slot recorded). */
  r2: ShadowStatus | null;
  /** #890: the shadow release version (null: the run was started without `gate`). */
  release: ReleaseStatus | null;
  /** #1052: present ONLY for a candidate-mode run: its ungated candidate (never a release). */
  candidate?: CandidateStatus;
}> {
  const run = await deps.store.get();
  const s = run?.summary;
  return {
    ok: true,
    running: deps.container.running,
    run,
    // monitor()'s code first; the summary's while (or when) monitor() has
    // not reported (e.g. a run longer than monitor()'s eviction window).
    // #842 review L2: a run the operator stopped or the ceiling ended has
    // no exit code of its own — the summary a killed wrapper may still post
    // (e.g. 143) is never shown as one.
    exitCode: endedByStop(run) ? null : (run?.exitCode ?? s?.exitCode ?? null),
    summary:
      s === undefined
        ? null
        : {
            nodes: s.nodes,
            edges: s.edges,
            gate: s.gate,
            duration: s.duration,
            status: s.status,
            ...(s.restore !== undefined ? { restore: s.restore } : {}),
            ...(s.embedding_drift !== undefined ? { embedding_drift: s.embedding_drift } : {}),
            ...(s.batch_sensitivity !== undefined
              ? { batch_sensitivity: s.batch_sensitivity }
              : {}),
            ...(s.gate_verdict !== undefined ? { gate_verdict: s.gate_verdict } : {}),
            ...(s.timing?.usage !== undefined ? { usage: s.timing.usage } : {}),
          },
    r2: shadowStatus(run),
    release: releaseStatus(run),
    ...(candidateStatus(run) !== null ? { candidate: candidateStatus(run)! } : {}),
  };
}

/** #841: stores the wrapper's summary for `runId` — once, and only while
 * that run is the stored one (a late post from an old run never lands on a
 * newer record). */
export async function recordRunSummary(
  store: Pick<RunStore, "get" | "put">,
  runId: string,
  summary: RunSummary,
  /** #1044 (prefetch): stamps a prefetch V's `verifyWait.summary_at` (L2). */
  now?: () => number,
): Promise<DeliverResult> {
  const cur = await store.get();
  if (cur === null || cur.runId !== runId) return { ok: false, error: "stale_run" };
  if (cur.summary !== undefined) return { ok: false, error: "duplicate" };
  const next: PipelineRunRecord = { ...cur, summary };
  if (cur.verifyWait !== undefined && now !== undefined)
    next.verifyWait = { ...cur.verifyWait, summary_at: now() };
  // Ended while unobserved (outcome unknown): the summary now knows.
  if (cur.outcome === "unknown") Object.assign(next, unobservedEnd(next));
  await store.put(next);
  return { ok: true };
}

/**
 * #849: how soon after the summary the Durable Object looks again (alarm)
 * whether the Container has exited (also the re-check interval of an alarm
 * that finds an open record without evidence of its end, #851).
 */
export const PIPELINE_SETTLE_MS = 30_000;

/**
 * #851: whether `running: false` may be taken as the end of `record`'s run.
 * `running` is false both after the Container ended and before the runtime
 * reports a just-started one (#849 used a fixed 60 s grace, which a slow
 * image pull outlives: the record would be closed `unknown` while the run
 * was still coming up). Evidence is one of: the wrapper's summary (posted
 * just before it exits), a `running: true` seen earlier by /status or the
 * alarm (`runningSeenAt`), or the 90-min ceiling having passed (the run can
 * no longer be legitimately alive). #1108: a routed run's 14-min ceiling is not
 * evidence: a /status poll just before the alarm would close the record without
 * the watch, and the alarm would then delete itself.
 */
export function endEvidence(record: PipelineRunRecord, now: number): boolean {
  return (
    record.summary !== undefined ||
    record.runningSeenAt !== undefined ||
    now >= watchDeadline(record)
  );
}

/** #851: records the first `running: true` observation of an open run. */
async function noteRunning(
  store: Pick<RunStore, "put">,
  cur: PipelineRunRecord,
  now: number,
): Promise<void> {
  if (cur.endedAt === undefined && cur.runningSeenAt === undefined)
    await store.put({ ...cur, runningSeenAt: now });
}

/**
 * #849: closes a record whose Container is no longer running but whose end
 * was never recorded. Before this, ONLY the in-memory `monitor()` callback
 * registered at start closed a record (endedAt/outcome); that promise lives
 * in the one Durable Object instance that ran the start, so when that
 * instance is gone (evicted, restarted, a new Worker version) the record
 * stayed `running: false` with no endedAt/outcome until a stop or the
 * 90-min ceiling alarm — the first parity pair (#758) showed exactly that:
 * a summary with exitCode 0 and an unended record. Now /status, the summary
 * and every alarm reconcile it: outcome from the summary's exit code, else
 * `unknown` — but only with evidence that the run ended (#851,
 * `endEvidence`); a `running: true` reading is remembered as that evidence.
 * The ceiling alarm is left in place (it then finds the record ended and
 * does nothing but delete itself), so this can never remove a running
 * Container's ceiling.
 */
export async function reconcileEndedRun(deps: {
  container: Pick<ContainerControl, "running">;
  store: Pick<RunStore, "get" | "put">;
  gate: StartGate;
  now: () => number;
}): Promise<boolean> {
  if (deps.gate.starting) return false;
  const cur = await deps.store.get();
  if (cur === null || cur.endedAt !== undefined) return false;
  const now = deps.now();
  if (deps.container.running) {
    await noteRunning(deps.store, cur, now);
    return false;
  }
  if (!endEvidence(cur, now)) return false;
  // Re-read after the await: the record may have changed meanwhile.
  if (deps.container.running) return false;
  await deps.store.put({ ...cur, endedAt: now, ...unobservedEnd(cur) });
  return true;
}

/**
 * #849: after the summary arrives (the wrapper posts it just before it
 * exits): close the record at once when the Container has already ended,
 * otherwise bring the alarm forward to PIPELINE_SETTLE_MS from now (never
 * later than the ceiling) so the record is closed soon after the exit even
 * when monitor() is gone and nobody asks /status.
 */
export async function settleAfterSummary(
  deps: {
    container: Pick<ContainerControl, "running">;
    store: Pick<RunStore, "get" | "put" | "setAlarm">;
    gate: StartGate;
    now: () => number;
  },
  runId: string,
): Promise<void> {
  if (await reconcileEndedRun(deps)) return;
  const cur = await deps.store.get();
  if (cur === null || cur.runId !== runId || cur.endedAt !== undefined) return;
  const ceiling = runCeiling(cur);
  await deps.store.setAlarm(Math.min(ceiling, deps.now() + PIPELINE_SETTLE_MS));
}

/**
 * #849: the Durable Object's alarm. Before the ceiling, a Container that
 * still runs keeps running and the alarm comes back after
 * PIPELINE_SETTLE_MS (never later than the ceiling); one that has ended has
 * its record closed (stopPipelineRun with nothing running = the summary's
 * outcome or unknown) — #851: only with `endEvidence`, otherwise the alarm
 * also comes back later. At or after the ceiling: `timed_out` as before; #1108:
 * a routed run that was never seen running is then watched on, like a stopped
 * one, until {@link watchDeadline}.
 */
export async function pipelineAlarm(deps: {
  container: ContainerControl;
  store: RunStore;
  gate: StartGate;
  now: () => number;
  /**
   * #1044 (prefetch): one step of a waiting V's wait (run-verify-wait.ts
   * advanceVerifyWait: peek A's DO, maybe resolve A's release or end the
   * wait). Called only for a waiting prefetch record; a throw is ignored (the
   * next alarm or poll retries).
   */
  advanceVerify?: (runId: string) => Promise<unknown>;
}): Promise<{ ok: true; rescheduled: boolean }> {
  // #904 review: a start in progress (no longer under blockConcurrencyWhile,
  // so the alarm can fire during one): look again after PIPELINE_SETTLE_MS
  // instead of throwing into the runtime's alarm retries. The start then
  // writes its own ceiling alarm (or its rollback re-arms the previous
  // run's); the earlier alarm only re-checks and re-arms with
  // min(ceiling, now + settle).
  const rearmWhileStarting = async (): Promise<{ ok: true; rescheduled: true }> => {
    // #907 audit: never later than the stored run's ceiling (the start may
    // still answer 409/503 without writing its own alarm).
    const at = deps.now() + PIPELINE_SETTLE_MS;
    // Only a run that may still hold a Container (open, or boot-watched)
    // bounds it; an ended one's past ceiling would make this a 1 s loop.
    const held = await deps.store.get();
    const bounds = held !== null && (held.endedAt === undefined || bootWatched(held, deps.now()));
    // #1108: an ended one by its watch, whose ceiling may be long past.
    const ceiling = !bounds
      ? Number.POSITIVE_INFINITY
      : held.endedAt === undefined
        ? runCeiling(held)
        : watchDeadline(held);
    await deps.store.setAlarm(Math.min(at, Math.max(ceiling, deps.now() + 1_000)));
    return { ok: true, rescheduled: true };
  };
  if (deps.gate.starting) return rearmWhileStarting();
  // #1044 (prefetch): a waiting V peeks A at every alarm too, so its wait
  // ends even when its wrapper stopped polling.
  const before = deps.advanceVerify === undefined ? null : await deps.store.get();
  let stepped = false;
  if (deps.advanceVerify !== undefined && verifyWaiting(before)) {
    stepped = true;
    try {
      await deps.advanceVerify(before!.runId);
    } catch {
      // the next alarm or poll retries; the ceiling still applies
    }
  }
  // #1044 review L-b: the wait step awaited, so a start may have begun since
  // the check above: look again after the settle time instead of stopping a
  // run that is being replaced (stop would answer `starting`).
  if (stepped && deps.gate.starting) return rearmWhileStarting();
  const cur = await deps.store.get();
  const now = deps.now();
  // #1044 (prefetch): the DO ended the wait (A failed, stopped, refused, gave
  // no release, was replaced or never came, or the bound passed) and the
  // Container did not exit by itself within VERIFY_END_GRACE_MS: destroy it.
  if (verifyWaitOverdue(cur, now) && !deps.gate.starting) {
    await stopPipelineRun(deps, "stopped");
    return { ok: true, rescheduled: false };
  }
  if (cur !== null && cur.endedAt === undefined) {
    const ceiling = runCeiling(cur);
    if (now < ceiling) {
      const running = deps.container.running;
      if (running) await noteRunning(deps.store, cur, now);
      // #851: not running yet and no evidence it ever ran: still coming up
      // (or lost) — look again later; the ceiling closes it at the latest.
      if (running || !endEvidence(cur, now)) {
        await deps.store.setAlarm(Math.min(ceiling, now + PIPELINE_SETTLE_MS));
        return { ok: true, rescheduled: true };
      }
    }
  }
  // #906: stopped while unconfirmed and nothing has come up yet: keep
  // watching until the deadline. One that came up is destroyed below.
  if (bootWatched(cur, now) && cur !== null && !deps.container.running) {
    await deps.store.setAlarm(Math.min(watchDeadline(cur), now + PIPELINE_SETTLE_MS));
    return { ok: true, rescheduled: true };
  }
  // Not starting: checked above (and again after the wait step, the only
  // await that reaches outside this object's storage): stop cannot refuse.
  await stopPipelineRun(deps, "timed_out");
  return { ok: true, rescheduled: false };
}

/**
 * Stops the Container (operator `stop`, or the hard-ceiling alarm).
 *
 * #1108: `onlyRunId` (RoutedRuns) names the run to stop. When the slot stores
 * another run, or none, nothing of it is touched (`held: false`): a cleanup
 * that arrives late must not end the next request's Container. The named
 * runId is then consumed, so a start of it that is still on its way is refused
 * (`run_id_used`) instead of running after its own stop.
 */
export async function stopPipelineRun(
  deps: {
    container: ContainerControl;
    store: RunStore;
    gate: StartGate;
    now: () => number;
    log?: (line: string) => void;
  },
  outcome: "stopped" | "timed_out",
  onlyRunId?: string,
): Promise<{ ok: true; wasRunning: boolean; held?: false } | { ok: false; error: "starting" }> {
  // L3: a start in progress has written its record and alarm but not yet
  // run the Container; ending that record now would leave the Container
  // about to start without its ceiling alarm. The operator retries.
  if (deps.gate.starting) return { ok: false, error: "starting" };
  const wasRunning = deps.container.running;
  const cur = await deps.store.get();
  if (onlyRunId !== undefined && cur?.runId !== onlyRunId) {
    if ((await deps.store.runIdConsumed?.(onlyRunId)) !== true)
      await deps.store.consumeRunId?.(onlyRunId);
    return { ok: true, wasRunning: false, held: false };
  }
  const now = deps.now();
  // #906: open with no evidence its Container ever ran (it may still be
  // booting — `running: false` cannot tell): destroy() anyway, and keep an
  // alarm instead of deleting it, so a Container that comes up after the
  // stop is still destroyed (before: no destroy(), alarm deleted, no
  // ceiling for a boot that completed later).
  const unconfirmed = !wasRunning && cur !== null && unconfirmedOpenRun(cur, now);
  // #907 review M1: a SECOND stop of a run already stopped while
  // unconfirmed finds `endedAt` set; it used to take the deleteAlarmIfRun
  // path below and delete the 30 s watch alarm, so a Container finishing
  // its boot afterwards had no ceiling. Idempotent now: destroy() again
  // (best effort), keep the record as the first stop wrote it, re-arm the
  // watch. Same for the N-th stop.
  if (!wasRunning && cur !== null && bootWatched(cur, now)) {
    await destroyBestEffort(deps, cur.runId, outcome);
    await rearmWatchIfRun(deps, cur);
    return { ok: true, wasRunning };
  }
  // L4: the final outcome is written BEFORE destroy(): destroy() makes
  // monitor() reject, and that callback must find the run already ended
  // (timed_out / stopped) instead of recording "failed" first.
  if (cur && cur.endedAt === undefined) {
    // A Container that already ended (its exit was not recorded) is not a
    // timeout, nor a stop: #841 records what the summary knows (or unknown).
    const end = wasRunning || unconfirmed ? { outcome } : unobservedEnd(cur);
    await deps.store.put({
      ...cur,
      endedAt: now,
      ...end,
      ...(unconfirmed ? { stoppedUnconfirmedAt: now } : {}),
    });
  }
  if (wasRunning) await deps.container.destroy(new Error(`pipeline run ${outcome}`));
  else if (unconfirmed) await destroyBestEffort(deps, cur.runId, outcome);
  if (unconfirmed) {
    await rearmWatchIfRun(deps, cur);
    return { ok: true, wasRunning };
  }
  // #819: destroy() opens the input gate; a new start may have written its
  // own record and ceiling alarm meanwhile — never delete that one.
  await deleteAlarmIfRun(deps.store, cur?.runId);
  return { ok: true, wasRunning };
}

/** #906: destroy() of a run that may still be booting. A throw (nothing to
 * destroy yet, or the runtime refused) is logged: the watch alarm destroys
 * the Container once it comes up. */
async function destroyBestEffort(
  deps: { container: ContainerControl; log?: (line: string) => void },
  runId: string,
  outcome: "stopped" | "timed_out",
): Promise<void> {
  try {
    await deps.container.destroy(new Error(`pipeline run ${outcome} while unconfirmed`));
  } catch (error) {
    deps.log?.(
      `pipeline: destroy() of unconfirmed run ${runId} failed (${error instanceof Error ? error.message : String(error)}); the alarm keeps watching`,
    );
  }
}

/** #906: re-arms the boot watch of `run` at min(deadline, now + settle) —
 * only while the stored record is still that run (#819: destroy() opens
 * the input gate; a new start may have written its own ceiling alarm). */
async function rearmWatchIfRun(
  deps: { store: RunStore; now: () => number },
  run: PipelineRunRecord,
): Promise<void> {
  const after = await deps.store.get();
  if (after !== null && after.runId === run.runId)
    await deps.store.setAlarm(Math.min(watchDeadline(run), deps.now() + PIPELINE_SETTLE_MS));
}
