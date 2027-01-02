/**
 * #626: read ahead the OpenAlex lists a build phase is about to consume.
 *
 * The cross-node pass (and the topic-gate pool before the BFS) walks a list
 * of nodes that is known before the walk starts and calls `fetchRelated`
 * for each, one at a time: ~150 OpenAlex requests at ~0.35 s each, ~52 s of
 * a warm re-request (design 54 §3.5). This module sends those requests
 * ahead of the walk, a few at a time, and hands each answer to the walk
 * when it asks for it — without changing what the walk sees.
 *
 * Where it sits: BELOW the OpenAlex gate (`openalexGate.ts`):
 *
 *     fetchRelated → requestWithRetry → gate.wrap → prefetcher.fetchImpl → network
 *
 * The walk is unchanged and still issues every request in its own order;
 * the gate (budget breaker, run memo, counters, `X-RateLimit-*` reading)
 * still sees exactly that sequence of requests and answers. Only the last
 * hop changes: when the walk's request URL has a read-ahead answer, that
 * answer is returned instead of opening a new connection. So for the same
 * answer per request, the lineage, the relation caches, the completeness
 * ledger and the gate's counters are the same as without the prefetcher.
 *
 * Rules that keep it so:
 *  - Same URLs: every URL comes from the builders `fetchRelatedViaOpenalex`
 *    itself uses (`relatedFirstGet`, `parseReferencedWorks`,
 *    `worksByIdsGets`, `buildRequestUrl`), with the same headers (the gate's
 *    `authorize`, so the keyed budget pays, as it would).
 *  - One answer, read once: a read-ahead answer is handed out once and
 *    then forgotten, whatever its status (a 5xx or 429 reaches the walk's
 *    retry loop exactly as the first attempt would; the retry goes to the
 *    network). Network errors are handed out as the same rejection.
 *  - Nothing the walk would not ask for: a list is read ahead only if the
 *    relation cache would not answer it, the gate would not answer it from
 *    its memo, the gate's breaker still allows it, and (for a reference
 *    batch) the work body the walk is going to read names exactly those ids.
 *  - Bounded: at most `concurrency` requests in flight, and only for jobs
 *    at most `lookahead` positions ahead of the walk. A request the walk
 *    does not read after all (the breaker opened mid-phase, the walk threw)
 *    is counted as `wasted` in the summary line; at most
 *    `concurrency + lookahead` lists. When the walk reaches a job whose
 *    request has not started yet it simply sends it itself (`preempted`).
 *
 * {@link OpenAlexPrefetcher.startChains} (#1152, the seeds stage) reads
 * ahead differently: one chain per survey, each request sent only after the
 * previous one of its chain answered the way that makes the walk send the
 * next, so no request goes out that the walk would not send.
 *
 * `PAPERPILOT_OPENALEX_PREFETCH=off` turns it off (every request is sent
 * when it is consumed, as before).
 */

import {
  classifyOpenAlexRequest,
  effectiveRemainingCredits,
  isOpenAlexUrl,
  parseOpenAlexBudgetHeaders,
} from "../../collect/http/openalexGate.js";
import {
  buildRequestUrl,
  type FetchInit,
  type FetchLike,
  type HeadersLike,
  type HttpResponseLike,
} from "../../collect/http/requestWithRetry.js";
import { relationCacheHit } from "../shared/fetchRelated.js";
import {
  type OpenAlexGet,
  parseReferencedWorks,
  relatedFirstGet,
  wideReferenceIds,
  worksByIdsGets,
} from "./openalexFetch.js";
import { OPENALEX_PAPER_ID_PREFIX, openalexShortId } from "./openalexWork.js";

/** Requests in flight at once (OpenAlex allows 100/s; ~0.35 s each). */
export const OPENALEX_PREFETCH_CONCURRENCY = 4;
/** How many jobs ahead of the walk may be read. */
export const OPENALEX_PREFETCH_LOOKAHEAD = 8;
/** #1152: chains read ahead only while the daily budget has at least this
 * many credits left: more than twice what the walk can spend on three surveys
 * (each at most 10 mapping pages and a few reference pages, 1 credit each). */
