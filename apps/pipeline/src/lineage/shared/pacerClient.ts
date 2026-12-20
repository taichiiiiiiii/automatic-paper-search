/**
 * Stage 1 global Pacer client (design 56 §1.5, #742).
 *
 * The Worker's Pacer Durable Object (`apps/api/src/lib/pacer.ts`) hands out
 * send slots for S2 and arxiv.org across every run. This client asks it for
 * a slot before each send, ON TOP of the run's own pacer (the S2 pacer in
 * `s2Citations.ts`, #555, and the arXiv pacer in `arxivPacer.ts`, #605),
 * which keeps working unchanged.
 *
 * Off unless both `PAPERPILOT_PACER_URL` and `PAPERPILOT_PACER_TOKEN` are
 * set: then {@link processPacerGate} returns `null` and no caller makes a
 * single extra request (the audited themes' bytes cannot depend on it).
 *
 * Protocol (the reviews on #742 and #768 are binding; #766 fixed the
 * livelock the first measurement found):
 *  - reserve `{resource, lane, runId[, span]}`; wait `waitMs` — measured by
 *    the DO's clock — on the local clock. Never wait until the absolute
 *    `notBefore` (the two clocks differ).
 *  - grace (PR2b): lateness of an uncommitted slot is measured from BEFORE
 *    the reserve request — (local time since the reserve request started)
 *    − waitMs — so the reply's travel time counts as lateness too (the DO
 *    computed waitMs somewhere inside that request). Past the allowance
 *    sending now would shrink the real gap to the next slot below the
 *    limit; cancel (best effort) and reserve again. The allowance is
 *    min(graceMs, intervalMs − min gap) (+ (span − 1) × intervalMs for a
 *    wide S2 slot), so interval − allowance ≥ the min gap (S2 1300 ms =
 *    1 req/s + 300 ms, arXiv 15.5 s = Crawl-delay + 500 ms) even against a
 *    Pacer with other intervals (pinned by apps/api/test/lib/pacer.test.ts).
 *    #766: S2 grace 300 ms (the reserve round trip from GitHub runners is
 *    p50 140 / max 296 ms); #768: DO S2 interval 1600 ms (min gap widened
 *    for a cold TLS connection, see apps/api/src/lib/pacer.ts).
 *  - background lane: claim the slot with `commit` at notBefore and send
 *    only on 200. 409 `preempted` (a quick reservation took the slot) or
 *    `too_early`, or 404 (expired), → reserve again. A slot granted with
 *    waitMs 0 is already due and can no longer be preempted (preemption
 *    needs notBefore > now), so it is not committed (grace as above).
 *    #766: the DO anchors every later reservation at the claim time and
 *    answers `sendWithinMs` (how long after the claim a send still leaves
 *    the min gap to the next slot), so a committed slot's lateness is
 *    measured from BEFORE THE COMMIT request: (local time since the commit
 *    request started) ≤ sendWithinMs. Past it, the claimed slot is not used
 *    — it stays counted as sent in the DO — and the client reserves again.
 *    An older Pacer without `sendWithinMs`: the grace from before the
 *    reserve.
 *  - grace misses never switch the Pacer off while it answers (#766).
 *    {@link PACER_GRACE_MISS_LIMIT} S2 misses in a row (only a used S2
 *    slot resets the count; 429s and lost claims neither count nor reset
 *    it) ask for wide S2 slots (`span` 2, then 4): such a slot keeps the
 *    next span − 1 slots empty, so this run may be up to (span − 1) ×
 *    interval later and the spacing still holds. #768 review: span and
 *    miss count are PER RESOURCE, and arXiv is never widened (the DO
 *    clamps it to 1 as well): a widened arXiv slot would keep a quick arXiv
 *    wait waiting up to 4 intervals.
 *  - {@link PACER_MAX_ROUNDS_PER_ACQUIRE} unused slots in one acquire
 *    (#766): warn once and re-reserve at most every {@link PACER_THROTTLE_MS},
 *    doubling up to {@link PACER_THROTTLE_MAX_MS} (#768; bounds this run's
 *    Worker requests — the Free plan's 100k/day is shared with /api/themes).
 *  - quick lane: no commit (it is never preempted; saves a DO request).
 *  - 429 with the Pacer's JSON `error` (`queue_full`, `background_busy`,
 *    `background_blocked`, `background_share`, `background_turn`): wait
 *    `retryAfterMs` (or Retry-After) and retry, for as long as it takes —
 *    Pacer pressure never switches the Pacer off. After
 *    {@link PACER_429_FAST_POLLS} 429s in a row the wait is at least
 *    {@link PACER_429_SLOW_POLL_MS} (#768: bounds polling; still within the
 *    DO's waiter slack, so a background run keeps its place in the queue).
 *    A 429 WITHOUT that JSON (e.g. Cloudflare's own rate-limit page, error
 *    1027): wait ≥ {@link PACER_FOREIGN_429_MS}.
 *  - transient errors (unreachable, timeout, 5xx) are retried: up to
 *    {@link PACER_TRANSIENT_ATTEMPTS} attempts per call (1, 2, 4, 8 s
 *    apart), so a short blip does not interrupt the global spacing.
 *  - #768 review (L1): when the Pacer still does not answer properly
 *    (unreachable / 5xx after those retries, an answer that breaks the
 *    protocol; #769: 401/403 end the run instead), the client FAILS CLOSED
 *    for that resource: no
 *    send at all — no own interval can keep this run's sends ≥ the limit
 *    away from runs still on the Pacer — and one reserve every
 *    {@link PACER_CLOSED_REPROBE_MS} (one request, no retries; concurrent
 *    callers share it) until the Pacer answers again, then the slot it
 *    grants is used as usual. A Pacer that never comes back ends the run
 *    after {@link PACER_UNANSWERED_MAX_MS} (#769, exit
 *    {@link EXIT_PACER_FATAL}). Logged when it starts, every
 *    {@link PACER_WAIT_LOG_EVERY_MS}, and when it ends.
 *  - only the kill switch (404 from the route: `PACER_ENABLED` off) falls
 *    back to the run's own pacer (as before stage 1): every run gets the
 *    same 404, so no run is on the global spacing any more. #768 review
 *    (C5): it is not for the rest of the process — one reserve every
 *    {@link PACER_KILL_REPROBE_MS} checks whether the Pacer is back, and
 *    the switches keep this run's own spacing across them:
 *    * own → global: the probe's reserve is sent only once this run's last
 *      own send is ≥ one Pacer interval ago, so the global slot (≥ the
 *      reserve request) is ≥ that interval after it;
 *    * global → own: the first own send waits until this run's last global
 *      send is ≥ one interval ago.
 *    Spacing against OTHER runs across a switch is the re-enable gate's job
 *    (design 56 §4.1: re-enable only with zero in-progress Pacer runs).
 *    #771 (CX2): an own send re-checks the mode after every wait — another
 *    caller's answer may have brought the resource back to the global Pacer
 *    (or closed it) meanwhile; then it goes back to the acquire loop
 *    instead of sending on its own pacer.
 *    #769 (b2): with concurrent callers, global → own also waits for this
 *    run's IN-FLIGHT global acquires: another caller may hold a granted
 *    slot (or have a reserve on the wire) when this one gets the 404, and
 *    send on it later. Each resource counts its in-flight global acquires
 *    and keeps the latest point a granted slot may still be sent at (local
 *    notBefore + the allowance, or the claim + sendWithinMs); the first own
 *    send waits until none is in flight and that point (or the last global
 *    send, whichever is later) is ≥ one interval ago.
 *  - #769: deterministic misconfiguration ends the run early with
 *    {@link EXIT_PACER_FATAL} (through `onFatal`; {@link pacerClientFromEnv}
 *    logs an `::error::` line — never the URL or the token — and exits) so
 *    an on-demand request fails visibly within minutes instead of hanging
 *    until the job timeout. Nothing is sent without the Pacer on that path,
 *    and the step's failure skips every packaging/promote step, so the
 *    published data stays as it is:
 *    * 401 / 403 from the Pacer (token mismatch) — at once; #771: a 401 /
 *      403 whose body is not a JSON object did not come from the Worker
 *      (a WAF / bot rule in front of it) and says so instead;
 *    * 429 `client_outdated` (the Pacer speaks a newer protocol) — at once;
 *    * no proper Pacer answer for {@link PACER_UNANSWERED_MAX_MS} while
 *      failing closed or waiting out foreign 429s (a Pacer that never comes
 *      back) — at the first failed probe after that;
 *    * #771: reserves answered but commits failing (5xx / unreachable after
 *      the retries, or an answer outside the protocol), so the resource
 *      cycles closed → answered → closed and the cap above restarts on
 *      every answered reserve: once ≥ {@link PACER_COMMIT_FAILS_MIN}
 *      commits failed and the first of them is ≥
 *      {@link PACER_UNANSWERED_MAX_MS} ago with no commit answered by the
 *      ledger (200 / 409 / 404 `unknown_or_expired`) and no slot used in
 *      between — at the failed commit that crosses it. Pacer pressure
 *      (429) neither counts nor resets it, and never closes the resource,
 *      so a busy Pacer cannot trip it.
 *  - #769: every call carries the protocol version `v`
 *    ({@link PACER_PROTOCOL_VERSION}); the DO refuses reserves without it,
 *    so re-runs of runs started before this client fail closed.
 *
 * The caller's HTTP timeout starts after {@link PacerGate.acquire}
 * resolves (the wait is never inside a request's timeout).
 *
 * #755 (stage 1 PR3 measurements): with a `trace` sink (set by
 * {@link pacerClientFromEnv}, i.e. only while the Pacer env is set) every
 * granted slot logs one `global pacer send:` line — local wall time, the
 * DO's `notBefore` (DO clock, epoch ms), `waitMs`, the whole acquire's wait,
 * the reserve round trip and the lateness — and the process logs one
 * `global pacer stats:` line when it exits (#768: with each resource's
 * Worker requests and their per-day estimate). Never the URL or the token.
 */

