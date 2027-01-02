// #1108 (design 57 §19.9.6, D-57-51 / D-57-52 / D-57-53): the internal,
// unattended way to run ONE pair of Containers (the theme build A in candidate
// mode on `shadow-0` and its verify run V, on `shadow-1`, which the caller starts
// a little later: #1187).
//
// Reached only as the named entrypoint `RoutedRuns` of the pipeline Worker
// (worker.ts), i.e. only by a Worker that declares a service binding with
// `entrypoint: "RoutedRuns"`: a named entrypoint has no URL
// (developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/
// and …/service-bindings/rpc/#named-entrypoints). PIPELINE_ENABLED and
// PIPELINE_TOKEN guard the operator's HTTP routes only and are never read here.
//
// The caller names a request, a theme and develop's commit and tree, nothing
// else. The CLI arguments, the evidence switches, the instance size, the lanes
// and the slots are constants of this file.
//
// Pure (no `cloudflare:workers` import) so every rule is unit-tested in Node;
// the two slot objects are reached through RoutedSlotBackend.

import { THEME_INPUT_PATTERN } from "@paperpilot/core/slug";
import {
  type PipelineEnv,
  type PipelineInstance,
  type PipelineRunSpec,
  type PipelineSlot,
  parseRunSpec,
} from "./container-env.js";
import {
  bootWatched,
  PIPELINE_START_BOOT_GRACE_MS,
  type PipelineRunOutcome,
  type PipelineRunRecord,
  type PipelineStatusSummary,
  type pipelineStatus,
} from "./container-run.js";
import type { CandidateStatus } from "./run-candidate.js";
import type { ReleaseStatus } from "./run-release.js";
import type { VerifyWaitRecord } from "./run-verify-wait.js";

// ------------------------------------------------------------ what is fixed

/** A's slot; its Durable Object also holds the day's count. */
export const ROUTED_SOURCE_SLOT: PipelineSlot = "shadow-0";
export const ROUTED_VERIFY_SLOT: PipelineSlot = "shadow-1";
/** D-57-52: pairs per UTC day, rehearsals included. */
export const ROUTED_PAIRS_PER_DAY = 10;
/**
 * #1150: the size is chosen per start (`durable_object` scheduling policy), so
 * A and V differ without a second class or application. A waits for upstream
 * APIs and has 2 vCPU; V's G8 takes one vitest worker per vCPU, up to 4
 * (apps/pipeline containerGate.ts gateVitestWorkers).
 * #1187: memory is billed by size and time, waiting included, and the largest
 * measured peak is 1.94 GiB (V's gate with 4 workers), so both get 4 GiB.
 */
const ROUTED_INSTANCES = {
  "4gib": { a: "2cpu-4gib", v: "4cpu-4gib" },
  /** The sizes before #1187: 8 GiB and 12 GiB, same vCPU and disk. */
  standard: { a: "standard-3", v: "standard-4" },
} as const satisfies Record<string, { a: PipelineInstance; v: PipelineInstance }>;
/** The one line to change to go back: `"standard"`. */
export const ROUTED_SIZES: keyof typeof ROUTED_INSTANCES = "4gib";
export const ROUTED_SOURCE_INSTANCE: PipelineInstance = ROUTED_INSTANCES[ROUTED_SIZES].a;
/** #1194: V's cost is held when A starts. */
export const ROUTED_VERIFY_INSTANCE: PipelineInstance = ROUTED_INSTANCES[ROUTED_SIZES].v;
/** theme-on-demand.yml's quick generate step after `--theme` (a test pins them equal). */
export const ROUTED_THEME_ARGS = [
  "--depth",
  "1",
  "--seeds",
  "5",
  "--width",
  "8",
  "--since-year",
  "2018",
  "--llm-strict",
  "ambiguous",
  "--primary-source",
  "openalex",
  "--auto-expand",
  "--defer-sparse-expansion",
  "--match-published",
] as const;
/** The switches of a new field's first GitHub build (arXiv budget 10, #702). */
export const ROUTED_FEATURES = {
  arxiv_html: "on",
  arxiv_html_max_fetches: 10,
  crossref_references: "on",
  dblp_venues: "on",
  s2_descendant_search: "off",
} as const;

// ------------------------------------------------------------ the request

export interface RoutedRequest {
  request_id: string;
  theme: string;
  /** develop's commit T the pair builds on and is gated against. */
  tip: string;
  /** T's git tree id. */
  tree: string;
}