export const CHAIN_MIN_CREDITS = 100;
/** Same per-attempt timeout as `openalexFetch.ts`'s `get`. */
const PREFETCH_TIMEOUT_MS = 20_000;
/** Same `User-Agent` as `openalexFetch.ts`'s `get`. */
const USER_AGENT = "PaperPilot/0.1";

/** One list the walk will ask `fetchRelated` for, in walk order. */
export interface OpenAlexPrefetchJob {
  paperId: string;
  kind: "references" | "citations";
  limit: number;
}

/** The parts of `OpenAlexGate` the prefetcher reads. */
export interface OpenAlexPrefetchGate {
  allows(kind: ReturnType<typeof classifyOpenAlexRequest>): boolean;
  isMemoized(url: string): boolean;
  authorize(base: Record<string, string> | undefined): Record<string, string>;
  /** Credits left by the latest answer the walk read (`null` = unknown). */
  readonly remainingCredits?: number | null;
}

export interface OpenAlexPrefetchStats {
  /** Jobs that needed a request (relation-cache hits excluded). */
  jobs: number;
  /** Read-ahead requests sent. */
  requests: number;
  /** Read-ahead answers the walk read. */
  used: number;
  /** Read-ahead requests the walk never read (speculation lost). */
  wasted: number;
  /** Queued read-aheads the walk reached first and sent itself. */
  preempted: number;
  /** Read-aheads not sent (memo / duplicate / breaker). */
  skipped: number;
}

export interface OpenAlexPrefetchRun {
  /** Stop reading ahead, drop unread answers, log one summary line. */
  close(): OpenAlexPrefetchStats;
}

/** #1152: a run whose requests are planned one chain at a time. */
export interface OpenAlexChainRun extends OpenAlexPrefetchRun {
  /**
   * The requests the walk sends for survey `index`, in its order: `gets`
   * one after the other (each only after the previous answered 200 with a
   * `results` array, as `mapS2PapersToOpenalex` goes on), then the
   * reference list `then` (as `fetchRelated` asks for it). A chain that
   * meets any other answer stops: the walk sends the rest itself.
   */
  chain(index: number, gets: readonly OpenAlexGet[], then: OpenAlexPrefetchJob): void;
}

interface Settled {
  ok: boolean;
  resp?: HttpResponseLike;
  error?: unknown;
  /** The body as read (for planning the reference batches). */
  body?: unknown;
  bodyOk?: boolean;
}

interface Entry {
  url: string;
  job: number;
  seq: number;
  state: "queued" | "inflight" | "done";
  settled: Promise<Settled>;
  resolve: (s: Settled) => void;
  /** Runs before the walk can see the answer (registers follow-ups). */
  onSettled?: (s: Settled) => void;
}

function isGet(init: FetchInit): boolean {
  return (init.method ?? "GET").toUpperCase() === "GET";
}

/** `mapS2PapersToOpenalex` reads this page and goes on to the next one. */
function resultsPage(s: Settled): boolean {
  if (!s.ok || s.resp?.status !== 200 || !s.bodyOk) return false;
  const b = s.body;
  return (
    b !== null &&
    typeof b === "object" &&
    !Array.isArray(b) &&
    Array.isArray((b as Record<string, unknown>).results)
  );
}

class Run implements OpenAlexChainRun {
  readonly stats: OpenAlexPrefetchStats = {
    jobs: 0,
    requests: 0,
    used: 0,
    wasted: 0,
    preempted: 0,
    skipped: 0,
  };
  closed = false;
  private readonly entries = new Map<string, Entry>();
  private queue: Entry[] = [];
  private inflight = 0;
  private reached = -1;
  private seq = 0;
  /** URLs answered 200 in this phase (the gate memoises them). */
  private readonly served200 = new Set<string>();
  /** URLs whose answer the walk is waiting for right now (its own request, or
   * a read-ahead it has taken): a chain does not send them again (#1162). */
  private readonly live = new Map<string, number>();
  /** #1152 (chains only): a 429 was answered; the walk must judge it first. */
  private refused = false;
  /** #1152 (chains only): least credits any answer of this run reported. */
  private leastCredits = Number.POSITIVE_INFINITY;