import type { FetchLike } from "../../collect/http/requestWithRetry.js";
import {
  EGRESS_PACER_HEADER_ENV,
  EGRESS_TICKET_MAX_AGE_MS,
  installEgressReservationHeader,
} from "./egressReservation.js";

export type PacerResource = "s2" | "arxiv";
export type PacerLane = "quick" | "background";
/** #768: how a resource is paced right now (see the header). */
export type PacerMode = "global" | "own" | "closed";

const RESOURCES: readonly PacerResource[] = ["s2", "arxiv"];

/** #769: the protocol version sent as `v` on every call (the DO's
 * PACER_PROTOCOL_VERSION, pinned by apps/api/test/lib/pacer.test.ts). */
export const PACER_PROTOCOL_VERSION = 2;
/** #769: exit code of a run ended by a deterministic Pacer misconfiguration
 * (theme CLI codes 2–7 are taken; the loop workflows stop on it). */
export const EXIT_PACER_FATAL = 8;
/** #769: the longest a resource may go without a proper Pacer answer
 * (failing closed, or foreign 429s) before the run ends with
 * {@link EXIT_PACER_FATAL}. */
export const PACER_UNANSWERED_MAX_MS = 10 * 60_000;
/** #771: failed commits in a row (see the header) before the cap above
 * may end the run — two transient outages minutes apart are not a cycle. */
export const PACER_COMMIT_FAILS_MIN = 3;

/** S2 grace (#766): the DO's S2 interval (1600 ms, #768) − 300 ms =
 * 1300 ms ≥ the 1 req/s key limit + 300 ms margin. 300 ms covers the
 * reserve round trip measured from GitHub runners (p50 140 / max 296 ms). */
export const PACER_GRACE_S2_MS = 300;
/** arXiv grace: the DO's arXiv interval (16.5 s) − 1 s ≥ the 15 s
 * Crawl-delay + 500 ms. */
export const PACER_GRACE_ARXIV_MS = 1_000;
/** #766: the gap the Pacer keeps between two sends (copy of the DO's
 * PACER_MIN_GAP_MS, pinned by apps/api/test/lib/pacer.test.ts). The
 * client caps its grace at the granted intervalMs − this. */
export const PACER_MIN_GAP_S2_MS = 1300;
export const PACER_MIN_GAP_ARXIV_MS = 15_500;
export const PACER_MIN_GAP_MS: Readonly<Record<PacerResource, number>> = {
  s2: PACER_MIN_GAP_S2_MS,
  arxiv: PACER_MIN_GAP_ARXIV_MS,
};
/** The DO's intervals (apps/api/src/lib/pacer.ts PACER_INTERVAL_MS, pinned
 * by its test): the spacing across an own ↔ global switch before any slot
 * told this run the interval. */
export const PACER_DEFAULT_INTERVAL_MS: Readonly<Record<PacerResource, number>> = {
  s2: 1600,
  arxiv: 16_500,
};
/** Max lateness (local time since the reserve request started − waitMs)
 * before an uncommitted slot is given up (see the header). */
export const PACER_GRACE_MS: Readonly<Record<PacerResource, number>> = {
  s2: PACER_GRACE_S2_MS,
  arxiv: PACER_GRACE_ARXIV_MS,
};
/** Timeout of one call to the Pacer (reserve / commit / cancel). */
export const PACER_HTTP_TIMEOUT_MS = 5_000;
/** A progress line every this many re-reservations (grace, preempted,
 * too_early) of one acquire. Never a reason to stop using the Pacer. */
export const PACER_ROUNDS_LOG_EVERY = 20;
/** A progress line every this much 429 back-off of one acquire, and every
 * this much fail-closed wait. */
export const PACER_WAIT_LOG_EVERY_MS = 5 * 60_000;
/** PR2c / #766: this many S2 grace misses in a row (only a used S2 slot
 * resets the count) → this runner is too slow for the grace: ask for wide
 * S2 slots (span ×2, up to {@link PACER_MAX_SPAN}) — never leave the Pacer. */
export const PACER_GRACE_MISS_LIMIT = 15;
/** #766: the widest slot this client asks for (the DO's PACER_MAX_SPAN). */
export const PACER_MAX_SPAN = 4;
/** #768 review (L3): per resource; arXiv is never widened (as in the DO). */
export const PACER_MAX_SPAN_BY_RESOURCE: Readonly<Record<PacerResource, number>> = {
  s2: PACER_MAX_SPAN,
  arxiv: 1,
};
/** #766: unused slots (grace misses, lost claims) in one acquire before it
 * re-reserves only every {@link PACER_THROTTLE_MS}, doubling up to
 * {@link PACER_THROTTLE_MAX_MS} (#768). */
export const PACER_MAX_ROUNDS_PER_ACQUIRE = 50;
export const PACER_THROTTLE_MS = 5_000;
export const PACER_THROTTLE_MAX_MS = 30_000;
/** #766: attempts per Pacer call on unreachable / timeout / 5xx. */
export const PACER_TRANSIENT_ATTEMPTS = 5;
/** #768 review (L1): fail closed — one reserve this often until the Pacer
 * answers again (one request, no retries). */