/** `theme-<uuid>` (a visitor's request) or `rehearsal-<uuid>`: at most 46
 * characters, so the `a-` / `v-` run ids fit the 48 a runId may have. */
export const ROUTED_REQUEST_ID_RE =
  /^(?:theme|rehearsal)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{40}$/;

/** A plain object with exactly `keys`, every value a string; else null. */
function exactStrings(value: unknown, keys: readonly string[]): Record<string, string> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const own = Object.keys(v);
  if (own.length !== keys.length || !keys.every((k) => Object.hasOwn(v, k))) return null;
  if (!keys.every((k) => typeof v[k] === "string")) return null;
  return v as Record<string, string>;
}

/** Exactly `{request_id, theme, tip, tree}`; any other field is a refusal. */
export function parseRoutedRequest(value: unknown): RoutedRequest | null {
  const v = exactStrings(value, ["request_id", "theme", "tip", "tree"]);
  if (v === null) return null;
  const { request_id = "", theme = "", tip = "", tree = "" } = v;
  if (!ROUTED_REQUEST_ID_RE.test(request_id) || !THEME_INPUT_PATTERN.test(theme)) return null;
  if (!SHA_RE.test(tip) || !SHA_RE.test(tree)) return null;
  return { request_id, theme, tip, tree };
}

/** Exactly `{request_id}`. */
export function parseRoutedId(value: unknown): string | null {
  const id = exactStrings(value, ["request_id"])?.request_id;
  return id !== undefined && ROUTED_REQUEST_ID_RE.test(id) ? id : null;
}

/** The pair's run ids: fixed by the request, so a repeat names the same runs. */
export function routedRunIds(requestId: string): { a: string; v: string } {
  return { a: `a-${requestId}`, v: `v-${requestId}` };
}

/** The two start specs, through the same parser as the operator's start body. */
export function routedSpecs(req: RoutedRequest): { a: PipelineRunSpec; v: PipelineRunSpec } {
  const ids = routedRunIds(req.request_id);
  const spec = (
    slot: PipelineSlot,
    instance: PipelineInstance,
    body: Record<string, unknown>,
  ): PipelineRunSpec => {
    const parsed = parseRunSpec({ ...body, instance });
    if (!parsed.ok) throw new TypeError(`routed spec refused: ${parsed.error}`);
    return { ...parsed.spec, slot, routed: { request_id: req.request_id } };
  };
  return {
    a: spec(ROUTED_SOURCE_SLOT, ROUTED_INSTANCES[ROUTED_SIZES].a, {
      runId: ids.a,
      lane: "quick",
      args: ["--theme", req.theme, ...ROUTED_THEME_ARGS],
      features: ROUTED_FEATURES,
      gate: { mode: "candidate", tip: req.tip, tree: req.tree },
    }),
    v: spec(ROUTED_VERIFY_SLOT, ROUTED_INSTANCES[ROUTED_SIZES].v, {
      runId: ids.v,
      lane: "background",
      args: [],
      gate: {
        mode: "verify",
        tip: req.tip,
        tree: req.tree,
        code: "image",
        prefetch: true,
        verify_run: ids.a,
        verify_slot: ROUTED_SOURCE_SLOT,
        verify_source: "candidate",
      },
    }),
  };
}

/** D-57-53: the develop commit the deployed image was built from, stamped into
 * the Worker's vars by pipeline-deploy.yml; null = not known (the caller must
 * then treat the image as stale). */
export function pipelineImageCommit(env: Pick<PipelineEnv, "PIPELINE_IMAGE_COMMIT">) {
  const v = env.PIPELINE_IMAGE_COMMIT;
  return typeof v === "string" && SHA_RE.test(v) ? v : null;
}

// ------------------------------------------------------------ the day's count

/** One counted request (the value of ROUTED_LEDGER_KEY is a list of these). */
export interface RoutedLedgerEntry extends RoutedRequest {
  /** UTC day (`YYYY-MM-DD`) the pair was counted on. */
  day: string;
  at: number;
  /** The caller stopped the request: it never starts again. */
  stopped_at?: number;
}

export const ROUTED_LEDGER_KEY = "routed-pairs";
/** Stops that arrived before their request was counted (a list of {@link RoutedStop}). */
export const ROUTED_STOPS_KEY = "routed-stops";
/** A request lives under an hour; a week keeps repeats free of a second count. */
export const ROUTED_LEDGER_KEEP_MS = 7 * 24 * 60 * 60_000;
/** How long after its count a request may still start: the request's own limit.
 * Must stay below RUN_ID_TOMBSTONE_TTL_MS: after that the run ids are free
 * again, and an old request would start a second pair under its first count. */