  constructor(
    private readonly owner: OpenAlexPrefetcher,
    readonly phase: string,
    private readonly gate: OpenAlexPrefetchGate,
    private readonly raw: FetchLike,
    private readonly log: (msg: string) => void,
    private readonly cacheDir: string,
    /** #1152: send only what the walk is sure to send ({@link chain}). */
    private readonly strict = false,
  ) {}

  plan(jobs: readonly OpenAlexPrefetchJob[]): void {
    jobs.forEach((job, index) => {
      this.planList(job, index);
    });
    this.pump();
  }

  private planList(job: OpenAlexPrefetchJob, index: number): void {
    if (!job.paperId.startsWith(OPENALEX_PAPER_ID_PREFIX)) return;
    if (relationCacheHit(this.cacheDir, job.paperId, job.kind)) return;
    const normalized = openalexShortId(job.paperId.slice(OPENALEX_PAPER_ID_PREFIX.length));
    if (normalized === null) return;
    const first = relatedFirstGet(normalized, job.kind, job.limit);
    if (first === null) return;
    this.stats.jobs += 1;
    const onSettled =
      job.kind === "references"
        ? (s: Settled) => this.planReferenceBatches(index, normalized, s)
        : undefined;
    this.register(buildRequestUrl(first.url, first.params), index, onSettled);
  }

  chain(index: number, gets: readonly OpenAlexGet[], then: OpenAlexPrefetchJob): void {
    const step = (i: number): void => {
      const get = gets[i];
      if (get === undefined) {
        this.planList(then, index);
        return;
      }
      this.register(buildRequestUrl(get.url, get.params), index, (s) => {
        if (resultsPage(s)) step(i + 1);
      });
    };
    step(0);
    this.pump();
  }

  /** The batch requests `fetchRelatedViaOpenalex` sends after this work
   * body — only when it gets that far (200, readable, valid). */
  private planReferenceBatches(job: number, normalized: string, s: Settled): void {
    if (!s.ok || s.resp?.status !== 200 || !s.bodyOk) return;
    let refIds: string[];
    try {
      ({ refIds } = parseReferencedWorks(s.body, normalized));
    } catch {
      return; // the walk throws before any batch request
    }
    for (const g of worksByIdsGets(wideReferenceIds(refIds))) {
      this.register(buildRequestUrl(g.url, g.params), job);
    }
  }

  private wouldBeAnsweredElsewhere(url: string): boolean {
    return this.served200.has(url) || this.live.has(url) || this.gate.isMemoized(url);
  }

  private register(url: string, job: number, onSettled?: (s: Settled) => void): void {
    if (this.closed) return;
    if (this.entries.has(url) || this.wouldBeAnsweredElsewhere(url)) {
      this.stats.skipped += 1;
      return;
    }
    let resolve!: (s: Settled) => void;
    const settled = new Promise<Settled>((r) => {
      resolve = r;
    });
    const entry: Entry = {
      url,
      job,
      seq: this.seq++,
      state: "queued",
      settled,
      resolve,
      onSettled,
    };
    this.entries.set(url, entry);
    this.queue.push(entry);
  }

  /**
   * #1152: may a chain send `url` now? Not after a 429 (the gate may close on
   * it: the walk judges it first), and not with so little budget left that
   * the order of the requests could decide which ones it still pays for.
   */
  private sureToBeSent(url: string): boolean {
    if (this.refused) return false;
    if (classifyOpenAlexRequest(url) !== "list") return true;
    return (
      Math.min(this.leastCredits, this.gate.remainingCredits ?? Number.POSITIVE_INFINITY) >=
      CHAIN_MIN_CREDITS
    );
  }