export const PACER_CLOSED_REPROBE_MS = 45_000;
/** #768 review (C5): on the kill switch, one reserve this often to see
 * whether the Pacer is back. */
export const PACER_KILL_REPROBE_MS = 120_000;
/** #768: a 429 without the Pacer's JSON error (not the Pacer's answer —
 * e.g. Cloudflare's rate-limit page): wait at least this long. */
export const PACER_FOREIGN_429_MS = 60_000;
/** #768: after this many Pacer 429s in a row in one acquire, wait at least
 * {@link PACER_429_SLOW_POLL_MS} between reserves (the DO's 200 ms claim
 * poll would otherwise be 5 Worker requests/s; 1 s stays well inside the
 * DO's 2 s waiter slack, so the queue place is kept). */
export const PACER_429_FAST_POLLS = 10;
export const PACER_429_SLOW_POLL_MS = 1_000;
const DEFAULT_RETRY_AFTER_MS = 1_000;
const DAY_MS = 86_400_000;

export interface PacerHttpResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type PacerFetch = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; timeoutMs: number },
) => Promise<PacerHttpResponse>;

export interface PacerClientDeps {
  /** Worker origin, e.g. `https://paperpilot-themes.<sub>.workers.dev`. */
  url: string;
  token: string;
  lane: PacerLane;
  runId: string;
  fetchImpl?: PacerFetch;
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic ms clock (only differences are used). */
  clock?: () => number;
  logger?: { warn: (msg: string) => void };
  graceMs?: Readonly<Record<PacerResource, number>>;
  /** #755: one line per granted slot (see the header); none when unset. */
  trace?: (line: string) => void;
  /** Wall clock (epoch ms) for the trace lines only. */
  wallClock?: () => number;
  /** #769: called once on a deterministic misconfiguration (see the
   * header). {@link pacerClientFromEnv} ends the process with
   * {@link EXIT_PACER_FATAL}; when it returns (tests), `acquire` rejects
   * with {@link PacerFatalError}. */
  onFatal?: (reason: string) => void;
  /** #816 (stage 2 PR4): queue the id of every granted global slot so the
   * Container's fetch wrapper (`egressReservation.ts`) can send it to the
   * outbound intercept. Off by default (GitHub runs). */
  egressTickets?: boolean;
}

export interface PacerClientStats {
  reserves: number;
  commits: number;
  cancels: number;
  /** Re-reservations: overshoot past the grace (incl. after the commit). */
  graceRetries: number;
  /** Of those: the slot was already claimed (commit 200) when the commit
   * reply arrived too late (PR2c); it stays counted as sent. */
  lateClaims: number;
  /** Re-reservations: background claim refused (preempted/too_early/expired). */
  claimRetries: number;
  /** 429 answers waited out. */
  backoffs: number;
  /** #768: of those, 429s without the Pacer's JSON error (≥ 60 s each). */
  foreign429s: number;
  /** Time waiting for a slot (waitMs + 429 back-off), ms. */
  waitMs: number;
  /** #755: slots used (acquire returned with the Pacer in use). */
  sends: number;
  /** #755: reserve round trips (request start → reply), ms. */
  reserveRttMs: number[];
  /** #766: times the client asked for wider slots. */
  widenings: number;
  /** #766: acquires that hit {@link PACER_MAX_ROUNDS_PER_ACQUIRE}. */
  throttledAcquires: number;
  /** #766: Pacer calls retried after unreachable / timeout / 5xx. */
  transientRetries: number;
  /** #768: reserves sent as a probe (fail-closed or kill switch). */
  probes: number;
  /** #768: time spent failed closed (no send), ms. */
  closedWaitMs: number;
  /** #768: sends on the run's own pacer (kill switch). */
  ownSends: number;
  /** #768: waits at an own ↔ global switch, ms. */
  switchWaitMs: number;
  /** #768: Worker requests per resource (reserve + commit + cancel). */
  requests: Record<PacerResource, number>;
  /** #769: own sends that waited for in-flight global acquires. */
  inFlightWaits: number;
}

/** What a pacer (S2 / arXiv) calls before one send. */
export interface PacerGate {
  /** Resolves when one request to `resource` may be sent now. A busy
   * Pacer is waited out, a broken one fails closed until it answers again
   * (at most {@link PACER_UNANSWERED_MAX_MS}), a disabled one (404) hands
   * over to the run's own pacer. #769: rejects only with
   * {@link PacerFatalError}, after `onFatal` (which normally exits). */
  acquire(resource: PacerResource): Promise<void>;
}

/** #766: a call that may succeed when retried (unreachable, 5xx). */
class Transient extends Error {}

/** #769: a deterministic misconfiguration (see the header). */
export class PacerFatalError extends Error {
  override readonly name = "PacerFatalError";
}

class Fallback extends Error {
  /** false only for the kill switch (404 from the route): see the header. */
  readonly conservative: boolean;
  constructor(message: string, conservative = true) {
    super(message);
    this.conservative = conservative;
  }
}

interface Answer {
  status: number;
  body: Record<string, unknown>;
  retryAfterMs: number | null;
  /** #766: local clock when the answered attempt was sent (after any
   * transient retries) — lateness is measured from here. */
  startedAt: number;
}

/** #768: per-resource state (L2: span and miss streak are per resource). */
interface ResourceState {
  mode: PacerMode;
  /** Why the resource is not on the global Pacer (null while it is). */
  reason: string | null;
  /** Local clock of the next probe (own / closed). */
  nextProbeAt: number;
  /** A probe in flight: other callers of this resource wait for it. */
  probe: Promise<void> | null;
  span: number;
  graceMissStreak: number;
  lastGlobalSendAt: number | null;
  lastOwnSendAt: number | null;
  /** The last intervalMs the Pacer granted. */
  intervalMs: number | null;
  /** Fail-closed bookkeeping (progress lines). */
  closedSince: number;
  nextClosedLog: number;
  /** #769: since when no proper Pacer answer came (null = it answers). */
  unansweredSince: number | null;
  /** #769 (b2): global acquires of this resource in flight. */
  inFlight: number;
  /** #769 (b2): callers waiting for `inFlight` to reach 0. */
  drained: Array<() => void>;
  /** #769 (b2): the latest local time a granted global slot may still be
   * sent at (notBefore + allowance, or claim + sendWithinMs). */
  grantedUntil: number | null;
  /** #771: the first failed commit since a commit was last answered by the
   * ledger or a slot was used (null = none). */
  commitFailingSince: number | null;
  /** #771: failed commits since then. */
  commitFails: number;
}

const defaultFetch: PacerFetch = async (url, init) => {
  const resp = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(init.timeoutMs),
    // Never follow a redirect: the token must reach only the configured
    // origin, and a redirect is not a Pacer answer (→ unreachable).
    redirect: "error",
  });
  return resp;
};

function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function resourceOfId(id: unknown): PacerResource {
  return typeof id === "string" && id.startsWith("arxiv_") ? "arxiv" : "s2";
}