export const ROUTED_REQUEST_TTL_MS = 30 * 60_000;

export interface RoutedStop {
  request_id: string;
  at: number;
}

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** The stored list; a value of another shape throws (nothing starts uncounted). */
export function readRoutedLedger(stored: unknown): RoutedLedgerEntry[] {
  if (stored === undefined) return [];
  if (!Array.isArray(stored)) throw new TypeError("routed ledger unreadable");
  return stored as RoutedLedgerEntry[];
}

/** Like {@link readRoutedLedger}: unreadable stops start nothing. */
export function readRoutedStops(stored: unknown): RoutedStop[] {
  if (stored === undefined) return [];
  if (!Array.isArray(stored)) throw new TypeError("routed stops unreadable");
  return stored as RoutedStop[];
}

/** The stops to store after a stop of `requestId`, counted or not. */
export function addRoutedStop(
  stops: readonly RoutedStop[],
  requestId: string,
  now: number,
): RoutedStop[] {
  const kept = stops.filter(
    (s) => s.request_id !== requestId && now - s.at < ROUTED_LEDGER_KEEP_MS,
  );
  return [...kept, { request_id: requestId, at: now }];
}

export interface RoutedLedgerView {
  entry: RoutedLedgerEntry | null;
  /** The caller stopped it, before or after it was counted. */
  stopped: boolean;
  pairs_today: number;
}

export function viewRoutedLedger(
  entries: readonly RoutedLedgerEntry[],
  stops: readonly RoutedStop[],
  requestId: string,
  now: number,
): RoutedLedgerView {
  const day = utcDay(now);
  const entry = entries.find((e) => e.request_id === requestId) ?? null;
  return {
    entry,
    stopped:
      entry?.stopped_at !== undefined ||
      stops.some((s) => s.request_id === requestId && now - s.at < ROUTED_LEDGER_KEEP_MS),
    pairs_today: entries.filter((e) => e.day === day).length,
  };
}

export type RoutedClaimError =
  | "request_mismatch"
  | "request_stopped"
  | "request_expired"
  | "daily_limit";

/** Why `req` may not start, from the ledger alone; null = it may. */
export function routedRefusal(
  view: RoutedLedgerView,
  req: RoutedRequest,
  now: number,
): RoutedClaimError | null {
  const { entry } = view;
  if (
    entry !== null &&
    (entry.theme !== req.theme || entry.tip !== req.tip || entry.tree !== req.tree)
  )
    return "request_mismatch";
  if (view.stopped) return "request_stopped";
  if (entry === null) return view.pairs_today >= ROUTED_PAIRS_PER_DAY ? "daily_limit" : null;
  return now - entry.at > ROUTED_REQUEST_TTL_MS ? "request_expired" : null;
}

/** Counts `req` once. `entries` is the list to store, null when nothing changed. */
export function claimRoutedPair(
  entries: readonly RoutedLedgerEntry[],
  stops: readonly RoutedStop[],
  req: RoutedRequest,
  now: number,
): { ok: true; entries: RoutedLedgerEntry[] | null } | { ok: false; error: RoutedClaimError } {
  const view = viewRoutedLedger(entries, stops, req.request_id, now);
  const error = routedRefusal(view, req, now);
  if (error !== null) return { ok: false, error };
  if (view.entry !== null) return { ok: true, entries: null };
  const kept = entries.filter((e) => now - e.at < ROUTED_LEDGER_KEEP_MS);
  return { ok: true, entries: [...kept, { ...req, day: utcDay(now), at: now }] };
}

// ------------------------------------------------------------ one slot

/** Whether the slot can take a new run (the rules startPipelineRun refuses by). */
export function routedSlotBusy(input: {
  record: PipelineRunRecord | null;
  running: boolean;
  starting: boolean;
  now: number;
}): boolean {
  const { record, now } = input;
  if (input.running || input.starting) return true;
  if (record === null) return false;
  if (record.endedAt === undefined) return true;
  return bootWatched(record, now) && now < record.startedAt + PIPELINE_START_BOOT_GRACE_MS;
}