  private noteAnswer(s: Settled): void {
    if (s.resp?.status === 429) this.refused = true;
    const left = effectiveRemainingCredits(parseOpenAlexBudgetHeaders(s.resp?.headers));
    if (left !== null && left < this.leastCredits) this.leastCredits = left;
  }

  private nextEligible(): Entry | null {
    let best: Entry | null = null;
    for (const e of this.queue) {
      if (e.job > this.reached + this.owner.lookahead) continue;
      if (best === null || e.job < best.job || (e.job === best.job && e.seq < best.seq)) best = e;
    }
    return best;
  }

  pump(): void {
    while (!this.closed && this.inflight < this.owner.concurrency) {
      const e = this.nextEligible();
      if (e === null) return;
      if (this.strict && !this.sureToBeSent(e.url)) return;
      this.queue = this.queue.filter((q) => q !== e);
      // Re-check at send time: the walk may have filled the memo, or the
      // breaker may have opened, since the entry was queued.
      if (
        !this.gate.allows(classifyOpenAlexRequest(e.url)) ||
        this.wouldBeAnsweredElsewhere(e.url)
      ) {
        this.entries.delete(e.url);
        this.stats.skipped += 1;
        continue;
      }
      e.state = "inflight";
      this.inflight += 1;
      this.stats.requests += 1;
      void this.send(e);
    }
  }

  private async send(e: Entry): Promise<void> {
    let s: Settled;
    try {
      const resp = await this.raw(e.url, {
        method: "GET",
        headers: this.gate.authorize({ "User-Agent": USER_AGENT }),
        timeoutMs: PREFETCH_TIMEOUT_MS,
      });
      let body: unknown;
      let bodyError: unknown;
      let bodyOk = true;
      try {
        body = await resp.json();
      } catch (err) {
        bodyOk = false;
        bodyError = err;
      }
      const headers: HeadersLike | undefined = resp.headers;
      s = {
        ok: true,
        body,
        bodyOk,
        resp: {
          status: resp.status,
          headers,
          json: async () => {
            if (!bodyOk) throw bodyError;
            return body;
          },
        },
      };
    } catch (error) {
      s = { ok: false, error };
    }
    this.inflight -= 1;
    if (this.strict) this.noteAnswer(s);
    e.state = "done";
    try {
      e.onSettled?.(s);
    } catch {
      // Planning is best effort: the walk sends what was not read ahead.
    }
    e.resolve(s);
    this.pump();
  }

  /** The walk's request for `url` (below the gate). */
  async consume(url: string, init: FetchInit): Promise<HttpResponseLike> {
    const e = this.entries.get(url);
    if (e === undefined) return this.sendLive(url, init);
    this.entries.delete(url);
    if (e.job > this.reached) this.reached = e.job;
    if (e.state === "queued") {
      this.queue = this.queue.filter((q) => q !== e);
      this.stats.preempted += 1;
      this.pump();
      return this.sendLive(url, init);
    }
    this.stats.used += 1;
    return this.whileLive(url, async () => {
      this.pump();
      const s = await e.settled;
      if (!s.ok) throw s.error;
      const resp = s.resp as HttpResponseLike;
      if (resp.status === 200) this.served200.add(url);
      return resp;
    });
  }

  private sendLive(url: string, init: FetchInit): Promise<HttpResponseLike> {
    return this.whileLive(url, async () => {
      const resp = await this.raw(url, init);
      if (resp.status === 200) this.served200.add(url);
      // Every host's requests pass here; S2's 429s say nothing about OpenAlex.
      if (this.strict && isOpenAlexUrl(url)) this.noteAnswer({ ok: true, resp });
      return resp;
    });
  }

  private async whileLive<T>(url: string, read: () => Promise<T>): Promise<T> {
    this.live.set(url, (this.live.get(url) ?? 0) + 1);
    try {
      return await read();
    } finally {
      const n = (this.live.get(url) ?? 1) - 1;
      if (n <= 0) this.live.delete(url);
      else this.live.set(url, n);
    }
  }