export class PacerClient implements PacerGate {
  private readonly deps: PacerClientDeps;
  private readonly fetchImpl: PacerFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly clock: () => number;
  private readonly grace: Readonly<Record<PacerResource, number>>;
  private readonly base: string;
  private readonly startedAt: number;
  private readonly res: Record<PacerResource, ResourceState>;
  /** The last reason any resource left the global Pacer (stats line). */
  private lastReason: string | null = null;
  /** #769: set once a deterministic misconfiguration ended the run. */
  private fatalReason: string | null = null;
  /** #816: granted global slots not yet attached to a request (oldest
   * first; only filled when `deps.egressTickets`). */
  private readonly tickets: Record<PacerResource, Array<{ id: string; at: number }>> = {
    s2: [],
    arxiv: [],
  };
  readonly stats: PacerClientStats = {
    reserves: 0,
    commits: 0,
    cancels: 0,
    graceRetries: 0,
    lateClaims: 0,
    claimRetries: 0,
    backoffs: 0,
    foreign429s: 0,
    waitMs: 0,
    sends: 0,
    reserveRttMs: [],
    widenings: 0,
    throttledAcquires: 0,
    transientRetries: 0,
    probes: 0,
    closedWaitMs: 0,
    ownSends: 0,
    switchWaitMs: 0,
    requests: { s2: 0, arxiv: 0 },
    inFlightWaits: 0,
  };

  constructor(deps: PacerClientDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? defaultFetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.clock = deps.clock ?? Date.now;
    this.grace = deps.graceMs ?? PACER_GRACE_MS;
    this.base = deps.url.replace(/\/+$/, "");
    this.startedAt = this.clock();
    const fresh = (): ResourceState => ({
      mode: "global",
      reason: null,
      nextProbeAt: 0,
      probe: null,
      span: 1,
      graceMissStreak: 0,
      lastGlobalSendAt: null,
      lastOwnSendAt: null,
      intervalMs: null,
      closedSince: 0,
      nextClosedLog: 0,
      unansweredSince: null,
      inFlight: 0,
      drained: [],
      grantedUntil: null,
      commitFailingSince: null,
      commitFails: 0,
    });
    this.res = { s2: fresh(), arxiv: fresh() };
  }

  get lane(): PacerLane {
    return this.deps.lane;
  }

  /** `null` while every resource is on the global Pacer; otherwise why
   * one is not (kill switch or fail-closed). */
  get fallbackReason(): string | null {
    for (const r of RESOURCES) if (this.res[r].mode !== "global") return this.res[r].reason;
    return null;
  }

  /** #768: how `resource` is paced right now. */
  modeOf(resource: PacerResource): PacerMode {
    return this.res[resource].mode;
  }

  /** #766: the S2 slot width this client currently asks for. */
  get slotSpan(): number {
    return this.res.s2.span;
  }

  /** #768 (L2): the slot width per resource (arXiv is always 1). */
  spanOf(resource: PacerResource): number {
    return this.res[resource].span;
  }

  private intervalOf(resource: PacerResource): number {
    return this.res[resource].intervalMs ?? PACER_DEFAULT_INTERVAL_MS[resource];
  }

  async acquire(resource: PacerResource): Promise<void> {
    const st = this.res[resource];
    for (;;) {
      if (this.fatalReason !== null) throw new PacerFatalError(this.fatalReason);
      if (st.mode === "global") {
        try {
          await this.globalAttempt(resource);
          return;
        } catch (exc) {
          if (exc instanceof PacerFatalError) throw exc;
          this.leaveGlobal(resource, exc);
          continue;
        }
      }
      // own (kill switch) or closed (fail-closed): one probe at a time per
      // resource; other callers wait for its outcome.
      if (st.probe !== null) {
        await st.probe;
        continue;
      }
      if (st.mode === "own" && this.clock() < st.nextProbeAt) {
        // #771 (CX2): false = the mode changed while it waited.
        if (await this.ownSend(resource)) return;
        continue;
      }
      let done: () => void = () => {};
      st.probe = new Promise<void>((r) => {
        done = r;
      });
      try {
        if (st.mode === "own") {
          st.nextProbeAt = this.clock() + PACER_KILL_REPROBE_MS;
          // C5: the global slot (≥ this reserve request) must come ≥ one
          // interval after this run's last own send.
          await this.waitSince(resource, st.lastOwnSendAt);
        } else {
          const now = this.clock();
          if (st.nextProbeAt > now) {
            this.stats.closedWaitMs += st.nextProbeAt - now;
            await this.sleep(st.nextProbeAt - now);
          }
          st.nextProbeAt = this.clock() + PACER_CLOSED_REPROBE_MS;
          this.logClosedProgress(resource);
        }
        this.stats.probes += 1;
        const wasOwn = st.mode === "own";
        try {
          await this.globalAttempt(resource);
          return;
        } catch (exc) {
          if (exc instanceof PacerFatalError) throw exc;
          const fb = exc instanceof Fallback ? exc : new Fallback(`error ${String(exc)}`);
          if (!fb.conservative) {
            // Still (or again) the kill switch.
            if (st.mode !== "own") this.setMode(resource, "own", fb.message);
            if (await this.ownSend(resource)) return;
            continue;
          }
          if (wasOwn && st.mode === "own") {
            // A probe during the kill switch that got no Pacer answer: the
            // Pacer was off the last time it answered (every run is then on
            // its own pacer); stay on the own pacer and probe again later.
            if (await this.ownSend(resource)) return;
            continue;
          }
          // The Pacer answered (mode went global) and then broke, or it is
          // still broken: fail closed.
          if (st.mode !== "closed") this.setMode(resource, "closed", fb.message);
          // #769: but not for ever.
          this.checkUnanswered(resource, fb.message);
        }
      } finally {
        st.probe = null;
        done();
      }
    }
  }

  /** #769 (b2): one global acquire, counted as in flight until it ends
   * (its slot used, given up, or the resource left the global Pacer). */
  private async globalAttempt(resource: PacerResource): Promise<void> {
    const st = this.res[resource];
    st.inFlight += 1;
    try {
      await this.acquireOrThrow(resource);
    } finally {
      st.inFlight -= 1;
      if (st.inFlight === 0) {
        const waiting = st.drained;
        st.drained = [];
        for (const wake of waiting) wake();
      }
    }
  }

  /** #769 (b2): a granted global slot may be sent up to `until` (local). */
  private noteGranted(resource: PacerResource, until: number): void {
    const st = this.res[resource];
    st.grantedUntil = st.grantedUntil === null ? until : Math.max(st.grantedUntil, until);
  }

  /** #769: a deterministic misconfiguration — end the run (see the
   * header). Logged once; never the URL or the token. */
  private fatal(reason: string): never {
    if (this.fatalReason === null) {
      this.fatalReason = reason;
      this.lastReason = reason;
      this.deps.logger?.warn(
        `global pacer: ${reason}; ending the run (exit ${EXIT_PACER_FATAL}) — ` +
          "nothing was sent without the Pacer and nothing of this run is published",
      );
      try {
        this.deps.onFatal?.(reason);
      } catch {
        // Whatever onFatal throws, the caller sees the fatal error.
      }
    }
    throw new PacerFatalError(reason);
  }

  /** #769: no proper Pacer answer for {@link PACER_UNANSWERED_MAX_MS}
   * (the clock starts at the first unanswered call) → fatal. */
  private checkUnanswered(resource: PacerResource, why: string): void {
    const st = this.res[resource];
    const now = this.clock();
    if (st.unansweredSince === null) st.unansweredSince = now;
    if (now - st.unansweredSince >= PACER_UNANSWERED_MAX_MS) {
      this.fatal(
        `${resource}: no answer from the Pacer for ${Math.round((now - st.unansweredSince) / 60_000)} min (${why})`,
      );
    }
  }

