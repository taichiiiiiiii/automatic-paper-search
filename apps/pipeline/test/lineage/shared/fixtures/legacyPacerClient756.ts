// FROZEN COPY (#769 test fixture, never edited): apps/pipeline/src/lineage/shared/pacerClient.ts
// at commit fa57f6b3 (#756) — the client of every workflow run started from develop
// 917c8bac … f56bd85f (the pacer-measure runs of 2026-12-19 included).
// A re-run of such a run checks out this code; pacerGuards769.test.ts proves
// it fails closed against the #769 Pacer (429 client_outdated). Only the
// import path below was changed.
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
 * Protocol (the review on #742 is binding):
 *  - reserve `{resource, lane, runId}`; wait `waitMs` — measured by the
 *    DO's clock — on the local clock. Never wait until the absolute
 *    `notBefore` (the two clocks differ).
 *  - grace (PR2b, #742 review): lateness is measured from BEFORE the
 *    reserve request — (local time since the reserve request started) −
 *    waitMs — so the reply's travel time counts as lateness too (the DO
 *    computed waitMs somewhere inside that request). Past
 *    `graceMs[resource]` sending now would shrink the real gap to the next
 *    slot below the limit; cancel (best effort) and reserve again. The DO's
 *    interval minus the grace stays above the limit: arXiv 16.5 s − 1 s ≥
 *    15 s Crawl-delay, S2 1250 ms − 150 ms ≥ 1 s + 100 ms margin (pinned by
 *    apps/api/test/lib/pacer.test.ts).
 *  - background lane: claim the slot with `commit` at notBefore and send
 *    only on 200. 409 `preempted` (a quick reservation took the slot) or
 *    `too_early`, or 404 (expired), → reserve again. Committing also moves
 *    the DO's anchor to the claim time, which only widens spacing. A slot
 *    granted with waitMs 0 is already due and can no longer be preempted
 *    (preemption needs notBefore > now), so it is not committed.
 *    PR2c: the commit reply travels too, so lateness is checked again after
 *    it (local time since the reserve request started − waitMs ≤ grace).
 *    Past it, the claimed slot is not used — it stays counted as sent in
 *    the DO (no cancel: a committed slot cannot be given back) — and the
 *    client reserves again.
 *  - grace misses are bounded (PR2c): {@link PACER_GRACE_MISS_LIMIT}
 *    grace misses in a row, with no 429 and no preemption in between, mean
 *    this runner cannot keep the Pacer's timing (slow round trips, a
 *    starved event loop). That is treated like an unreachable Pacer: the
 *    run's own pacer for the rest of the process, logged once. A 429 or a
 *    lost claim resets the count (those are Pacer pressure, which never
 *    switches the Pacer off), and so does a slot that was used.
 *  - quick lane: no commit (it is never preempted; saves a DO request —
 *    the Free plan's 100k requests/day is shared with /api/themes).
 *  - 429 (`queue_full`, `background_busy`, `background_blocked`,
 *    `background_share`): wait `retryAfterMs` (or Retry-After) and retry,
 *    for as long as it takes — Pacer pressure never switches the Pacer
 *    off (that would let this run send next to the others). The wait is
 *    bounded by the workflow step's `timeout-minutes`; a progress line is
 *    logged every {@link PACER_WAIT_LOG_EVERY_MS} of back-off and every
 *    {@link PACER_ROUNDS_LOG_EVERY} re-reservations. To stop a stuck
 *    Pacer, turn `PACER_ENABLED` off (the 404 below).
 *  - only a Pacer that is not there falls back to the run's own pacer for
 *    the rest of the process (logged once): unreachable, timeout, 5xx,
 *    404 on reserve (PACER_ENABLED off), 401/403 (token), an answer that
 *    breaks the protocol (other 4xx, malformed body), or a runner too slow
 *    for the grace (above).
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

import type { FetchLike } from "../../../../src/collect/http/requestWithRetry.js";

export type PacerResource = "s2" | "arxiv";
export type PacerLane = "quick" | "background";

/** S2 grace: the DO's S2 interval (1250 ms) − 150 ms = 1100 ms ≥ the
 * 1 req/s key limit + 100 ms margin (S2 throughput unchanged). */
export const PACER_GRACE_S2_MS = 150;
/** arXiv grace: the DO's arXiv interval (16.5 s) − 1 s ≥ the 15 s
 * Crawl-delay. */
export const PACER_GRACE_ARXIV_MS = 1_000;
/** Max lateness (local time since the reserve request started − waitMs)
 * before the slot is given up (see the header). */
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
/** PR2c: this many grace misses in a row (no 429 / preemption between
 * them, no slot used) → "pacer too slow": the run's own pacer for the rest
 * of the process, like an unreachable Pacer. The review on #742 asked for
 * 10–20; 15 at the S2 interval is ~19 s of slots lost before giving up. */
export const PACER_GRACE_MISS_LIMIT = 15;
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
}

/** What a pacer (S2 / arXiv) calls before one send. */
export interface PacerGate {
  /** Resolves when one request to `resource` may be sent now. Never
   * rejects: a Pacer that is not there switches to the run's own pacer;
   * a busy one is waited out. */
  acquire(resource: PacerResource): Promise<void>;
}