  close(): OpenAlexPrefetchStats {
    if (this.closed) return this.stats;
    this.closed = true;
    for (const e of this.entries.values()) if (e.state !== "queued") this.stats.wasted += 1;
    this.entries.clear();
    this.queue = [];
    this.owner.finished(this);
    const s = this.stats;
    this.log(
      `openalex prefetch [${this.phase}]: jobs=${s.jobs} requests=${s.requests} used=${s.used} ` +
        `wasted=${s.wasted} preempted=${s.preempted} skipped=${s.skipped} ` +
        `concurrency=${this.owner.concurrency} lookahead=${this.owner.lookahead}`,
    );
    return s;
  }
}

const CLOSED_RUN: OpenAlexPrefetchRun = {
  close: () => ({ jobs: 0, requests: 0, used: 0, wasted: 0, preempted: 0, skipped: 0 }),
};

export class OpenAlexPrefetcher {
  readonly concurrency: number;
  readonly lookahead: number;
  /** Put this UNDER the gate: `gate.wrap(prefetcher.fetchImpl)`. */
  readonly fetchImpl: FetchLike;
  private gate: OpenAlexPrefetchGate | null = null;
  private run: Run | null = null;

  constructor(
    private readonly raw: FetchLike,
    options: { concurrency?: number; lookahead?: number } = {},
  ) {
    this.concurrency = Math.max(
      1,
      Math.floor(options.concurrency ?? OPENALEX_PREFETCH_CONCURRENCY),
    );
    this.lookahead = Math.max(1, Math.floor(options.lookahead ?? OPENALEX_PREFETCH_LOOKAHEAD));
    this.fetchImpl = (url, init) => {
      const run = this.run;
      if (run === null || run.closed || !isGet(init)) return this.raw(url, init);
      return run.consume(url, init);
    };
  }

  /** The gate that wraps {@link fetchImpl} (headers, breaker, memo). */
  attachGate(gate: OpenAlexPrefetchGate): void {
    this.gate = gate;
  }

  /** Start reading ahead `jobs` (in the order the walk consumes them).
   * Close the returned run when the walk ends (also on a throw). */
  start(
    phase: string,
    jobs: readonly OpenAlexPrefetchJob[],
    deps: { cacheDir: string; logger?: { info?: (msg: string) => void } },
  ): OpenAlexPrefetchRun {
    if (this.gate === null) return CLOSED_RUN;
    this.run?.close();
    const log = (msg: string) => deps.logger?.info?.(msg);
    const run = new Run(this, phase, this.gate, this.raw, log, deps.cacheDir);
    this.run = run;
    run.plan(jobs);
    return run;
  }

  /** #1152: like {@link start}, planned chain by chain as the walk's input
   * becomes known ({@link OpenAlexChainRun.chain}); `null` without a gate. */
  startChains(
    phase: string,
    deps: { cacheDir: string; logger?: { info?: (msg: string) => void } },
  ): OpenAlexChainRun | null {
    if (this.gate === null) return null;
    this.run?.close();
    const log = (msg: string) => deps.logger?.info?.(msg);
    const run = new Run(this, phase, this.gate, this.raw, log, deps.cacheDir, true);
    this.run = run;
    return run;
  }

  /** @internal called by a run on close. */
  finished(run: Run): void {
    if (this.run === run) this.run = null;
  }
}

/** `null` when `PAPERPILOT_OPENALEX_PREFETCH` is `off`/`0`/`false`/`no`. */
export function openalexPrefetchFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  raw: FetchLike,
): OpenAlexPrefetcher | null {
  const v = (env.PAPERPILOT_OPENALEX_PREFETCH ?? "").trim().toLowerCase();
  if (["off", "0", "false", "no"].includes(v)) return null;
  return new OpenAlexPrefetcher(raw);
}