  /** #771: a commit failed (5xx / unreachable after the retries, or an
   * answer outside the protocol) — see the header. */
  private commitFailed(resource: PacerResource, why: string): void {
    const st = this.res[resource];
    const now = this.clock();
    if (st.commitFailingSince === null) st.commitFailingSince = now;
    st.commitFails += 1;
    const since = now - st.commitFailingSince;
    if (st.commitFails >= PACER_COMMIT_FAILS_MIN && since >= PACER_UNANSWERED_MAX_MS) {
      this.fatal(
        `${resource}: the Pacer answers reserves but no commit succeeded for ${Math.round(since / 60_000)} min ` +
          `(${st.commitFails} failed commits; last: ${why})`,
      );
    }
  }

  /** #771: a commit answered by the ledger, or a slot used: the commit
   * path works. */
  private commitWorks(resource: PacerResource): void {
    const st = this.res[resource];
    st.commitFailingSince = null;
    st.commitFails = 0;
  }

  /** #768: global → own (404) or closed (anything else). */
  private leaveGlobal(resource: PacerResource, exc: unknown): void {
    const fb = exc instanceof Fallback ? exc : new Fallback(`error ${String(exc)}`);
    const st = this.res[resource];
    if (st.mode !== "global") return;
    this.setMode(resource, fb.conservative ? "closed" : "own", fb.message);
  }

  private setMode(resource: PacerResource, mode: PacerMode, reason: string | null): void {
    const st = this.res[resource];
    if (st.mode === mode) return;
    const before = st.mode;
    st.mode = mode;
    st.reason = reason;
    const now = this.clock();
    if (reason !== null) this.lastReason = reason;
    // Never the URL's secret parts or the token.
    if (mode === "own") {
      st.nextProbeAt = now + PACER_KILL_REPROBE_MS;
      // #771: the kill switch ends a commit-failure cycle.
      this.commitWorks(resource);
      this.deps.logger?.warn(
        `global pacer: ${resource}: ${reason}; using this run's own pacer, ` +
          `checking every ${PACER_KILL_REPROBE_MS / 1000} s whether the Pacer is back`,
      );
    } else if (mode === "closed") {
      st.nextProbeAt = now + PACER_CLOSED_REPROBE_MS;
      st.closedSince = now;
      if (st.unansweredSince === null) st.unansweredSince = now;
      st.nextClosedLog = now + PACER_WAIT_LOG_EVERY_MS;
      this.deps.logger?.warn(
        `global pacer: ${resource}: ${reason}; failing closed — no ${resource} request until the Pacer ` +
          `answers again (one reserve every ${PACER_CLOSED_REPROBE_MS / 1000} s; after ` +
          `${PACER_UNANSWERED_MAX_MS / 60_000} min without an answer the run ends with exit ${EXIT_PACER_FATAL})`,
      );
    } else {
      const closedFor =
        before === "closed" ? ` after ${Math.round((now - st.closedSince) / 1000)} s closed` : "";
      this.deps.logger?.warn(
        `global pacer: ${resource}: the Pacer answers again${closedFor}; back on the global Pacer`,
      );
    }
  }

  private logClosedProgress(resource: PacerResource): void {
    const st = this.res[resource];
    const now = this.clock();
    if (now < st.nextClosedLog) return;
    st.nextClosedLog = now + PACER_WAIT_LOG_EVERY_MS;
    this.deps.logger?.warn(
      `global pacer: ${resource}: still failed closed (${Math.round((now - st.closedSince) / 1000)} s, no ${resource} request sent)`,
    );
  }

  /** #768 (C5): wait until `last` (a send on the other side of a switch) is
   * at least one Pacer interval ago. */
  private async waitSince(resource: PacerResource, last: number | null): Promise<void> {
    if (last === null) return;
    const wait = last + this.intervalOf(resource) - this.clock();
    if (wait <= 0) return;
    this.stats.switchWaitMs += wait;
    await this.sleep(wait);
  }

  /** The kill switch: the run's own pacer decides; only the first own send
   * after a global one waits one interval (C5). #769 (b2): it first waits
   * until no global acquire of this run is in flight, and counts from the
   * latest point a granted global slot may be sent at (see the header).
   * #771 (CX2): returns false without sending when, after a wait, the
   * resource is no longer on its own pacer (another caller's answer brought
   * it back to the global Pacer, or closed it): the caller goes back to the
   * acquire loop. Otherwise a stream of global acquires could keep it
   * waiting for ever, and it would then send unspaced while global. */
  private async ownSend(resource: PacerResource): Promise<boolean> {
    const st = this.res[resource];
    let waitedForInFlight = false;
    for (;;) {
      if (st.mode !== "own") return false;
      if (st.inFlight > 0) {
        if (!waitedForInFlight) this.stats.inFlightWaits += 1;
        waitedForInFlight = true;
        const t0 = this.clock();
        await new Promise<void>((wake) => st.drained.push(wake));
        this.stats.switchWaitMs += Math.max(0, this.clock() - t0);
        continue;
      }
      const last =
        st.lastGlobalSendAt === null
          ? st.grantedUntil
          : Math.max(st.lastGlobalSendAt, st.grantedUntil ?? st.lastGlobalSendAt);
      if (last === null) break;
      const wait = last + this.intervalOf(resource) - this.clock();
      if (wait <= 0) break;
      this.stats.switchWaitMs += wait;
      await this.sleep(wait);
      // Re-check: a probe may have sent a global slot meanwhile.
    }
    st.lastOwnSendAt = this.clock();
    this.stats.ownSends += 1;
    return true;
  }

  /** The Pacer answered properly (a probe succeeded). */
  private answered(resource: PacerResource): void {
    this.res[resource].unansweredSince = null;
    if (this.res[resource].mode !== "global") this.setMode(resource, "global", null);
  }

  /** #766: the allowed lateness of an uncommitted slot. */
  private allowance(resource: PacerResource, intervalMs: number | null, span: number): number {
    if (intervalMs === null) return this.grace[resource];
    const grace = Math.max(
      0,
      Math.min(this.grace[resource], intervalMs - PACER_MIN_GAP_MS[resource]),
    );
    return grace + (span - 1) * intervalMs;
  }

  /** 429: how long to wait (see the header). */
  private backoffFor(resource: PacerResource, answer: Answer, inARow: number): number {
    let wait = Math.max(1, answer.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS);
    if (answer.body.error === "client_outdated") {
      // #769: the Pacer speaks a newer protocol than this code.
      this.fatal(
        `${resource}: the Pacer refuses this client as outdated (client_outdated) — ` +
          "this run's code is older than the Pacer; dispatch the workflow again instead of re-running an old run",
      );
    }
    if (typeof answer.body.error !== "string") {
      this.stats.foreign429s += 1;
      wait = Math.max(wait, PACER_FOREIGN_429_MS);
      // #769: not the Pacer's answer — counts towards the unanswered cap.
      this.checkUnanswered(resource, "429 without the Pacer's answer");
    } else if (inARow > PACER_429_FAST_POLLS) {
      wait = Math.max(wait, PACER_429_SLOW_POLL_MS);
    }
    return wait;
  }