/** What the slot's Durable Object says about one named run. */
export interface RoutedSlotView {
  /** Whose record the slot stores (`other` may have ended long ago). */
  holds: "none" | "this" | "other";
  /** A start in progress, and whose. */
  starting: "none" | "this" | "other";
  /** The slot cannot take a new run now. */
  busy: boolean;
  /** /status of the named run; null unless `holds` is `this`. */
  status: Awaited<ReturnType<typeof pipelineStatus>> | null;
}

export type RoutedSlotStart =
  /** `started: false` = this run is already the slot's. */
  { ok: true; started: boolean; startedAt: number } | { ok: false; error: string };

export type RoutedSlotStop =
  | { ok: true; wasRunning: boolean; held?: false }
  | { ok: false; error: "starting" };

/** The slot's PipelineContainer Durable Object, as RoutedRuns uses it. */
export interface RoutedSlotBackend {
  routedView(runId: string): Promise<RoutedSlotView>;
  /** `claim`: count the request in THIS object's ledger first (shadow-0 only). */
  startRouted(spec: PipelineRunSpec, claim: RoutedRequest | null): Promise<RoutedSlotStart>;
  stopRun(runId: string): Promise<RoutedSlotStop>;
  routedLedger(requestId: string): Promise<RoutedLedgerView>;
  /** Marks the request stopped, counted or not. */
  stopRoutedRequest(requestId: string): Promise<void>;
}

export interface RoutedDeps {
  slot(slot: PipelineSlot): RoutedSlotBackend;
  imageCommit: string | null;
  now: () => number;
  log?: (line: string) => void;
}

// ------------------------------------------------------------ the answers

/** One run of the pair. Every field but `slot`, `run_id`, `holds`, `starting`
 * and `busy` is null unless the slot holds this run. */
export interface RoutedRunView {
  slot: PipelineSlot;
  run_id: string;
  holds: RoutedSlotView["holds"];
  starting: RoutedSlotView["starting"];
  busy: boolean;
  running: boolean | null;
  run: {
    startedAt: number;
    endedAt: number | null;
    /** The word on how the run ended; read this first (see RoutedStatus). */
    outcome: PipelineRunOutcome | null;
    exitCode: number | null;
    int8Kernel: string | null;
  } | null;
  summary: PipelineStatusSummary | null;
  /** V only: `error` / `source_reason` say why V's wait for A ended. */
  verifyWait: VerifyWaitRecord | null;
  /** A only. */
  candidate: CandidateStatus | null;
  /** V only. */
  release: ReleaseStatus | null;
}

/**
 * How a caller reads the end of a pair: `a.run.outcome`, `v.run.outcome` and
 * `v.verifyWait.error`. NOT `a.candidate.state`, which stays `pending` for ever
 * when A was stopped, and NOT `v.release.reason`, which is then
 * `verify_marker_missing` (V has no source to name) whatever really happened.
 */
export interface RoutedStatus {
  ok: true;
  request_id: string;
  image_commit: string | null;
  /** The request was counted here (its start got as far as A's). */
  known: boolean;
  stopped: boolean;
  pairs_today: number;
  pairs_per_day: number;
  a: RoutedRunView;
  v: RoutedRunView;
}

export type RoutedError =
  | "invalid_request"
  /** Another run (or its start) holds a slot. Nothing of it was touched.
   * Retryable only with `a_started`: V's slot may still come free for A. */
  | "busy"
  | "daily_limit"
  /** #1194: the month's cost ceiling (only with COST_PERMIT `enforce`). */
  | "cost_ceiling"
  | "request_mismatch"
  | "request_stopped"
  /** Counted over 30 minutes ago (ROUTED_REQUEST_TTL_MS): use a new request. */
  | "request_expired"
  /** An earlier call of the same request is still starting the run. */
  | "starting"
  /** A ended without success, so V was not started. */
  | "source_ended"
  /** `reason` says why the slot refused. */
  | "a_not_started"
  | "v_not_started"
  | "stop_incomplete"
  | "unavailable";

export interface RoutedFailure {
  ok: false;
  error: RoutedError;
  /** Calling again with the same request can still succeed. */
  retryable: boolean;
  image_commit: string | null;
  reason?: string;
  slot?: PipelineSlot;
  /** On any error: A is this request's and may be running alone. Call again
   * while `retryable`, otherwise stop; never just leave. */
  a_started?: true;
}

export interface RoutedStarted {
  ok: true;
  request_id: string;
  image_commit: string | null;
  a: { slot: PipelineSlot; run_id: string; started: boolean };
  v: { slot: PipelineSlot; run_id: string; started: boolean };
}

type FailureExtra = Partial<Omit<RoutedFailure, "ok" | "error" | "image_commit">>;