class Fallback extends Error {}

interface Answer {
  status: number;
  body: Record<string, unknown>;
  retryAfterMs: number | null;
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
  /** PR2c: grace misses since the last 429 / preemption / used slot. */
  private graceMissStreak = 0;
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

  async acquire(resource: PacerResource): Promise<void> {
    if (this.disabledReason !== null) return;
    try {
      await this.acquireOrThrow(resource);
    } catch (exc) {
      this.fallBack(exc instanceof Fallback ? exc.message : `error ${String(exc)}`);
    }
  }

  private fallBack(reason: string): void {
    if (this.disabledReason !== null) return;
    this.disabledReason = reason;
    // Once per process; never the URL's secret parts or the token.
    this.deps.logger?.warn(
      `global pacer: ${reason}; using this run's own pacer for the rest of the run`,
    );
  }

  private async acquireOrThrow(resource: PacerResource): Promise<void> {
    const acquireStart = this.clock();
    let backoff = 0;
    let nextBackoffLog = PACER_WAIT_LOG_EVERY_MS;
    let rounds = 0;
    for (;;) {
      // Lateness is measured from before the reserve request (PR2b).
      const requestedAt = this.clock();
      const got = await this.call("reserve", {
        resource,
        lane: this.deps.lane,
        runId: this.deps.runId,
      });
      this.stats.reserves += 1;
      const rttMs = this.clock() - requestedAt;
      this.stats.reserveRttMs.push(rttMs);
      if (got.status === 429) {
        // Pacer pressure: wait, however long (never fall back on it).
        this.graceMissStreak = 0;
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
      if (elapsed - waitMs > this.grace[resource]) {
        // Sending this late would shrink the gap to the next slot.
        await this.cancelQuietly(id);
        this.graceMiss(resource);
        continue;
      }
      // quick is never preempted; a slot due at once (waitMs 0) cannot be
      // preempted any more either (preemption needs notBefore > now).
      if (this.deps.lane === "quick" || waitMs === 0) {
        this.graceMissStreak = 0;
        this.used(resource, got.body.notBefore, waitMs, acquireStart, requestedAt, rttMs, false);
        return;
      }
      // Background: the slot is ours only if the claim succeeds.
      const claim = await this.call("commit", { reservationId: id });
      this.stats.commits += 1;
      if (claim.status === 200) {
        // PR2c: the commit reply's travel time is lateness too.
        if (this.clock() - requestedAt - waitMs > this.grace[resource]) {
          // Claimed, so it stays counted as sent in the DO; not used.
          this.stats.lateClaims += 1;
          this.graceMiss(resource);
          continue;
        }
        this.graceMissStreak = 0;
        this.used(resource, got.body.notBefore, waitMs, acquireStart, requestedAt, rttMs, true);
        return;
      }
      const error = claim.body.error;
      if (claim.status === 409 && error === "too_early") {
        this.stats.claimRetries += 1;
        this.graceMissStreak = 0;
        await this.cancelQuietly(id);
        continue;
      }
      if (
        (claim.status === 409 && error === "preempted") ||
        (claim.status === 404 && error === "unknown_or_expired")
      ) {
        this.stats.claimRetries += 1;
        this.graceMissStreak = 0;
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
    committed: boolean,
  ): void {
    this.stats.sends += 1;
    if (this.deps.trace === undefined) return;
    const now = this.clock();
    const wall = (this.deps.wallClock ?? Date.now)();
    const nb = finiteNumber(notBefore);
    this.deps.trace(
      `global pacer send: t=${new Date(wall).toISOString()} res=${resource} lane=${this.deps.lane} ` +
        `run=${this.deps.runId} nb=${nb === null ? "-" : Math.round(nb)} wait=${Math.round(waitMs)} ` +
        `acq=${Math.round(now - acquireStart)} rtt=${Math.round(rttMs)} ` +
        `late=${Math.round(now - requestedAt - waitMs)} commit=${committed ? 1 : 0}`,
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
      `fallback=${this.disabledReason === null ? "none" : JSON.stringify(this.disabledReason)}`
    );
  }

  /** One more grace miss; too many in a row → "pacer too slow" (PR2c). */
  private graceMiss(resource: PacerResource): void {
    this.stats.graceRetries += 1;
    this.graceMissStreak += 1;
    if (this.graceMissStreak >= PACER_GRACE_MISS_LIMIT) {
      throw new Fallback(
        `too slow (${this.graceMissStreak} ${resource} slots in a row missed the ${this.grace[resource]} ms grace)`,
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

  private async call(op: "reserve" | "commit" | "cancel", body: unknown): Promise<Answer> {
    let resp: PacerHttpResponse;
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
      throw new Fallback(`${op} unreachable (${name})`);
    }
    if (resp.status === 404 && op === "reserve") {
      throw new Fallback("disabled (404, PACER_ENABLED off)");
    }
    if (resp.status >= 500) throw new Fallback(`${op} answered ${resp.status}`);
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
    return { status: resp.status, body: record, retryAfterMs };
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
      process.once("exit", () => {
        process.stderr.write(`${gate.summary()}\n`);
      });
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