  private async acquireOrThrow(resource: PacerResource): Promise<void> {
    const st = this.res[resource];
    const acquireStart = this.clock();
    let backoff = 0;
    let nextBackoffLog = PACER_WAIT_LOG_EVERY_MS;
    let rounds = 0;
    let unused = 0;
    let throttle = PACER_THROTTLE_MS;
    let in429 = 0;
    for (;;) {
      if (unused >= PACER_MAX_ROUNDS_PER_ACQUIRE) {
        // #766: something keeps every slot unusable; keep the Pacer (never
        // leave it while it answers) but bound this run's Worker requests.
        // #768: 5 s, 10 s, 20 s, then every 30 s.
        if (unused === PACER_MAX_ROUNDS_PER_ACQUIRE) {
          this.stats.throttledAcquires += 1;
          this.deps.logger?.warn(
            `global pacer: ${unused} unusable ${resource} slots in one acquire; ` +
              `re-reserving at most every ${PACER_THROTTLE_MS / 1000}–${PACER_THROTTLE_MAX_MS / 1000} s`,
          );
        }
        this.stats.waitMs += throttle;
        await this.sleep(throttle);
        throttle = Math.min(PACER_THROTTLE_MAX_MS, throttle * 2);
      }
      // Lateness of an uncommitted slot is measured from before the
      // reserve request (PR2b).
      const span = st.span;
      const got = await this.call(resource, "reserve", {
        resource,
        lane: this.deps.lane,
        runId: this.deps.runId,
        ...(span > 1 ? { span } : {}),
        v: PACER_PROTOCOL_VERSION,
      });
      this.stats.reserves += 1;
      const requestedAt = got.startedAt;
      const rttMs = this.clock() - requestedAt;
      this.stats.reserveRttMs.push(rttMs);
      if (got.status === 429) {
        // Pacer pressure: wait, however long (never leave the Pacer on it).
        // #766: it neither counts as a grace miss nor resets the count.
        in429 += 1;
        const wait = this.backoffFor(resource, got, in429);
        if (typeof got.body.error === "string") this.answered(resource);
        backoff += wait;
        this.stats.backoffs += 1;
        this.stats.waitMs += wait;
        if (backoff >= nextBackoffLog) {
          nextBackoffLog += PACER_WAIT_LOG_EVERY_MS;
          this.deps.logger?.warn(
            `global pacer: still waiting for a ${resource} slot (${Math.round(backoff / 1000)} s of 429 back-off so far)`,
          );
        }
        await this.sleep(wait);
        continue;
      }
      in429 = 0;
      const id = got.body.reservationId;
      const waitMs = finiteNumber(got.body.waitMs);
      if (got.status !== 200 || typeof id !== "string" || waitMs === null || waitMs < 0) {
        throw new Fallback(`reserve answered ${got.status}`);
      }
      this.answered(resource);
      const intervalMs = finiteNumber(got.body.intervalMs);
      if (intervalMs !== null && intervalMs > 0) st.intervalMs = intervalMs;
      // #766: an older Pacer omits `span` (= 1); never trust more than asked.
      const echoed = finiteNumber(got.body.span);
      const grantedSpan =
        echoed !== null && Number.isInteger(echoed) && echoed >= 1 ? Math.min(echoed, span) : 1;
      const allowance = this.allowance(resource, intervalMs, grantedSpan);
      // #769 (b2): the latest local time this slot may be sent at.
      this.noteGranted(resource, requestedAt + waitMs + allowance);
      rounds += 1;
      if (rounds % PACER_ROUNDS_LOG_EVERY === 0) {
        this.deps.logger?.warn(
          `global pacer: still no ${resource} slot after ${rounds} reservations; waiting on`,
        );
      }
      // The DO's waitMs on the local clock (never the absolute notBefore).
      if (waitMs > 0) await this.sleep(waitMs);
      const elapsed = this.clock() - requestedAt;
      this.stats.waitMs += Math.max(0, elapsed);
      // quick is never preempted; a slot due at once (waitMs 0) cannot be
      // preempted any more either (preemption needs notBefore > now).
      if (this.deps.lane === "quick" || waitMs === 0) {
        if (elapsed - waitMs > allowance) {
          // Sending this late would shrink the gap to the next slot.
          await this.cancelQuietly(resource, id);
          unused += 1;
          this.graceMiss(resource);
          continue;
        }
        this.used(resource, id, got.body.notBefore, waitMs, acquireStart, requestedAt, rttMs, {
          span: grantedSpan,
          allow: allowance,
          claimLate: null,
        });
        return;
      }
      // Background: the slot is ours only if the claim succeeds. #766: no
      // lateness check before the claim — the DO anchors later slots at the
      // claim time and says how long after it this run may still send.
      let claim: Answer;
      try {
        claim = await this.call(resource, "commit", {
          reservationId: id,
          v: PACER_PROTOCOL_VERSION,
        });
      } catch (exc) {
        // #771: a failed commit (not the kill switch's 404).
        if (exc instanceof Fallback && exc.conservative) this.commitFailed(resource, exc.message);
        throw exc;
      }
      this.stats.commits += 1;
      const error = claim.body.error;
      if (
        claim.status === 200 ||
        claim.status === 409 ||
        (claim.status === 404 && error === "unknown_or_expired")
      ) {
        this.commitWorks(resource); // #771: the ledger answered
      }
      if (claim.status === 200) {
        const sendWithin = finiteNumber(claim.body.sendWithinMs);
        if (sendWithin !== null) this.noteGranted(resource, claim.startedAt + sendWithin);
        const now = this.clock();
        const claimLate = now - claim.startedAt;
        const late =
          sendWithin === null
            ? now - requestedAt - waitMs > allowance // an older Pacer (PR2c rule)
            : claimLate > sendWithin;
        if (late) {
          // Claimed, so it stays counted as sent in the DO; not used.
          this.stats.lateClaims += 1;
          unused += 1;
          this.graceMiss(resource);
          continue;
        }
        this.used(resource, id, got.body.notBefore, waitMs, acquireStart, requestedAt, rttMs, {
          span: grantedSpan,
          allow: sendWithin ?? allowance,
          claimLate,
        });
        return;
      }
      if (claim.status === 409 && error === "too_early") {
        this.stats.claimRetries += 1;
        unused += 1;
        await this.cancelQuietly(resource, id);
        continue;
      }
      if (
        (claim.status === 409 && error === "preempted") ||
        (claim.status === 404 && error === "unknown_or_expired")
      ) {
        this.stats.claimRetries += 1;
        unused += 1;
        continue;
      }
      if (claim.status === 429) {
        // #768: the claim was not answered by the ledger (a rate limit in
        // front of it): the slot is not ours; back off and reserve again.
        this.stats.claimRetries += 1;
        unused += 1;
        const wait = this.backoffFor(resource, claim, 1);
        this.stats.backoffs += 1;
        this.stats.waitMs += wait;
        await this.sleep(wait);
        continue;
      }
      this.commitFailed(resource, `commit answered ${claim.status}`);
      throw new Fallback(`commit answered ${claim.status}`);
    }
  }

  /** #755: a granted slot is about to be used — count it and trace it. */
  private used(
    resource: PacerResource,
    id: string,
    notBefore: unknown,
    waitMs: number,
    acquireStart: number,
    requestedAt: number,
    rttMs: number,
    detail: { span: number; allow: number; claimLate: number | null },
  ): void {
    const st = this.res[resource];
    this.stats.sends += 1;
    st.graceMissStreak = 0;
    this.commitWorks(resource); // #771
    const now = this.clock();
    st.lastGlobalSendAt = now;
    if (this.deps.egressTickets === true) this.tickets[resource].push({ id, at: now });
    if (this.deps.trace === undefined) return;
    const committed = detail.claimLate !== null;
    const wall = (this.deps.wallClock ?? Date.now)();
    const nb = finiteNumber(notBefore);
    this.deps.trace(
      `global pacer send: t=${new Date(wall).toISOString()} res=${resource} lane=${this.deps.lane} ` +
        `run=${this.deps.runId} nb=${nb === null ? "-" : Math.round(nb)} wait=${Math.round(waitMs)} ` +
        `acq=${Math.round(now - acquireStart)} rtt=${Math.round(rttMs)} ` +
        `late=${Math.round(now - requestedAt - waitMs)} commit=${committed ? 1 : 0} ` +
        // #766: the allowance used (grace, or the DO's sendWithinMs for a
        // committed slot), the lateness since the commit request, the span.
        `allow=${Math.round(detail.allow)} clate=${detail.claimLate === null ? "-" : Math.round(detail.claimLate)} ` +
        `span=${detail.span}`,
    );
  }