/** Slot refusals before the runId was consumed that a later call may not meet. */
const RETRYABLE_REASONS: readonly string[] = ["shadow_check_failed", "cost_permit_unavailable"];
/** The ledger's refusals, passed on as they are. */
const CLAIM_ERRORS: readonly string[] = [
  "daily_limit",
  "request_mismatch",
  "request_stopped",
  "request_expired",
] satisfies RoutedClaimError[];
/** startPipelineRun's words for "the slot is someone else's". */
const BUSY_REASONS: readonly string[] = ["busy", "already_running", "booting", "stop_required"];

/**
 * Starts what is missing of the pair. #1187: with `part: "source"` only A (V's
 * slot must be free all the same); the same request without it starts V then.
 */
export async function startRoutedPair(
  deps: RoutedDeps,
  raw: unknown,
  part: "pair" | "source" = "pair",
): Promise<RoutedStarted | RoutedFailure> {
  const fail = (error: RoutedError, extra: FailureExtra = {}): RoutedFailure => ({
    ok: false,
    error,
    retryable: false,
    image_commit: deps.imageCommit,
    ...extra,
  });
  const req = parseRoutedRequest(raw);
  if (req === null) return fail("invalid_request");
  const specs = routedSpecs(req);
  const done = (aStarted: boolean, vStarted: boolean): RoutedStarted => ({
    ok: true,
    request_id: req.request_id,
    image_commit: deps.imageCommit,
    a: { slot: ROUTED_SOURCE_SLOT, run_id: specs.a.runId, started: aStarted },
    v: { slot: ROUTED_VERIFY_SLOT, run_id: specs.v.runId, started: vStarted },
  });
  /** A slot's refusal in this interface's words. */
  const refused = (who: "a" | "v", reason: string, extra: FailureExtra): RoutedFailure => {
    const slot = who === "a" ? ROUTED_SOURCE_SLOT : ROUTED_VERIFY_SLOT;
    if (BUSY_REASONS.includes(reason))
      return fail("busy", { slot, retryable: extra.a_started === true, ...extra });
    if (reason === "starting") return fail("starting", { retryable: true, slot, ...extra });
    if (reason === "cost_ceiling") return fail("cost_ceiling", { slot, ...extra });
    if (CLAIM_ERRORS.includes(reason)) return fail(reason as RoutedClaimError, extra);
    return fail(who === "a" ? "a_not_started" : "v_not_started", {
      reason,
      slot,
      retryable: RETRYABLE_REASONS.includes(reason),
      ...extra,
    });
  };
  let aHeld = false;
  const held = () => (aHeld ? { a_started: true as const } : {});
  try {
    const source = deps.slot(ROUTED_SOURCE_SLOT);
    const verify = deps.slot(ROUTED_VERIFY_SLOT);
    const [ledger, a, v] = await Promise.all([
      source.routedLedger(req.request_id),
      source.routedView(specs.a.runId),
      verify.routedView(specs.v.runId),
    ]);
    const refusal = routedRefusal(ledger, req, deps.now());
    aHeld = a.holds === "this";
    if (refusal !== null) return fail(refusal, held());
    if (a.starting === "this" || v.starting === "this")
      return fail("starting", { retryable: true, ...held() });
    // V only ever starts after A: the pair was started by an earlier call.
    if (v.holds === "this") return done(false, false);
    // Both slots are looked at before anything is counted or started.
    if (v.busy) return fail("busy", { slot: ROUTED_VERIFY_SLOT, retryable: aHeld, ...held() });
    let aStarted = false;
    if (aHeld) {
      const run = a.status?.run;
      if (run?.endedAt !== undefined && run.outcome !== "exited")
        return fail("source_ended", { reason: run.outcome ?? "unknown", ...held() });
    } else {
      if (a.busy) return fail("busy", { slot: ROUTED_SOURCE_SLOT });
      const r = await source.startRouted(specs.a, req);
      if (!r.ok) return refused("a", r.error, {});
      aStarted = r.started;
      aHeld = true;
    }
    if (part === "source") return done(aStarted, false);
    const r = await verify.startRouted(specs.v, null);
    if (!r.ok) return refused("v", r.error, held());
    return done(aStarted, r.started);
  } catch (error) {
    // The slot may or may not have acted: the same call again finds out.
    deps.log?.(
      `pipeline: routed ${req.request_id} start failed (${error instanceof Error ? error.message : String(error)})`,
    );
    return fail("unavailable", { retryable: true, ...held() });
  }
}

