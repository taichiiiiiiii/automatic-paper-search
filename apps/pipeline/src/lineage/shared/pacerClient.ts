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
 * Protocol (the review on #742 is binding; #766 fixed the livelock the
 * first measurement found):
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
 *    wide slot), so interval − allowance ≥ the min gap (S2 1100 ms = 1 req/s
 *    + 100 ms, arXiv 15.5 s = Crawl-delay + 500 ms) even against a Pacer
 *    with other intervals (pinned by apps/api/test/lib/pacer.test.ts).
 *    #766: S2 grace 300 ms (the reserve round trip from GitHub runners is
 *    p50 140 / max 296 ms), DO S2 interval 1400 ms.
 *  - background lane: claim the slot with `commit` at notBefore and send
 *    only on 200. 409 `preempted` (a quick reservation took the slot) or
 *    `too_early`, or 404 (expired), → reserve again. A slot granted with
 *    waitMs 0 is already due and can no longer be preempted (preemption
 *    needs notBefore > now), so it is not committed (grace as above).
 *    #766: the DO anchors every later reservation at the claim time and
 *    answers `sendWithinMs` (how long after the claim a send still leaves
 *    the min gap to the next slot), so a committed slot's lateness is
 *    measured from BEFORE THE COMMIT request: (local time since the commit
 *    request started) ≤ sendWithinMs. The reserve round trip no longer
 *    counts twice (it made every background S2 slot ~280 ms late against a
 *    150 ms grace). Past it, the claimed slot is not used — it stays
 *    counted as sent in the DO — and the client reserves again. An older
 *    Pacer without `sendWithinMs`: the grace from before the reserve.
 *  - grace misses never switch the Pacer off while it answers (#766): that
 *    is exactly when other runs are using it, and no own interval keeps
 *    this run's sends ≥ the limit away from theirs. Instead,
 *    {@link PACER_GRACE_MISS_LIMIT} misses in a row (only a used slot
 *    resets the count; 429s and lost claims neither count nor reset it —
 *    #766: another run's `background_busy` reset it and two background
 *    runs livelocked) ask for wide slots (`span` 2, then 4): such a slot
 *    keeps the next span − 1 slots empty, so this run may be up to
 *    (span − 1) × interval later and the spacing still holds.
 *  - {@link PACER_MAX_ROUNDS_PER_ACQUIRE} unused slots in one acquire
 *    (#766): warn once and re-reserve at most every
 *    {@link PACER_THROTTLE_MS} (bounds this run's Worker requests; the
 *    Free plan's 100k/day is shared with /api/themes).
 *  - quick lane: no commit (it is never preempted; saves a DO request).
 *  - 429 (`queue_full`, `background_busy`, `background_blocked`,
 *    `background_share`): wait `retryAfterMs` (or Retry-After) and retry,
 *    for as long as it takes — Pacer pressure never switches the Pacer
 *    off (that would let this run send next to the others). The wait is
 *    bounded by the workflow step's `timeout-minutes`; a progress line is
 *    logged every {@link PACER_WAIT_LOG_EVERY_MS} of back-off and every
 *    {@link PACER_ROUNDS_LOG_EVERY} re-reservations. To stop a stuck
 *    Pacer, turn `PACER_ENABLED` off (the 404 below).
 *  - transient errors (unreachable, timeout, 5xx) are retried: up to
 *    {@link PACER_TRANSIENT_ATTEMPTS} attempts per call (1, 2, 4, 8 s
 *    apart), so a short blip does not end the global spacing.
 *  - only a Pacer that is not there falls back to the run's own pacer for
 *    the rest of the process (logged once):
 *    * 404 on reserve (`PACER_ENABLED` off, the kill switch): the run's own
 *      pacer as before stage 1. Every run gets the same 404, so no other
 *      run is on the global spacing any more (at most the one slot granted
 *      before the switch).
 *    * anything else (unreachable / 5xx after the retries, 401/403, an
 *      answer that breaks the protocol): other runs may still be on the
 *      Pacer, so this run also spaces its own sends of that resource ≥
 *      {@link PACER_FALLBACK_INTERVAL_FACTOR} × the Pacer's interval
 *      (S2 3 × 1.4 s = 4.2 s, arXiv 10 × 16.5 s = 165 s), counted from its
 *      last send (no burst at the switch). Nothing local can guarantee the
 *      per-pair gap to runs still on the Pacer; the factors keep the
 *      combined average rate within the limit even when the Pacer's own
 *      stream is fully busy (S2 1/1.4 + 1/4.2 = 0.95 req/s ≤ 1; arXiv
 *      1/16.5 + 1/165 = 1/15 s), and the fallback is logged once and
 *      counted in the stats line (design 56 §4.1).
 *
 * The caller's HTTP timeout starts after {@link PacerGate.acquire}
 * resolves (the wait is never inside a request's timeout).
 *
 * #755 (stage 1 PR3 measurements): with a `trace` sink (set by
 * {@link pacerClientFromEnv}, i.e. only while the Pacer env is set) every
 * granted slot logs one `global pacer send:` line — local wall time, the
 * DO's `notBefore` (DO clock, epoch ms), `waitMs`, the whole acquire's wait,
 * the reserve round trip and the lateness — and the process logs one
 * `global pacer stats:` line when it exits. Never the URL or the token.
 */

import type { FetchLike } from "../../collect/http/requestWithRetry.js";

export type PacerResource = "s2" | "arxiv";
export type PacerLane = "quick" | "background";

/** S2 grace (#766): the DO's S2 interval (1400 ms) − 300 ms = 1100 ms ≥
 * the 1 req/s key limit + 100 ms margin. 300 ms covers the reserve round
 * trip measured from GitHub runners (p50 140 / max 296 ms). */
export const PACER_GRACE_S2_MS = 300;
/** arXiv grace: the DO's arXiv interval (16.5 s) − 1 s ≥ the 15 s
 * Crawl-delay + 500 ms. */
export const PACER_GRACE_ARXIV_MS = 1_000;
/** #766: the gap the Pacer keeps between two sends (copy of the DO's
 * PACER_MIN_GAP_MS, pinned by apps/api/test/lib/pacer.test.ts). The
 * client caps its grace at the granted intervalMs − this. */
export const PACER_MIN_GAP_S2_MS = 1100;
export const PACER_MIN_GAP_ARXIV_MS = 15_500;
export const PACER_MIN_GAP_MS: Readonly<Record<PacerResource, number>> = {
  s2: PACER_MIN_GAP_S2_MS,
  arxiv: PACER_MIN_GAP_ARXIV_MS,
};
/** The DO's intervals (apps/api/src/lib/pacer.ts PACER_INTERVAL_MS) as a
 * default for the conservative fallback before any slot was granted. */
const DEFAULT_INTERVAL_MS: Readonly<Record<PacerResource, number>> = {
  s2: 1400,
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
/** A progress line every this much 429 back-off of one acquire. Never a
 * reason to stop using the Pacer (the step timeout bounds the wait). */
export const PACER_WAIT_LOG_EVERY_MS = 5 * 60_000;
/** PR2c / #766: this many grace misses in a row (only a used slot resets
 * the count) → this runner is too slow for the grace: ask for wide slots
 * (span ×2, up to {@link PACER_MAX_SPAN}) — never leave the Pacer. */
export const PACER_GRACE_MISS_LIMIT = 15;
/** #766: the widest slot this client asks for (the DO's PACER_MAX_SPAN). */
export const PACER_MAX_SPAN = 4;
/** #766: unused slots (grace misses, lost claims) in one acquire before it
 * re-reserves only every {@link PACER_THROTTLE_MS} (Worker requests/day). */
export const PACER_MAX_ROUNDS_PER_ACQUIRE = 50;
export const PACER_THROTTLE_MS = 5_000;
/** #766: attempts per Pacer call on unreachable / timeout / 5xx. */
export const PACER_TRANSIENT_ATTEMPTS = 5;
/** #766: after a fallback other than the kill switch, this run spaces its
 * own sends ≥ this × the Pacer's interval (see the header): the smallest
 * integer with 1/interval + 1/(factor × interval) ≤ the provider's rate
 * (S2 1 req/s at 1.4 s → 3; arXiv 1/15 s at 16.5 s → 10). */
export const PACER_FALLBACK_INTERVAL_FACTOR: Readonly<Record<PacerResource, number>> = {
  s2: 3,
  arxiv: 10,
};
const DEFAULT_RETRY_AFTER_MS = 1_000;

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
  /** #766: sends spaced by the conservative fallback, and their wait (ms). */
  fallbackSends: number;
  fallbackWaitMs: number;
}

/** What a pacer (S2 / arXiv) calls before one send. */
export interface PacerGate {
  /** Resolves when one request to `resource` may be sent now. Never
   * rejects: a Pacer that is not there switches to the run's own pacer;
   * a busy one is waited out. */
  acquire(resource: PacerResource): Promise<void>;
}

/** #766: a call that may succeed when retried (unreachable, 5xx). */
class Transient extends Error {}

class Fallback extends Error {
  /** false only for the kill switch (404 on reserve): see the header. */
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

export class PacerClient implements PacerGate {
  private readonly deps: PacerClientDeps;
  private readonly fetchImpl: PacerFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly clock: () => number;
  private readonly grace: Readonly<Record<PacerResource, number>>;
  private readonly base: string;
  private disabledReason: string | null = null;
  /** #766: after a fallback, space own sends ≥ factor × interval. */
  private conservativeFallback = false;
  /** #766: grace misses since the last used slot. */
  private graceMissStreak = 0;
  /** #766: the slot width this client asks for (1 = normal). */
  private span = 1;
  /** #766: local clock of the last send per resource (global or fallback). */
  private readonly lastSendAt: Partial<Record<PacerResource, number>> = {};
  /** #766: the last intervalMs the Pacer granted per resource. */
  private readonly intervalSeen: Partial<Record<PacerResource, number>> = {};
  readonly stats: PacerClientStats = {
    reserves: 0,
    commits: 0,
    cancels: 0,
    graceRetries: 0,
    lateClaims: 0,
    claimRetries: 0,
    backoffs: 0,
    waitMs: 0,
    sends: 0,
    reserveRttMs: [],
    widenings: 0,
    throttledAcquires: 0,
    transientRetries: 0,
    fallbackSends: 0,
    fallbackWaitMs: 0,
  };

  constructor(deps: PacerClientDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? defaultFetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.clock = deps.clock ?? Date.now;
    this.grace = deps.graceMs ?? PACER_GRACE_MS;
    this.base = deps.url.replace(/\/+$/, "");
  }

  get lane(): PacerLane {
    return this.deps.lane;
  }

  /** `null` while the Pacer is in use; otherwise why the run fell back. */
  get fallbackReason(): string | null {
    return this.disabledReason;
  }

  /** #766: the slot width this client currently asks for. */
  get slotSpan(): number {
    return this.span;
  }

  async acquire(resource: PacerResource): Promise<void> {
    if (this.disabledReason === null) {
      try {
        await this.acquireOrThrow(resource);
        return;
      } catch (exc) {
        if (exc instanceof Fallback) this.fallBack(exc.message, exc.conservative);
        else this.fallBack(`error ${String(exc)}`, true);
      }
    }
    await this.fallbackSpacing(resource);
  }

  private fallBack(reason: string, conservative: boolean): void {
    if (this.disabledReason !== null) return;
    this.disabledReason = reason;
    this.conservativeFallback = conservative;
    // Once per process; never the URL's secret parts or the token.
    this.deps.logger?.warn(
      conservative
        ? `global pacer: ${reason}; using this run's own pacer for the rest of the run, ` +
            `spaced ≥ ${PACER_FALLBACK_INTERVAL_FACTOR.s2} × (S2) / ${PACER_FALLBACK_INTERVAL_FACTOR.arxiv} × (arXiv) the Pacer's interval`
        : `global pacer: ${reason}; using this run's own pacer for the rest of the run`,
    );
  }

  /** #766: after a conservative fallback, one send of `resource` at most
   * every factor × interval, counted from this run's last send (global or
   * not), so the switch never makes a burst. Concurrent callers queue: the
   * next time is booked before the wait. */
  private async fallbackSpacing(resource: PacerResource): Promise<void> {
    if (!this.conservativeFallback) return;
    const spacing =
      PACER_FALLBACK_INTERVAL_FACTOR[resource] *
      (this.intervalSeen[resource] ?? DEFAULT_INTERVAL_MS[resource]);
    const now = this.clock();
    const last = this.lastSendAt[resource];
    const at = last === undefined ? now : Math.max(now, last + spacing);
    this.lastSendAt[resource] = at;
    this.stats.fallbackSends += 1;
    if (at > now) {
      this.stats.fallbackWaitMs += at - now;
      await this.sleep(at - now);
    }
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

  private async acquireOrThrow(resource: PacerResource): Promise<void> {
    const acquireStart = this.clock();
    let backoff = 0;
    let nextBackoffLog = PACER_WAIT_LOG_EVERY_MS;
    let rounds = 0;
    let unused = 0;
    for (;;) {
      if (unused >= PACER_MAX_ROUNDS_PER_ACQUIRE) {
        // #766: something keeps every slot unusable; keep the Pacer (never
        // leave it while it answers) but bound this run's Worker requests.
        if (unused === PACER_MAX_ROUNDS_PER_ACQUIRE) {
          this.stats.throttledAcquires += 1;
          this.deps.logger?.warn(
            `global pacer: ${unused} unusable ${resource} slots in one acquire; ` +
              `re-reserving at most every ${PACER_THROTTLE_MS / 1000} s`,
          );
        }
        this.stats.waitMs += PACER_THROTTLE_MS;
        await this.sleep(PACER_THROTTLE_MS);
      }
      // Lateness of an uncommitted slot is measured from before the
      // reserve request (PR2b).
      const span = this.span;
      const got = await this.call("reserve", {
        resource,
        lane: this.deps.lane,
        runId: this.deps.runId,
        ...(span > 1 ? { span } : {}),
      });
      this.stats.reserves += 1;
      const requestedAt = got.startedAt;
      const rttMs = this.clock() - requestedAt;
      this.stats.reserveRttMs.push(rttMs);
      if (got.status === 429) {
        // Pacer pressure: wait, however long (never fall back on it). #766:
        // it neither counts as a grace miss nor resets the count.
        const wait = Math.max(1, got.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS);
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
      const id = got.body.reservationId;
      const waitMs = finiteNumber(got.body.waitMs);
      if (got.status !== 200 || typeof id !== "string" || waitMs === null || waitMs < 0) {
        throw new Fallback(`reserve answered ${got.status}`);
      }
      const intervalMs = finiteNumber(got.body.intervalMs);
      if (intervalMs !== null && intervalMs > 0) this.intervalSeen[resource] = intervalMs;
      // #766: an older Pacer omits `span` (= 1); never trust more than asked.
      const echoed = finiteNumber(got.body.span);
      const grantedSpan =
        echoed !== null && Number.isInteger(echoed) && echoed >= 1 ? Math.min(echoed, span) : 1;
      const allowance = this.allowance(resource, intervalMs, grantedSpan);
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
          await this.cancelQuietly(id);
          unused += 1;
          this.graceMiss(resource);
          continue;
        }
        this.used(resource, got.body.notBefore, waitMs, acquireStart, requestedAt, rttMs, {
          span: grantedSpan,
          allow: allowance,
          claimLate: null,
        });
        return;
      }
      // Background: the slot is ours only if the claim succeeds. #766: no
      // lateness check before the claim — the DO anchors later slots at the
      // claim time and says how long after it this run may still send.
      const claim = await this.call("commit", { reservationId: id });
      this.stats.commits += 1;
      if (claim.status === 200) {
        const sendWithin = finiteNumber(claim.body.sendWithinMs);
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
        this.used(resource, got.body.notBefore, waitMs, acquireStart, requestedAt, rttMs, {
          span: grantedSpan,
          allow: sendWithin ?? allowance,
          claimLate,
        });
        return;
      }
      const error = claim.body.error;
      if (claim.status === 409 && error === "too_early") {
        this.stats.claimRetries += 1;
        unused += 1;
        await this.cancelQuietly(id);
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
      throw new Fallback(`commit answered ${claim.status}`);
    }
  }

  /** #755: a granted slot is about to be used — count it and trace it. */
  private used(
    resource: PacerResource,
    notBefore: unknown,
    waitMs: number,
    acquireStart: number,
    requestedAt: number,
    rttMs: number,
    detail: { span: number; allow: number; claimLate: number | null },
  ): void {
    this.stats.sends += 1;
    this.graceMissStreak = 0;
    const now = this.clock();
    this.lastSendAt[resource] = now;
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

  /** #755: one line with the counters (logged when the process exits). */
  summary(): string {
    const s = this.stats;
    const rtt = [...s.reserveRttMs].sort((a, b) => a - b);
    const pct = (q: number): string =>
      rtt.length === 0
        ? "-"
        : String(Math.round(rtt[Math.min(rtt.length - 1, Math.ceil(q * rtt.length) - 1)] ?? 0));
    return (
      `global pacer stats: lane=${this.deps.lane} run=${this.deps.runId} sends=${s.sends} ` +
      `reserves=${s.reserves} commits=${s.commits} cancels=${s.cancels} ` +
      `graceRetries=${s.graceRetries} lateClaims=${s.lateClaims} claimRetries=${s.claimRetries} ` +
      `backoffs=${s.backoffs} wait_s=${(s.waitMs / 1000).toFixed(1)} ` +
      `rtt_ms_p50=${pct(0.5)} rtt_ms_p99=${pct(0.99)} rtt_ms_max=${rtt.length === 0 ? "-" : Math.round(rtt[rtt.length - 1] ?? 0)} ` +
      `rtt_over_s2_grace=${rtt.filter((v) => v > this.grace.s2).length} ` +
      `span=${this.span} widenings=${s.widenings} throttled=${s.throttledAcquires} ` +
      `transient_retries=${s.transientRetries} fallback_sends=${s.fallbackSends} ` +
      `fallback_wait_s=${(s.fallbackWaitMs / 1000).toFixed(1)} ` +
      `fallback=${this.disabledReason === null ? "none" : JSON.stringify(this.disabledReason)}`
    );
  }

  /** One more grace miss; too many in a row → wider slots (#766; never a
   * fallback while the Pacer answers, see the header). */
  private graceMiss(resource: PacerResource): void {
    this.stats.graceRetries += 1;
    this.graceMissStreak += 1;
    if (this.graceMissStreak >= PACER_GRACE_MISS_LIMIT && this.span < PACER_MAX_SPAN) {
      const before = this.span;
      this.span = Math.min(PACER_MAX_SPAN, this.span * 2);
      this.stats.widenings += 1;
      this.graceMissStreak = 0;
      this.deps.logger?.warn(
        `global pacer: ${PACER_GRACE_MISS_LIMIT} ${resource} slots in a row were too late to use; ` +
          `asking for wide slots (span ${before} → ${this.span}) for the rest of the run`,
      );
    }
  }

  /** Gives a slot back (after notBefore the DO answers 409 already_started
   * and keeps it counted as sent — either way, no send happens). */
  private async cancelQuietly(id: string): Promise<void> {
    this.stats.cancels += 1;
    try {
      await this.call("cancel", { reservationId: id });
    } catch {
      // The slot expires on its own and stays counted as sent.
    }
  }

  /** One Pacer call; #766: unreachable / timeout / 5xx are retried
   * {@link PACER_TRANSIENT_ATTEMPTS} times (1 s, 2 s apart) before the
   * fallback. A retried reserve may leave an orphan slot (it expires and
   * counts as sent — spacing only widens); commit is idempotent. */
  private async call(op: "reserve" | "commit" | "cancel", body: unknown): Promise<Answer> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.callOnce(op, body);
      } catch (exc) {
        if (!(exc instanceof Transient) || attempt >= PACER_TRANSIENT_ATTEMPTS) {
          throw exc instanceof Transient ? new Fallback(exc.message) : exc;
        }
        this.stats.transientRetries += 1;
        await this.sleep(1_000 * 2 ** (attempt - 1));
      }
    }
  }

  private async callOnce(op: "reserve" | "commit" | "cancel", body: unknown): Promise<Answer> {
    let resp: PacerHttpResponse;
    const startedAt = this.clock();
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
    if (resp.status === 404 && op === "reserve") {
      throw new Fallback("disabled (404, PACER_ENABLED off)", false);
    }
    if (resp.status >= 500) throw new Transient(`${op} answered ${resp.status}`);
    let parsed: unknown = null;
    try {
      parsed = await resp.json();
    } catch {
      parsed = null;
    }
    const record =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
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

/** `<GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT>`, or `local-<pid>` off Actions. */
export function pacerRunIdFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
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