  /** #816: the oldest granted slot id of `resource` not yet attached to a
   * request (ids older than {@link EGRESS_TICKET_MAX_AGE_MS} are dropped:
   * the slot was granted but not sent, and the DO has expired it). Always
   * null unless `deps.egressTickets`. */
  takeEgressTicket(resource: PacerResource): string | null {
    const queue = this.tickets[resource];
    const now = this.clock();
    while (queue.length > 0) {
      const head = queue.shift();
      if (head !== undefined && now - head.at <= EGRESS_TICKET_MAX_AGE_MS) return head.id;
    }
    return null;
  }

  /** #755: one line with the counters (logged when the process exits). */
  summary(): string {
    const s = this.stats;
    const rtt = [...s.reserveRttMs].sort((a, b) => a - b);
    const pct = (q: number): string =>
      rtt.length === 0
        ? "-"
        : String(Math.round(rtt[Math.min(rtt.length - 1, Math.ceil(q * rtt.length) - 1)] ?? 0));
    // #768: Worker requests per resource and the per-day rate they imply
    // (the Free plan's 100k/day is shared with /api/themes).
    const elapsed = Math.max(1_000, this.clock() - this.startedAt);
    const perDay = (n: number): number => Math.round((n * DAY_MS) / elapsed);
    return (
      `global pacer stats: lane=${this.deps.lane} run=${this.deps.runId} sends=${s.sends} ` +
      `reserves=${s.reserves} commits=${s.commits} cancels=${s.cancels} ` +
      `graceRetries=${s.graceRetries} lateClaims=${s.lateClaims} claimRetries=${s.claimRetries} ` +
      `backoffs=${s.backoffs} wait_s=${(s.waitMs / 1000).toFixed(1)} ` +
      `rtt_ms_p50=${pct(0.5)} rtt_ms_p99=${pct(0.99)} rtt_ms_max=${rtt.length === 0 ? "-" : Math.round(rtt[rtt.length - 1] ?? 0)} ` +
      `rtt_over_s2_grace=${rtt.filter((v) => v > this.grace.s2).length} ` +
      `span_s2=${this.res.s2.span} span_arxiv=${this.res.arxiv.span} widenings=${s.widenings} ` +
      `throttled=${s.throttledAcquires} transient_retries=${s.transientRetries} ` +
      `foreign_429=${s.foreign429s} probes=${s.probes} closed_wait_s=${(s.closedWaitMs / 1000).toFixed(1)} ` +
      `own_sends=${s.ownSends} switch_wait_s=${(s.switchWaitMs / 1000).toFixed(1)} ` +
      `mode_s2=${this.res.s2.mode} mode_arxiv=${this.res.arxiv.mode} ` +
      `req_s2=${s.requests.s2} req_arxiv=${s.requests.arxiv} ` +
      `req_per_day_s2=${perDay(s.requests.s2)} req_per_day_arxiv=${perDay(s.requests.arxiv)} ` +
      `in_flight_waits=${s.inFlightWaits} fatal=${this.fatalReason === null ? "no" : "yes"} ` +
      `fallback=${this.lastReason === null ? "none" : JSON.stringify(this.lastReason)}`
    );
  }

  /** One more grace miss; too many in a row → wider S2 slots (#766; never
   * a fallback while the Pacer answers). #768 (L2/L3): per resource, and
   * arXiv is never widened. */
  private graceMiss(resource: PacerResource): void {
    const st = this.res[resource];
    this.stats.graceRetries += 1;
    st.graceMissStreak += 1;
    const max = PACER_MAX_SPAN_BY_RESOURCE[resource];
    if (st.graceMissStreak >= PACER_GRACE_MISS_LIMIT && st.span < max) {
      const before = st.span;
      st.span = Math.min(max, st.span * 2);
      this.stats.widenings += 1;
      st.graceMissStreak = 0;
      this.deps.logger?.warn(
        `global pacer: ${PACER_GRACE_MISS_LIMIT} ${resource} slots in a row were too late to use; ` +
          `asking for wide slots (span ${before} → ${st.span}) for the rest of the run`,
      );
    }
  }

  /** Gives a slot back (after notBefore the DO answers 409 already_started
   * and keeps it counted as sent — either way, no send happens). */
  private async cancelQuietly(resource: PacerResource, id: string): Promise<void> {
    this.stats.cancels += 1;
    try {
      await this.call(resource, "cancel", { reservationId: id, v: PACER_PROTOCOL_VERSION });
    } catch {
      // The slot expires on its own and stays counted as sent.
    }
  }

  /** One Pacer call; #766: unreachable / timeout / 5xx are retried
   * {@link PACER_TRANSIENT_ATTEMPTS} times (1 s, 2 s, 4 s, 8 s apart) —
   * #768: once only while probing (own / closed: one request per probe).
   * A retried reserve may leave an orphan slot (it expires and counts as
   * sent — spacing only widens); commit is idempotent. */
  private async call(
    resource: PacerResource,
    op: "reserve" | "commit" | "cancel",
    body: unknown,
  ): Promise<Answer> {
    const attempts = this.res[resource].mode === "global" ? PACER_TRANSIENT_ATTEMPTS : 1;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.callOnce(resource, op, body);
      } catch (exc) {
        if (!(exc instanceof Transient) || attempt >= attempts) {
          throw exc instanceof Transient ? new Fallback(exc.message) : exc;
        }
        this.stats.transientRetries += 1;
        await this.sleep(1_000 * 2 ** (attempt - 1));
      }
    }
  }

  private async callOnce(
    resource: PacerResource,
    op: "reserve" | "commit" | "cancel",
    body: unknown,
  ): Promise<Answer> {
    let resp: PacerHttpResponse;
    const startedAt = this.clock();
    this.stats.requests[resource] += 1;
    try {
      resp = await this.fetchImpl(`${this.base}/api/pacer/${op}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.deps.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        timeoutMs: PACER_HTTP_TIMEOUT_MS,
      });
    } catch (exc) {
      const name = exc instanceof Error ? exc.name : "error";
      throw new Transient(`${op} unreachable (${name})`);
    }
    if (resp.status >= 500) throw new Transient(`${op} answered ${resp.status}`);
    let parsed: unknown = null;
    try {
      parsed = await resp.json();
    } catch {
      parsed = null;
    }
    const isObject = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
    const record = isObject ? (parsed as Record<string, unknown>) : {};
    if (resp.status === 401 || resp.status === 403) {
      // #769: a deterministic misconfiguration (the token does not match
      // the Worker's PACER_TOKEN, or the route refuses this runner).
      // #771: the Worker always answers JSON; a 401/403 page that is not a
      // JSON object came from in front of it (WAF / bot rule / Access) —
      // say so instead of blaming the token. Fatal either way.
      this.fatal(
        isObject
          ? `${resource}: ${op} answered ${resp.status} — PAPERPILOT_PACER_TOKEN does not match the Worker's PACER_TOKEN`
          : `${resource}: ${op} answered ${resp.status} — blocked in front of the Worker (not a Pacer answer)`,
      );
    }
    // The kill switch: the route answers a plain 404 to every op while
    // PACER_ENABLED is off. reserve never 404s otherwise; a commit's own 404
    // carries the ledger's `unknown_or_expired`.
    if (resp.status === 404 && (op === "reserve" || record.error !== "unknown_or_expired")) {
      throw new Fallback("disabled (404, PACER_ENABLED off)", false);
    }
    let retryAfterMs = finiteNumber(record.retryAfterMs);
    if (retryAfterMs === null) {
      const header = Number(resp.headers.get("retry-after"));
      retryAfterMs = Number.isFinite(header) && header > 0 ? header * 1000 : null;
    }
    return { status: resp.status, body: record, retryAfterMs, startedAt };
  }
}