function runView(slot: PipelineSlot, runId: string, view: RoutedSlotView): RoutedRunView {
  const s = view.holds === "this" ? view.status : null;
  const run = s?.run ?? null;
  return {
    slot,
    run_id: runId,
    holds: view.holds,
    starting: view.starting,
    busy: view.busy,
    running: s?.running ?? null,
    run:
      run === null
        ? null
        : {
            startedAt: run.startedAt,
            endedAt: run.endedAt ?? null,
            outcome: run.outcome ?? null,
            exitCode: s?.exitCode ?? null,
            int8Kernel: run.int8Kernel ?? null,
          },
    summary: s?.summary ?? null,
    verifyWait: run?.verifyWait ?? null,
    candidate: s?.candidate ?? null,
    release: s?.release ?? null,
  };
}

/** The pair's state; also the read-only look before a start (slots, image). */
export async function routedPairStatus(
  deps: RoutedDeps,
  raw: unknown,
): Promise<RoutedStatus | RoutedFailure> {
  const id = parseRoutedId(raw);
  const base = { ok: false as const, image_commit: deps.imageCommit };
  if (id === null) return { ...base, error: "invalid_request", retryable: false };
  const ids = routedRunIds(id);
  try {
    const source = deps.slot(ROUTED_SOURCE_SLOT);
    const [ledger, a, v] = await Promise.all([
      source.routedLedger(id),
      source.routedView(ids.a),
      deps.slot(ROUTED_VERIFY_SLOT).routedView(ids.v),
    ]);
    return {
      ok: true,
      request_id: id,
      image_commit: deps.imageCommit,
      known: ledger.entry !== null,
      stopped: ledger.stopped,
      pairs_today: ledger.pairs_today,
      pairs_per_day: ROUTED_PAIRS_PER_DAY,
      a: runView(ROUTED_SOURCE_SLOT, ids.a, a),
      v: runView(ROUTED_VERIFY_SLOT, ids.v, v),
    };
  } catch (error) {
    deps.log?.(
      `pipeline: routed ${id} status failed (${error instanceof Error ? error.message : String(error)})`,
    );
    return { ...base, error: "unavailable", retryable: true };
  }
}

/** `not_held`: the slot stores another run (or none) and was left alone. */
export type RoutedStopWord = "stopped" | "not_held" | "starting" | "failed";

export interface RoutedStopped {
  ok: true;
  request_id: string;
  a: RoutedStopWord;
  v: RoutedStopWord;
}

/**
 * Stops the request's own two runs, by name. A slot that holds another run is
 * left alone, so a late cleanup never ends the next request's Containers. The
 * request never starts again afterwards, a start still on its way included.
 */
export async function stopRoutedPair(
  deps: RoutedDeps,
  raw: unknown,
): Promise<RoutedStopped | (RoutedFailure & { a?: RoutedStopWord; v?: RoutedStopWord })> {
  const id = parseRoutedId(raw);
  const base = { ok: false as const, image_commit: deps.imageCommit };
  if (id === null) return { ...base, error: "invalid_request", retryable: false };
  const ids = routedRunIds(id);
  const failed = (what: string, error: unknown) =>
    deps.log?.(
      `pipeline: routed ${id} ${what} failed (${error instanceof Error ? error.message : String(error)})`,
    );
  // First, so that no repeated start gets in between; a failure here never
  // keeps the Containers running.
  let marked = true;
  try {
    await deps.slot(ROUTED_SOURCE_SLOT).stopRoutedRequest(id);
  } catch (error) {
    marked = false;
    failed("stop mark", error);
  }
  const stopOne = async (slot: PipelineSlot, runId: string): Promise<RoutedStopWord> => {
    try {
      const r = await deps.slot(slot).stopRun(runId);
      if (!r.ok) return "starting";
      return r.held === false ? "not_held" : "stopped";
    } catch (error) {
      failed(`stop of ${slot}`, error);
      return "failed";
    }
  };
  const [a, v] = await Promise.all([
    stopOne(ROUTED_SOURCE_SLOT, ids.a),
    stopOne(ROUTED_VERIFY_SLOT, ids.v),
  ]);
  const settled = (w: RoutedStopWord) => w === "stopped" || w === "not_held";
  if (marked && settled(a) && settled(v)) return { ok: true, request_id: id, a, v };
  return { ...base, error: "stop_incomplete", retryable: true, a, v };
}
