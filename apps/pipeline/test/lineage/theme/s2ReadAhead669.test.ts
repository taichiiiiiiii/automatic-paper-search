/**
 * #669: the S2 reference-list read-ahead.
 *
 *  1. Politeness: with the read-ahead running beside the walk, two S2
 *     sends of the citation source are never closer than the pacer's
 *     interval and never in flight together.
 *  2. Same output: for the same answer per (URL, attempt), the walk's
 *     lookups, the `s2_references.json` bytes, every counter, the 429
 *     records, the breaker and the warnings are identical with and without
 *     the read-ahead — under success, 404 fall-through, title match, not
 *     found, 429 streaks, a 12-attempt give-up, 5xx, 403, a malformed body,
 *     two pages, three give-ups that open the breaker, papers queued but
 *     never looked up, a record whose ids differ at lookup time, and a
 *     small buffer. The only extra network requests are the counted
 *     `wasted_requests`.
 *  3. The build: `buildThemeLineage` writes a byte-identical lineage,
 *     caches and warnings and finishes earlier on a fake clock.
 *  Also (PR #676 review): requests / 429s of unused read-ahead answers are
 *  counted (`wasted_requests`, `read_ahead_429`) even when a job stops
 *  mid-retry, close ends a read-ahead backoff sleep (unref'd timer), the
 *  two start guards hold, and `onDemandWait` skips a started prefetch.
 *
 * No network: every fetch is injected; time is vitest's fake clock.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import { ArxivHtmlContextSource } from "../../../src/lineage/theme/arxivHtmlSource.js";
import { ArxivPacer } from "../../../src/lineage/theme/arxivPacer.js";
import { type BuildThemeLineageDeps, buildThemeLineage } from "../../../src/lineage/theme/build.js";
import {
  type PairLookup,
  S2_KEYED_INTERVAL_MS,
  S2_READ_AHEAD_PRIORITY_EARLY,
  S2CitationSource,
  s2ReadAheadEnabled,
} from "../../../src/lineage/theme/s2Citations.js";
import { LANE_READ_AHEAD, LANE_WALK, S2Lane } from "../../../src/lineage/theme/s2Lane.js";

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  vi.useRealTimers();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function onFakeClock<T>(work: () => Promise<T>): Promise<{ value: T; elapsedMs: number }> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
  const t0 = Date.now();
  let settled = false;
  const p = work().finally(() => {
    settled = true;
  });
  p.catch(() => {});
  for (let i = 0; !settled && i < 200_000; i++) await vi.advanceTimersToNextTimerAsync();
  const value = await p;
  const elapsedMs = Date.now() - t0;
  vi.useRealTimers();
  return { value, elapsedMs };
}

const fakeSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function lcg(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

/** FNV-1a, for latencies that depend on the request, not the call order. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function jsonResp(
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): HttpResponseLike {
  return {
    status,
    headers: new Headers(headers ?? {}),
    json: async () => {
      if (body instanceof Error) throw body;
      return body;
    },
  } as HttpResponseLike;
}

/** Records S2 sends: spacing and one-at-a-time. */
function sendLog() {
  const starts: number[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    starts,
    begin() {
      starts.push(Date.now());
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
    },
    end() {
      inFlight -= 1;
    },
    assertPolite() {
      for (let i = 1; i < starts.length; i++) {
        expect((starts[i] as number) - (starts[i - 1] as number)).toBeGreaterThanOrEqual(
          S2_KEYED_INTERVAL_MS,
        );
      }
      expect(maxInFlight).toBeLessThanOrEqual(1);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. the lane
// ---------------------------------------------------------------------------

describe("S2Lane (#669)", () => {
  it("serves one holder at a time, a waiting walk request before a waiting read-ahead", async () => {
    const lane = new S2Lane();
    const order: string[] = [];
    const first = await lane.acquire(LANE_READ_AHEAD);
    const ra = lane.acquire(LANE_READ_AHEAD).then((rel) => {
      order.push("ra");
      rel();
    });
    const walk = lane.acquire(LANE_WALK).then((rel) => {
      order.push("walk");
      rel();
    });
    first();
    await Promise.all([ra, walk]);
    expect(order).toEqual(["walk", "ra"]);
  });
});

describe("S2CitationSource read-ahead timing (#669)", () => {
  /** A source whose every request takes `latency(url)` ms. */
  function slowSource(
    latency: (url: string) => number,
    log: ReturnType<typeof sendLog>,
    sent: string[],
  ) {
    const t0 = Date.now();
    return new S2CitationSource(null, {
      fetchImpl: async (url) => {
        sent.push(`${Date.now() - t0} ${/ARXIV:(\d+\.\d+)/.exec(url)?.[1]}`);
        log.begin();
        await fakeSleep(latency(url));
        log.end();
        return jsonResp(200, { data: [] });
      },
      sleep: fakeSleep,
      monotonicNow: () => Date.now(),
      apiKey: "k",
    });
  }

  it("sends only inside an idle window the walk announced", async () => {
    const log = sendLog();
    const sent: string[] = [];
    await onFakeClock(async () => {
      const src = slowSource(() => 500, log, sent);
      src.startReadAhead();
      src.readAhead([citing(1, { arxiv_id: "2101.00001" }), citing(2, { arxiv_id: "2101.00002" })]);
      await fakeSleep(30_000); // the walk is busy with something it did not announce
      expect(sent).toEqual([]);
      src.noteWalkIdle(10_000);
      await fakeSleep(10_000);
      // Both fit the window: the first at once, the second a pacer gap later.
      expect(sent).toEqual(["30000 2101.00001", "31250 2101.00002"]);
      src.closeReadAhead();
    });
    log.assertPolite();
  });

  it("a walk request waits for a read-ahead request still in flight (one at a time)", async () => {
    const log = sendLog();
    const sent: string[] = [];
    await onFakeClock(async () => {
      // The read-ahead's request takes 10 s, longer than any margin.
      const src = slowSource((url) => (url.includes("2101.00001") ? 10_000 : 300), log, sent);
      src.startReadAhead();
      src.readAhead([citing(1, { arxiv_id: "2101.00001" })]);
      src.noteWalkIdle(60_000);
      await fakeSleep(1_000);
      // The walk needs another paper now.
      await src.lookup(citing(2, { arxiv_id: "2101.00002" }), X1);
      src.closeReadAhead();
    });
    expect(sent).toEqual(["0 2101.00001", "10000 2101.00002"]);
    log.assertPolite();
  });
});

// ---------------------------------------------------------------------------
// 2. the source: same walk, same cache, same counters
// ---------------------------------------------------------------------------

const X1 = { paperId: "openalex:WX1", title: "Gate Networks Revisited", doi: "10.1/x1" };
const X2 = {
  paperId: "openalex:WX2",
  title: "A Benchmark for Gate Learning",
  arxiv_id: "1801.00002",
};
const ref = (p: typeof X1 | typeof X2, contexts: string[]) => ({
  contexts,
  intents: contexts.length ? ["methodology"] : [],
  isInfluential: contexts.length > 1,
  citedPaper: {
    paperId: `s2-${p.paperId}`,
    title: p.title,
    externalIds: "doi" in p ? { DOI: p.doi } : { ArXiv: (p as typeof X2).arxiv_id },
  },
});

type Behaviour =
  | "ok"
  | "429x2"
  | "429x3"
  | "doi404"
  | "titleMatch"
  | "notFound"
  | "503"
  | "pages"
  | "giveUp"
  | "malformed"
  | "403";

interface Citing {
  [k: string]: unknown;
  paperId: string;
  title: string;
  arxiv_id?: string;
  doi?: string;
}
const citing = (n: number, extra: Partial<Citing> = {}): Citing => ({
  paperId: `openalex:WC${n}`,
  title: `Citing Paper Number ${n} on Gates`,
  ...extra,
});

/** The world: citing papers in walk order with their S2 behaviour. */
function world(variant: Variant): Array<{ c: Citing; b: Behaviour }> {
  if (variant === "breaker-early") {
    // Three give-ups right after the first paper: the breaker opens while
    // later papers' answers are already buffered.
    const w = world("base");
    w[1] = { c: citing(2, { arxiv_id: "2101.00002" }), b: "giveUp" };
    w[2] = { c: citing(3, { doi: "10.9/c3", arxiv_id: "2101.00003" }), b: "giveUp" };
    w[3] = { c: citing(4, { arxiv_id: "2101.00004" }), b: "giveUp" };
    return w;
  }
  const b8: Behaviour = "giveUp";
  const rest: Behaviour[] = variant === "breaker" ? ["giveUp", "giveUp"] : ["ok", "malformed"];
  return [
    { c: citing(1, { arxiv_id: "2101.00001" }), b: "ok" },
    { c: citing(2, { arxiv_id: "2101.00002" }), b: "429x2" },
    { c: citing(3, { doi: "10.9/c3", arxiv_id: "2101.00003" }), b: "doi404" },
    { c: citing(4), b: "titleMatch" },
    { c: citing(5, { doi: "10.9/c5" }), b: "notFound" },
    { c: citing(6, { arxiv_id: "2101.00006" }), b: "503" },
    { c: citing(7, { arxiv_id: "2101.00007" }), b: "pages" },
    { c: citing(8, { arxiv_id: "2101.00008" }), b: b8 },
    { c: citing(9, { arxiv_id: "2101.00009" }), b: rest[0] as Behaviour },
    { c: citing(10, { arxiv_id: "2101.00010" }), b: rest[1] as Behaviour },
    { c: citing(11, { arxiv_id: "2101.00011" }), b: "403" },
    { c: citing(12, { arxiv_id: "2101.00012" }), b: "429x3" },
    { c: citing(13, { arxiv_id: "2101.00013" }), b: "ok" },
  ];
}

/** Deterministic S2: the answer depends only on (URL, attempt number). */
function fakeS2(w: Array<{ c: Citing; b: Behaviour }>) {
  const attempts = new Map<string, number>();
  const byArxiv = new Map(w.filter((x) => x.c.arxiv_id).map((x) => [`ARXIV:${x.c.arxiv_id}`, x]));
  const byDoi = new Map(w.filter((x) => x.c.doi).map((x) => [`DOI:${x.c.doi}`, x]));
  const refsBody = (n: number, offset: number) =>
    offset === 0
      ? {
          data: [ref(X1, [`We build on gate networks [${n}].`]), ref(X2, [])],
          ...(w[n - 1]?.b === "pages" ? { next: 1000 } : {}),
        }
      : { data: [ref(X2, ["Our benchmark follows [2]."])] };
  return (url: string): HttpResponseLike => {
    const k = (attempts.get(url) ?? 0) + 1;
    attempts.set(url, k);
    const match = /\/paper\/search\/match\?query=([^&]+)/.exec(url);
    if (match) {
      const title = decodeURIComponent(match[1] as string);
      const hit = w.find((x) => x.c.title === title && x.b === "titleMatch");
      return hit
        ? jsonResp(200, { data: [{ paperId: "c4s2sha", title }] })
        : jsonResp(200, { data: [{ paperId: "other", title: "Something Else" }] });
    }
    if (url.includes("?fields=externalIds")) {
      return jsonResp(200, { externalIds: { ArXiv: "2101.00004" } });
    }
    const m = /\/paper\/([^/]+)\/references\?.*offset=(\d+)/.exec(url);
    if (!m) return jsonResp(404, {});
    const id = decodeURI(m[1] as string);
    const offset = Number(m[2]);
    if (id === "c4s2sha") return jsonResp(200, refsBody(4, offset));
    const hit = byArxiv.get(id) ?? byDoi.get(id);
    if (!hit) return jsonResp(404, {});
    const n = w.indexOf(hit) + 1;
    switch (hit.b) {
      case "ok":
      case "pages":
        return jsonResp(200, refsBody(n, offset));
      case "429x2":
        return k <= 2 ? jsonResp(429, {}) : jsonResp(200, refsBody(n, offset));
      case "429x3":
        return k <= 3
          ? jsonResp(429, {}, k === 2 ? { "retry-after": "3" } : undefined)
          : jsonResp(200, refsBody(n, offset));
      case "doi404":
        return id.startsWith("DOI:") ? jsonResp(404, {}) : jsonResp(200, refsBody(n, offset));
      case "notFound":
        return jsonResp(404, {});
      case "503":
        return k === 1 ? jsonResp(503, {}) : jsonResp(200, refsBody(n, offset));
      case "giveUp":
        return jsonResp(429, {});
      case "malformed":
        return k === 1 ? jsonResp(200, new Error("bad json")) : jsonResp(200, refsBody(n, offset));
      case "403":
        return jsonResp(403, {});
      default:
        return jsonResp(404, {});
    }
  };
}

interface SourceRun {
  results: Array<PairLookup | string | null>;
  cache: string;
  stats: Record<string, unknown>;
  warns: string[];
  urls: string[];
  readAhead: string | null;
  wastedRequests: number;
  /** 429 answers to read-ahead requests never used (`read_ahead_429`). */
  wasted429: number;
  /** 429 answers the fake S2 sent in all. */
  sent429: number;
  t429Line: string;
  elapsedMs: number;
}

type ReadAheadPlan =
  | "none"
  | "all"
  | "later-then-now"
  | "extra-and-mismatch"
  | "tail-first"
  // #1037: everything handed over early (priority 2) before the walk, the
  // walk raising papers to priority 0 as it reaches them ("early"), plus a
  // record with other ids and papers never looked up ("early-extra").
  | "early"
  | "early-extra";
type Variant = "base" | "breaker" | "breaker-early";

async function runSource(opts: {
  variant: Variant;
  plan: ReadAheadPlan;
  seed: number;
  maxBuffered?: number;
  /** Responses up to ~5 s: longer than the read-ahead's margin, so the
   * walk's next request meets a read-ahead request still in flight. */
  slow?: boolean;
}): Promise<SourceRun> {
  const w = world(opts.variant);
  const answer = fakeS2(w);
  // The walk's own waits come from this stream; S2 latencies depend on
  // (URL, attempt) only, so extra read-ahead requests shift neither.
  const rnd = lcg(opts.seed);
  const tries = new Map<string, number>();
  const log = sendLog();
  const urls: string[] = [];
  const warns: string[] = [];
  let sent429 = 0;
  const cachePath = join(tmp("s2ra-"), "s2_references.json");
  const { value, elapsedMs } = await onFakeClock(async () => {
    const src = new S2CitationSource(cachePath, {
      fetchImpl: async (url) => {
        urls.push(url);
        const k = (tries.get(url) ?? 0) + 1;
        tries.set(url, k);
        log.begin();
        await fakeSleep(200 + (hash(`${opts.seed}|${url}|${k}`) % (opts.slow ? 4_800 : 1_800)));
        log.end();
        const resp = answer(url);
        if (resp.status === 429) sent429 += 1;
        return resp;
      },
      sleep: fakeSleep,
      now: () => new Date("2026-12-01T00:00:00Z"),
      monotonicNow: () => Date.now(),
      apiKey: "k",
      logger: { warn: (m) => warns.push(m) },
    });
    const walkOrder = w.map((x) => x.c);
    if (opts.plan !== "none") src.startReadAhead({ maxBuffered: opts.maxBuffered });
    if (opts.plan === "all") src.readAhead(walkOrder, 0);
    if (opts.plan === "later-then-now") src.readAhead(walkOrder.slice(6), 1);
    if (opts.plan === "extra-and-mismatch") {
      // c13 first, queued with an arXiv id the walk's record no longer has
      // (another paper's list): must not be used. Then the walk order and
      // two papers never looked up.
      src.readAhead(
        [
          { ...citing(13), arxiv_id: "2101.00001" },
          ...walkOrder.slice(0, 12),
          citing(90, { arxiv_id: "2101.00002" }),
          citing(91, { arxiv_id: "2101.00001" }),
        ],
        0,
      );
    }
    if (opts.plan === "tail-first") {
      // The last papers first (as the cross-node candidates are queued
      // during the descendants pass), then the walk order.
      src.readAhead(walkOrder.slice(9), 0);
      src.readAhead(walkOrder, 1);
    }
    const EARLY = S2_READ_AHEAD_PRIORITY_EARLY;
    if (opts.plan === "early") src.readAhead(walkOrder, EARLY);
    if (opts.plan === "early-extra") {
      src.readAhead(
        [
          { ...citing(13), arxiv_id: "2101.00001" },
          citing(90, { arxiv_id: "2101.00002" }),
          ...walkOrder.slice(4),
          citing(91, { arxiv_id: "2101.00001" }),
        ],
        EARLY,
      );
    }
    const results: Array<PairLookup | string | null> = [];
    for (const [i, c] of walkOrder.entries()) {
      if (opts.plan === "later-then-now" && i === 3) src.readAhead(walkOrder.slice(3), 0);
      // #1037: the pass now running asks for its next papers (priority 0),
      // raising the early jobs among them.
      if ((opts.plan === "early" || opts.plan === "early-extra") && i % 3 === 0)
        src.readAhead(walkOrder.slice(i, i + 2), 0);
      const rec = c;
      for (const cited of [X1, X2]) results.push(await src.lookup(rec, cited));
      if (i % 3 === 0) results.push(await src.arxivIdOf(rec));
      if (i === 5) await src.pace();
      // The walk's other work: an arXiv page behind the 15 s pacer (the
      // build tells the source, as `onDemandWait` does) ...
      const wait = i === 0 ? 20_000 : Math.floor(rnd() * 15_000);
      src.noteWalkIdle(wait);
      await fakeSleep(wait);
      // ... and work it does not announce (OpenAlex, parsing).
      await fakeSleep(Math.floor(rnd() * 2_000));
    }
    src.closeReadAhead();
    src.flush();
    return {
      results,
      stats: {
        ...src.stats,
        breaker: { ...src.breaker },
        t429: src.rateLimitTelemetry.count,
        tRetryAfter: src.rateLimitTelemetry.retryAfterPresent,
        tRetryAfterMax: src.rateLimitTelemetry.retryAfterMaxS,
      },
      readAhead: src.readAheadSummary(),
      wastedRequests: src.readAheadStats.wastedRequests,
      wasted429: src.readAheadStats.wasted429,
      t429Line: src.rateLimitTelemetryLine(),
    };
  });
  log.assertPolite();
  return {
    ...value,
    cache: existsSync(cachePath) ? readFileSync(cachePath, "utf8") : "",
    warns,
    urls,
    sent429,
    elapsedMs,
  };
}

function multiset(xs: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return m;
}

/** `on`'s requests = `off`'s plus exactly `wasted` more. */
function expectSameRequestsPlusWasted(on: SourceRun, off: SourceRun): void {
  const a = multiset(on.urls);
  const b = multiset(off.urls);
  for (const [u, n] of b) expect(a.get(u) ?? 0, u).toBeGreaterThanOrEqual(n);
  let extra = 0;
  for (const [u, n] of a) extra += n - (b.get(u) ?? 0);
  expect(extra).toBe(on.wastedRequests);
}

describe("S2CitationSource read-ahead (#669): same answers, cache, counters", () => {
  const cases: Array<{
    variant: Variant;
    plan: ReadAheadPlan;
    maxBuffered?: number;
    slow?: boolean;
  }> = [
    { variant: "base", plan: "all" },
    { variant: "base", plan: "tail-first", slow: true },
    { variant: "base", plan: "all", maxBuffered: 1 },
    { variant: "base", plan: "later-then-now" },
    { variant: "base", plan: "extra-and-mismatch" },
    { variant: "base", plan: "tail-first" },
    { variant: "breaker", plan: "all" },
    { variant: "breaker", plan: "extra-and-mismatch", maxBuffered: 2 },
    { variant: "breaker-early", plan: "tail-first" },
    // #1037
    { variant: "base", plan: "early" },
    { variant: "base", plan: "early", maxBuffered: 1 },
    { variant: "base", plan: "early-extra", slow: true },
    { variant: "breaker", plan: "early" },
    { variant: "breaker-early", plan: "early-extra", maxBuffered: 2 },
  ];
  for (const c of cases) {
    it(`${c.variant} world, plan ${c.plan}${c.maxBuffered ? `, buffer ${c.maxBuffered}` : ""}${c.slow ? ", slow S2" : ""}`, async () => {
      for (const seed of [1, 2, 3]) {
        const off = await runSource({ variant: c.variant, plan: "none", seed, slow: c.slow });
        const on = await runSource({ ...c, seed });
        // The fixture exercises what it claims.
        expect(off.stats.citingFailed).toBeGreaterThan(0);
        expect(off.stats.rateLimited).toBeGreaterThan(10);
        if (c.variant !== "base") {
          expect((off.stats.breaker as { trips: number }).trips).toBe(1);
          expect((off.stats.breaker as { refused: number }).refused).toBeGreaterThan(0);
        }
        expect(on.results).toEqual(off.results);
        expect(on.cache).toBe(off.cache);
        expect(on.stats).toEqual(off.stats);
        expect(on.warns).toEqual(off.warns);
        expectSameRequestsPlusWasted(on, off);
        // Every 429 S2 sent is either the walk's (`429=`, as in the serial
        // run) or an unused read-ahead request's (`read_ahead_429`).
        expect(off.sent429).toBe(off.stats.rateLimited);
        expect(on.sent429).toBe((on.stats.rateLimited as number) + on.wasted429);
        expect(on.t429Line).toMatch(new RegExp(` read_ahead_429=${on.wasted429}$`));
        expect(off.t429Line).not.toMatch(/read_ahead_429/);
        expect(on.readAhead).toMatch(/^s2 read-ahead: queued=\d+ used=[1-9]/);
        if (c.variant === "base" && c.plan === "all") {
          expect(on.wastedRequests).toBe(0);
          expect(on.wasted429).toBe(0);
          expect(on.elapsedMs).toBeLessThan(off.elapsedMs);
        }
        if (c.plan === "early" || c.plan === "early-extra") {
          expect(on.readAhead).toMatch(/ early_queued=[1-9]\d* early_used=\d+$/);
        }
        if (
          (c.plan === "extra-and-mismatch" || c.variant === "breaker-early") &&
          !c.plan.startsWith("early")
        ) {
          // Answers the walk had to drop (other ids; the breaker had a say).
          expect(on.wastedRequests).toBeGreaterThan(0);
        }
      }
    });
  }

  it("is off unless started, and the CLI switch reads PAPERPILOT_S2_READAHEAD", async () => {
    const src = new S2CitationSource(null, {
      fetchImpl: async () => jsonResp(200, { data: [] }),
      sleep: async () => {},
    });
    expect(src.readAhead([citing(1, { arxiv_id: "2101.00001" })])).toBe(0);
    expect(src.readAheadSummary()).toBeNull();
    expect(s2ReadAheadEnabled({})).toBe(true);
    expect(s2ReadAheadEnabled({ PAPERPILOT_S2_READAHEAD: "off" })).toBe(false);
    expect(s2ReadAheadEnabled({ PAPERPILOT_S2_READAHEAD: "0" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2b. review of PR #676: guards, aborted jobs, the abortable backoff sleep
// ---------------------------------------------------------------------------

/** Settle pending promise callbacks (no timers). */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

describe("S2CitationSource read-ahead guards and aborts (#669, PR #676 review)", () => {
  /** S2 that answers 429 forever for the ids in `throttled`, else one
   * reference list. Records every URL. */
  function source(throttled: Set<string>, urls: string[]) {
    return new S2CitationSource(null, {
      fetchImpl: async (url) => {
        urls.push(url);
        const id = /\/paper\/ARXIV:([\d.]+)\//.exec(url)?.[1] ?? "";
        return throttled.has(id)
          ? jsonResp(429, {})
          : jsonResp(200, { data: [ref(X1, ["We build on gate networks [1]."])] });
      },
      sleep: fakeSleep,
      now: () => new Date("2026-12-01T00:00:00Z"),
      monotonicNow: () => Date.now(),
      apiKey: "k",
    });
  }
  const sentFor = (urls: string[], id: string) => urls.filter((u) => u.includes(id)).length;

  it("an aborted job's sends count as wasted_requests and its 429s as read_ahead_429", async () => {
    const urls: string[] = [];
    let timersAfterClose = -1;
    const { value: src } = await onFakeClock(async () => {
      const src = source(new Set(["2101.00001"]), urls);
      src.startReadAhead();
      src.readAhead([citing(1, { arxiv_id: "2101.00001" })]);
      src.noteWalkIdle(600_000);
      // Keyed 429 backoff 1, 2, 4, 8 s: the 5th send is at ~15 s, then an
      // 8 s backoff sleep.
      while (urls.length < 5) await fakeSleep(100);
      await fakeSleep(1_000);
      expect(urls).toHaveLength(5);
      src.closeReadAhead(); // mid-retry, while the job sleeps out its backoff
      await flushMicrotasks();
      timersAfterClose = vi.getTimerCount();
      await fakeSleep(60_000);
      return src;
    });
    // Close ended the backoff sleep at once: no timer left behind.
    expect(timersAfterClose).toBe(0);
    expect(urls).toHaveLength(5);
    expect(src.readAheadStats).toMatchObject({
      aborted: 1,
      requests: 5,
      wastedRequests: 5,
      wasted429: 5,
      used: 0,
    });
    // The walk's counters (and so the serial run's) saw none of it.
    expect(src.stats.requests).toBe(0);
    expect(src.stats.rateLimited).toBe(0);
    expect(src.readAheadSummary()).toMatch(/ requests=5 wasted_requests=5 read_ahead_429=5$/);
    expect(src.rateLimitTelemetryLine()).toMatch(/^s2 429 telemetry: count=0 .* read_ahead_429=5$/);
    expect(src.timeLine()).toMatch(
      /^s2 time: requests=0 pace_wait_s=0\.0 backoff_429_s=0\.0 .* read_ahead_s=\d+\.\d$/,
    );
  });

  it("a read-ahead backoff sleep is unref'd and cleared by close (never keeps the process alive)", async () => {
    // Real timers: a Retry-After of 100 s puts the job into a 100 s sleep.
    const setSpy = vi.spyOn(globalThis, "setTimeout");
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      const urls: string[] = [];
      const src = new S2CitationSource(null, {
        fetchImpl: async (url) => {
          urls.push(url);
          return jsonResp(429, {}, { "retry-after": "100" });
        },
        sleep: async () => {},
        apiKey: "k",
      });
      src.startReadAhead();
      src.readAhead([citing(1, { arxiv_id: "2101.00001" })]);
      src.noteWalkIdle(600_000);
      for (let i = 0; i < 50 && urls.length === 0; i++) await new Promise((r) => setImmediate(r));
      await flushMicrotasks();
      expect(urls).toHaveLength(1);
      const idx = setSpy.mock.calls.findIndex((c) => c[1] === 100_000);
      expect(idx).toBeGreaterThanOrEqual(0);
      const timer = setSpy.mock.results[idx]?.value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(false);
      src.closeReadAhead();
      await flushMicrotasks();
      expect(clearSpy).toHaveBeenCalledWith(timer);
      expect(src.readAheadStats).toMatchObject({ aborted: 1, requests: 1, wastedRequests: 1 });
      expect(urls).toHaveLength(1);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it("starts no job while the walk's last request gave up (consecutive give-ups > 0)", async () => {
    const urls: string[] = [];
    await onFakeClock(async () => {
      const src = source(new Set(["2101.00001"]), urls);
      src.startReadAhead();
      // The walk gives up on c1 (12 x 429): one consecutive give-up.
      const r = await src.lookup(citing(1, { arxiv_id: "2101.00001" }), X1);
      expect(r).toEqual({ kind: "no_s2_data", reason: "fetch-failed" });
      src.readAhead([citing(2, { arxiv_id: "2101.00002" })]);
      src.noteWalkIdle(60_000);
      await fakeSleep(30_000);
      expect(sentFor(urls, "2101.00002")).toBe(0); // S2 is failing: wait
      // A walk answer resets the count; the read-ahead may go again.
      await src.lookup(citing(3, { arxiv_id: "2101.00003" }), X1);
      src.noteWalkIdle(60_000);
      await fakeSleep(30_000);
      expect(sentFor(urls, "2101.00002")).toBe(1);
      src.closeReadAhead();
    });
  });

  it("starts no job while its own give-up waits to be taken by the walk", async () => {
    const urls: string[] = [];
    await onFakeClock(async () => {
      const src = source(new Set(["2101.00001"]), urls);
      src.startReadAhead();
      src.readAhead([citing(1, { arxiv_id: "2101.00001" }), citing(2, { arxiv_id: "2101.00002" })]);
      src.noteWalkIdle(600_000);
      await fakeSleep(300_000); // the c1 job gives up after 12 sends (~80 s)
      expect(sentFor(urls, "2101.00001")).toBe(12);
      expect(src.readAheadStats.requests).toBe(12);
      // Its give-up is only recorded (the walk's count is still 0), yet
      // the read-ahead must not go on to c2.
      expect(sentFor(urls, "2101.00002")).toBe(0);
      // The walk takes the give-up: same answer, no new request.
      const r = await src.lookup(citing(1, { arxiv_id: "2101.00001" }), X1);
      expect(r).toEqual({ kind: "no_s2_data", reason: "fetch-failed" });
      expect(sentFor(urls, "2101.00001")).toBe(12);
      expect(src.stats.citingFailed).toBe(1);
      src.closeReadAhead();
    });
  });
});

describe("ArxivHtmlContextSource onDemandWait (#669, PR #676 review)", () => {
  it("announces the pacer wait only when the page's seed prefetch has not started", async () => {
    const waits: Array<[string, number]> = [];
    await onFakeClock(async () => {
      const pacer = new ArxivPacer({ sleep: fakeSleep, clock: () => Date.now(), delayMs: 15_000 });
      let current = "";
      const src = new ArxivHtmlContextSource(null, {
        fetchText: async () => {
          await fakeSleep(5_000);
          return { status: 404, text: async () => "" };
        },
        sleep: fakeSleep,
        pacer,
        onDemandWait: (ms) => waits.push([current, ms]),
      });
      src.prefetch(["2101.00001", "2101.00002"]);
      await fakeSleep(1_000);
      // 00001's prefetch is in flight: the walk waits for that response
      // (4 s), not for the pacer's next slot (14 s) — no window announced.
      current = "2101.00001";
      await src.contexts("2101.00001", { paperId: "x:1", title: "One" });
      // 00002's prefetch is still queued behind the pacer: announced.
      current = "2101.00002";
      await src.contexts("2101.00002", { paperId: "x:1", title: "One" });
      // No ticket at all: announced.
      current = "2101.00003";
      await src.contexts("2101.00003", { paperId: "x:1", title: "One" });
    });
    expect(waits.map(([id]) => id)).toEqual(["2101.00002", "2101.00003"]);
    for (const [, ms] of waits) expect(ms).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 3. the build
// ---------------------------------------------------------------------------

const THEME = "Gate Theme";
const sha = (n: number) => n.toString(16).padStart(40, "a");
function s2Paper(n: number, title: string, year: number, cites: number, arxivId: string) {
  return {
    paperId: sha(n),
    title,
    year,
    venue: "NeurIPS",
    citationCount: cites,
    abstract: `${title}. We study the gate theme in depth with new methods and results.`,
    authors: [{ name: `Author ${n}` }],
    externalIds: { ArXiv: arxivId },
  };
}
const SEEDS = [
  s2Paper(1, "Gate Theme Seed One", 2021, 300, "2301.00011"),
  s2Paper(2, "Gate Theme Seed Two", 2022, 200, "2301.00012"),
  s2Paper(3, "Gate Theme Seed Three", 2022, 150, "2301.00013"),
];
const PARENTS = [
  s2Paper(4, "Gate Theme Foundations Revisited", 2018, 120, "1801.00001"),
  s2Paper(5, "A Gate Theme Benchmark Study", 2018, 400, "1801.00002"),
  s2Paper(6, "Early Gate Theme Models", 2017, 90, "1701.00003"),
];
const CHILDREN = [
  s2Paper(7, "Gate Theme Transformers", 2023, 80, "2303.00007"),
  s2Paper(8, "Efficient Gate Theme Inference", 2023, 60, "2303.00008"),
  s2Paper(9, "Gate Theme at Scale", 2024, 40, "2403.00009"),
];
const ALL = [...SEEDS, ...PARENTS, ...CHILDREN];

/** Who cites whom (S2 reference lists with contexts for some pairs). */
function referencesOf(p: (typeof ALL)[number]) {
  const older = ALL.filter(
    (q) => (q.year < p.year || (q.year === p.year && q.paperId < p.paperId)) && q !== p,
  );
  return older.slice(0, 5).map((q, i) => ({
    citedPaper: q,
    isInfluential: i === 0,
    intents: i % 2 === 0 ? ["methodology"] : [],
    contexts: i % 3 === 0 ? [`We build on ${q.title} [${i + 1}] for our gate model.`] : [],
  }));
}

interface BuildRun {
  lineage: string;
  s2Cache: string;
  arxivCache: string;
  s2Summary: string;
  t429: string;
  readAhead: string | undefined;
  warnings: string[];
  /** Sends / 429 answers the citation source's URLs got from the fake S2. */
  sends: number;
  sent429: number;
  elapsedMs: number;
}

async function runBuild(readAhead: boolean, latencySeed: number): Promise<BuildRun> {
  const docsRoot = tmp("s2ra-docs-");
  const cacheDir = tmp("s2ra-cache-");
  const infos: string[] = [];
  const attempts = new Map<string, number>();
  const log = sendLog();
  let sends = 0;
  let sent429 = 0;
  const { value, elapsedMs } = await onFakeClock(async () => {
    const deps: BuildThemeLineageDeps = {
      fetchImpl: async (url) => {
        const citationSource = url.includes("fields=contexts");
        const k = (attempts.get(url) ?? 0) + 1;
        attempts.set(url, k);
        if (citationSource) {
          sends += 1;
          log.begin();
        }
        // Latency by (URL, attempt), not by call order: both runs see the
        // same latency for the same request.
        await fakeSleep(300 + (hash(`${latencySeed}|${url}|${k}`) % 1_500));
        if (citationSource) log.end();
        const p = ALL.find((s) => url.includes(s.paperId) || url.includes(s.externalIds.ArXiv));
        if (url.includes("/references")) {
          if (p === undefined) return jsonResp(200, { data: [] });
          // The citation source's list: a deterministic 429 streak per URL
          // (0-4 answers: up to 1+2+4+8 s of keyed backoff).
          if (citationSource && k <= Number.parseInt(p.paperId.at(-1) as string, 16) % 5) {
            sent429 += 1;
            return jsonResp(429, {});
          }
          return jsonResp(200, { data: referencesOf(p) });
        }
        if (url.includes("/citations")) {
          if (p === undefined || !SEEDS.includes(p)) return jsonResp(200, { data: [] });
          return jsonResp(200, {
            data: CHILDREN.map((c) => ({
              citingPaper: c,
              isInfluential: false,
              intents: [],
              contexts: [],
            })),
          });
        }
        return jsonResp(200, { data: SEEDS, results: [] });
      },
      cacheDir,
      sleep: fakeSleep,
      monotonicNow: () => Date.now(),
      wallClockNow: () => new Date("2026-12-01T00:00:00Z"),
      docsRoot,
      identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
      githubCachePath: join(cacheDir, "github_stars.json"),
      logger: { info: (m: string) => infos.push(m), warn: (m: string) => infos.push(`W ${m}`) },
      buildProvider: () => {
        throw new Error("no LLM in this test");
      },
      s2Citations: { cachePath: join(cacheDir, "s2_references.json"), apiKey: "k", readAhead },
      arxivHtml: {
        cachePath: join(cacheDir, "arxiv_html_contexts.json"),
        fetchText: async (u: string) => {
          await fakeSleep(500 + (hash(`${latencySeed}|${u}`) % 2_000));
          return { status: 404, text: async () => "" };
        },
      },
    };
    return buildThemeLineage(
      {
        theme: THEME,
        depth: 1,
        seedsCount: 3,
        width: 4,
        sinceYear: null,
        lineageLlm: "off" as const,
      },
      deps,
    );
  });
  log.assertPolite();
  return {
    lineage: readFileSync(value, "utf8"),
    s2Cache: readFileSync(join(cacheDir, "s2_references.json"), "utf8"),
    arxivCache: readFileSync(join(cacheDir, "arxiv_html_contexts.json"), "utf8"),
    s2Summary: infos.find((m) => m.startsWith("s2 citations summary")) ?? "",
    // The walk's 429 fields (the gaps depend on the timing; the unused
    // read-ahead 429s are a field of their own).
    t429: (infos.find((m) => m.startsWith("s2 429 telemetry")) ?? "")
      .replace(/ gap_before_429_ms_min\/median=\S+/, "")
      .replace(/ read_ahead_429=\d+$/, ""),
    readAhead: infos.find((m) => m.startsWith("s2 read-ahead:")),
    warnings: infos.filter((m) => m.startsWith("W ")).map((m) => m.replaceAll(docsRoot, "<docs>")),
    sends,
    sent429,
    elapsedMs,
  };
}

describe("buildThemeLineage with the S2 read-ahead (#669)", () => {
  it("writes a byte-identical lineage and caches, same S2 counters, and finishes earlier", async () => {
    for (const latencySeed of [11, 12, 13]) {
      const off = await runBuild(false, latencySeed);
      const on = await runBuild(true, latencySeed);
      const lineage = JSON.parse(off.lineage) as { nodes: unknown[]; edges: unknown[] };
      expect(lineage.nodes.length).toBeGreaterThanOrEqual(6);
      expect(lineage.edges.length).toBeGreaterThanOrEqual(6);
      expect(off.s2Summary).toMatch(/429=[1-9]/);
      expect(off.readAhead).toBeUndefined();
      expect(on.readAhead).toMatch(/used=[1-9]\d* /);
      expect(on.lineage).toBe(off.lineage);
      expect(on.s2Cache).toBe(off.s2Cache);
      expect(on.arxivCache).toBe(off.arxivCache);
      expect(on.s2Summary).toBe(off.s2Summary);
      expect(on.t429).toBe(off.t429);
      expect(on.warnings).toEqual(off.warnings);
      expect(off.warnings.length).toBeGreaterThan(0);
      // What S2 saw = the serial run's requests / 429s + the counted waste.
      const field = (line: string | undefined, k: string) =>
        Number(new RegExp(`${k}=(\\d+)`).exec(line ?? "")?.[1] ?? Number.NaN);
      expect(off.sends).toBe(field(off.s2Summary, "requests"));
      expect(off.sent429).toBe(field(off.s2Summary, "429"));
      expect(on.sends).toBe(
        field(on.s2Summary, "requests") + field(on.readAhead, "wasted_requests"),
      );
      expect(on.sent429).toBe(field(on.s2Summary, "429") + field(on.readAhead, "read_ahead_429"));
      if (process.env.RA_DEBUG) console.log(latencySeed, off.elapsedMs, on.elapsedMs, on.readAhead);
      expect(on.elapsedMs).toBeLessThan(off.elapsedMs);
    }
  });
});