/** `PAPERPILOT_PACER_LANE`: `quick` (theme-on-demand's first build of a
 * field / a published theme's re-request); anything else = `background`. */
export function pacerLaneFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): PacerLane {
  return env.PAPERPILOT_PACER_LANE?.trim() === "quick" ? "quick" : "background";
}

/** `<GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT>`, or `local-<pid>` off Actions.
 * #816: `PAPERPILOT_PACER_RUN_ID` (set only by the Container's start env,
 * `[A-Za-z0-9_-]{1,64}`) wins — every Container's process may have the same
 * small pid, and the DO tells runs apart by this id. */
export function pacerRunIdFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const explicit = env.PAPERPILOT_PACER_RUN_ID?.trim() ?? "";
  if (/^[A-Za-z0-9_-]{1,64}$/.test(explicit)) return explicit;
  const id = env.GITHUB_RUN_ID?.trim() ?? "";
  if (/^[0-9]{1,20}$/.test(id)) {
    const attempt = env.GITHUB_RUN_ATTEMPT?.trim() ?? "";
    return `${id}-${/^[0-9]{1,6}$/.test(attempt) ? attempt : "1"}`;
  }
  return `local-${process.pid}`;
}

/** The client configured by the environment, or `null` (= off) unless
 * both `PAPERPILOT_PACER_URL` (https) and `PAPERPILOT_PACER_TOKEN` are set. */
export function pacerClientFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  extra: Partial<Omit<PacerClientDeps, "url" | "token" | "lane" | "runId">> = {},
): PacerClient | null {
  const url = env.PAPERPILOT_PACER_URL?.trim() ?? "";
  const token = env.PAPERPILOT_PACER_TOKEN?.trim() ?? "";
  if (url === "" || token === "") return null;
  const logger = extra.logger ?? { warn: (msg: string) => console.warn(msg) };
  if (!/^https:\/\/[^\s/]+/.test(url)) {
    logger.warn("global pacer: PAPERPILOT_PACER_URL is not an https URL; not used");
    return null;
  }
  return new PacerClient({
    // #755: the measurement trace goes to stderr (never stdout, which some
    // CLIs use for results). `extra.trace` overrides it (tests).
    trace: (line: string) => {
      process.stderr.write(`${line}\n`);
    },
    // #769: end the run at once (stderr is synchronous on Linux, so the
    // ::error:: line reaches the Actions log; the "exit" handler of
    // processPacerGate writes the stats line). `extra.onFatal` overrides it.
    onFatal: (reason: string) => {
      process.stderr.write(
        `::error::global pacer: ${reason} (exit ${EXIT_PACER_FATAL}; nothing of this run is published)\n`,
      );
      process.exit(EXIT_PACER_FATAL);
    },
    // #816: only the Container sets PAPERPILOT_EGRESS_PACER_HEADER.
    egressTickets: env[EGRESS_PACER_HEADER_ENV]?.trim() === "1",
    ...extra,
    logger,
    url,
    token,
    lane: pacerLaneFromEnv(env),
    runId: pacerRunIdFromEnv(env),
  });
}

let processGate: PacerClient | null | undefined;

/** The one client every S2 / arXiv pacer of this process shares (so the
 * fallback is per process and logged once). `null` when the env is unset. */
export function processPacerGate(): PacerClient | null {
  if (processGate === undefined) {
    processGate = pacerClientFromEnv();
    const gate = processGate;
    // #816: inside the Container, paced requests carry their reservation id
    // to the outbound intercept (no-op unless PAPERPILOT_EGRESS_PACER_HEADER=1).
    installEgressReservationHeader(gate);
    // #755: the counters once, when the process ends (stderr is synchronous
    // for files and for pipes on Linux, so the line survives the exit).
    if (gate !== null) {
      let written = false;
      const writeSummary = (): void => {
        if (written) return;
        written = true;
        process.stderr.write(`${gate.summary()}\n`);
      };
      process.once("exit", writeSummary);
      // #766: a cancelled / timed-out Actions step gets SIGINT/SIGTERM, which
      // skips "exit" handlers by default — the measurement lost its stats
      // line. Write it, then exit with the usual signal code (the "exit"
      // handlers of other modules still run).
      for (const [signal, code] of [
        ["SIGINT", 130],
        ["SIGTERM", 143],
      ] as const) {
        process.once(signal, () => {
          writeSummary();
          process.exit(code);
        });
      }
    }
  }
  return processGate;
}

/** Tests only. */
export function resetProcessPacerGateForTests(): void {
  processGate = undefined;
}

/**
 * #742 PR2b: HTTP deps (`requestWithRetry`-style: `fetchImpl` + optional
 * monotonic `now`) whose every send — each retry included — first takes a
 * global Pacer slot for `resource`. The send's timeout starts after the wait
 * (it is set inside the real fetch), and the wait is taken off `now`, so it
 * is not charged to a retry deadline either (a rate limiter that reads the
 * same `now` only waits longer). `gate === null` (env unset) returns `deps`
 * itself: not one byte of the request path changes.
 *
 * PR2c: the accounting is per call. Each send adds only its own wait; when
 * one deps object is shared by callers whose waits overlap (the collect
 * runner's S2 source keeps one for the run), the overlap is counted once
 * (the union of the waits), and a wait still in progress is already off
 * `now` — so `now` never runs backwards. {@link pacerGatedMs} reads the
 * total (the seed search logs it when it stretched its budget).
 */
export function withPacerGate<D extends { fetchImpl: FetchLike; now?: () => number }>(
  deps: D,
  gate: PacerGate | null,
  resource: PacerResource,
): D {
  if (gate === null) return deps;
  const baseNow = deps.now ?? (() => performance.now());
  let gatedMs = 0;
  let inFlight = 0;
  let waitStartedAt = 0;
  const pending = (): number => (inFlight > 0 ? Math.max(0, baseNow() - waitStartedAt) : 0);
  const fetchImpl: FetchLike = async (url, init) => {
    if (inFlight === 0) waitStartedAt = baseNow();
    inFlight += 1;
    try {
      await gate.acquire(resource);
    } finally {
      inFlight -= 1;
      if (inFlight === 0) gatedMs += Math.max(0, baseNow() - waitStartedAt);
    }
    return deps.fetchImpl(url, init);
  };
  const gated = { ...deps, fetchImpl, now: () => baseNow() - gatedMs - pending() };
  gatedTotals.set(gated, () => gatedMs + pending());
  return gated;
}

const gatedTotals = new WeakMap<object, () => number>();

/** ms the sends of `withPacerGate(...)`'s deps waited for the Pacer so far
 * (overlaps counted once); 0 for deps that are not gated. */
export function pacerGatedMs(deps: object): number {
  return gatedTotals.get(deps)?.() ?? 0;
}
