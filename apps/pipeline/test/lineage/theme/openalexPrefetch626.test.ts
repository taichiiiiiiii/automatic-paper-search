/**
 * #626: the OpenAlex read-ahead (`openalexPrefetch.ts`) changes when lists
 * are fetched, never what the build sees.
 *
 *  1. Same outcome: for the same answer per request (URL + attempt number),
 *     a walk over `fetchRelated` (the cross-node pass / topic-gate pool
 *     shape) returns the same lists or errors, writes byte-identical
 *     relation caches, records the same completeness ledger, and leaves the
 *     gate with the same counters and log — with and without read-ahead,
 *     under several latency patterns and failure patterns (5xx, 429
 *     throttle, timeouts, network errors, malformed bodies, 410, persistent
 *     5xx with a partial answer, a daily-budget refusal, an exhausted
 *     budget header).
 *  2. Same requests: the network sees the same multiset of requests (and
 *     the same attempts per URL). Only when the budget breaker opens
 *     mid-walk may read-ahead requests go unread; they are counted as
 *     `wasted` and bounded. A negative control shows the comparison does
 *     catch an extra request.
 *  3. The whole build (`buildThemeLineage`, topic gate + cross-node pass)
 *     writes a byte-identical lineage.json and cache directory and finishes
 *     earlier on the virtual clock.
 *
 * No network: every fetch is injected; time is vitest's fake clock.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAlexGate } from "../../../src/collect/http/openalexGate.js";
import {
  type FetchInit,
  type FetchLike,
  type HttpResponseLike,
  TimeoutError,
} from "../../../src/collect/http/requestWithRetry.js";
import { BuildCompleteness } from "../../../src/lineage/fetch-state/completeness.js";
import {
  type FetchRelatedDeps,
  fetchRelated,
  RELATION_CACHE_VERSION,
  relationCachePath,
} from "../../../src/lineage/shared/fetchRelated.js";
import { type BuildThemeLineageDeps, buildThemeLineage } from "../../../src/lineage/theme/build.js";
import {
  OPENALEX_PREFETCH_CONCURRENCY,
  OPENALEX_PREFETCH_LOOKAHEAD,
  OpenAlexPrefetcher,
  type OpenAlexPrefetchJob,
  type OpenAlexPrefetchStats,
  openalexPrefetchFromEnv,
} from "../../../src/lineage/theme/openalexPrefetch.js";
import type { TopicEmbedder } from "../../../src/lineage/theme/topicEmbedding.js";
import { writeVersionedCache } from "../../../src/lineage/theme/versionedCache.js";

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

/** Run `work` to completion on vitest's fake clock (timers fire in order). */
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

/** FNV-1a: a stable hash, so faults and latency depend on the URL only. */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// ---------------------------------------------------------------------------
// A synthetic OpenAlex: works W1000..W1259, each citing older ones (0-149
// references, so some reference lists need two 100-id batches), plus twin
// works W5000/W5001 with the same reference list (same batch URL).
// ---------------------------------------------------------------------------

const N = 260;
const TWINS = [5000, 5001];
const TWIN_REFS = Array.from({ length: 50 }, (_, i) => 1001 + i);
function refsOf(id: number): number[] {
  if (TWINS.includes(id)) return TWIN_REFS;
  const n = id - 1000;
  const count = (n * 37) % 150;
  const out: number[] = [];
  for (let k = 1; k <= count && n - k >= 0; k++) out.push(1000 + n - k);
  // A dangling id OpenAlex does not know (batch answers without it).
  if (n % 9 === 0) out.push(990_000 + n);
  return out;
}
function exists(id: number): boolean {
  return (id >= 1000 && id < 1000 + N) || TWINS.includes(id);
}
const citersMemo = new Map<number, number[]>();
function citersOf(id: number): number[] {
  let c = citersMemo.get(id);
  if (c === undefined) {
    c = [];
    for (let m = 1000; m < 1000 + N; m++) if (refsOf(m).includes(id)) c.push(m);
    for (const t of TWINS) if (refsOf(t).includes(id)) c.push(t);
    citersMemo.set(id, c);
  }
  return c;
}
function citedBy(id: number): number {
  return citersOf(id).length * 3 + (id % 7);
}
function work(id: number): Record<string, unknown> {
  const n = id - 1000;
  const onTopic = n % 2 === 0;
  const title = onTopic ? `Gate Theme Study ${id}` : `Other Topic Paper ${id}`;
  const words = (onTopic ? "we study the gate theme with methods" : "we study another topic").split(
    " ",
  );
  const abstract: Record<string, number[]> = {};
  words.forEach((w, i) => {
    abstract[w] = [...(abstract[w] ?? []), i];
  });
  return {
    id: `https://openalex.org/W${id}`,
    title,
    display_name: title,
    publication_year: TWINS.includes(id) ? 2024 : 1995 + Math.floor(n / 9),
    cited_by_count: citedBy(id),
    type: "article",
    authorships: [{ author: { display_name: `Author ${id % 17}` } }],
    abstract_inverted_index: abstract,
    primary_location: { source: { display_name: "NeurIPS" } },
    referenced_works: refsOf(id).map((r) => `https://openalex.org/W${r}`),
    ids: {
      arxiv_id: `2${String(id % 10)}${String((id % 12) + 1).padStart(2, "0")}.${String(id).padStart(5, "0")}`,
    },
  };
}

function headers(h: Record<string, string> = {}): Headers {
  return new Headers(h);
}
function resp(status: number, body: unknown, h: Record<string, string> = {}): HttpResponseLike {
  return { status, headers: headers(h), json: async () => structuredClone(body) };
}

/** The honest answer for `url` (before fault injection). */
function answer(url: string): HttpResponseLike {
  const u = new URL(url);
  if (u.hostname !== "api.openalex.org") return resp(404, {});
  const single = /^\/works\/W(\d+)$/.exec(u.pathname);
  if (single) {
    const id = Number(single[1]);
    return exists(id) ? resp(200, work(id)) : resp(404, { error: "not found" });
  }
  if (u.pathname !== "/works") return resp(404, {});
  const filter = u.searchParams.get("filter") ?? "";
  if (u.searchParams.has("search")) {
    const hits = Array.from({ length: N }, (_, i) => 1000 + i)
      .filter((id) => (id - 1000) % 2 === 0 && id - 1000 > 150)
      .sort((a, b) => citedBy(b) - citedBy(a) || a - b)
      .slice(0, 30)
      .map((id) => ({ ...work(id), relevance_score: 100 - (id % 50) }));
    return resp(200, { results: hits });
  }
  if (filter.startsWith("openalex:")) {
    const ids = filter
      .slice("openalex:".length)
      .split("|")
      .map((s) => Number(s.slice(1)))
      .filter(exists);
    return resp(200, { results: ids.map(work) });
  }
  if (filter.startsWith("cites:")) {
    const id = Number(filter.slice("cites:W".length));
    const per = Number(u.searchParams.get("per-page") ?? "25");
    const res = citersOf(id)
      .sort((a, b) => citedBy(b) - citedBy(a) || a - b)
      .slice(0, per)
      .map(work);
    return resp(200, { results: res });
  }
  return resp(200, { results: [] });
}

type Pattern = "none" | "transient" | "failing" | "budget-429" | "budget-header" | "singleton-404s";
const BUDGET_PATTERNS: ReadonlySet<Pattern> = new Set(["budget-429", "budget-header"]);

function isList(url: string): boolean {
  return new URL(url).pathname === "/works" && !url.includes("search=");
}

/** Fault for the `attempt`-th network request of `url`, or null. */
function fault(
  pattern: Pattern,
  url: string,
  attempt: number,
): HttpResponseLike | "throw-timeout" | "throw-network" | null {
  if (!url.includes("api.openalex.org")) return null;
  const h = fnv(url);
  switch (pattern) {
    case "none":
      return null;
    case "transient":
      if (attempt !== 1) return null;
      if (h % 7 === 0) return resp(503, { error: "busy" });
      if (h % 7 === 1) return resp(429, { error: "slow down" }, { "retry-after": "1" });
      if (h % 7 === 2) return "throw-timeout";
      return null;
    case "failing":
      if (h % 11 === 0) return resp(500, { error: "down" }); // every attempt
      if (h % 11 === 1)
        return {
          status: 200,
          headers: headers(),
          json: async () => {
            throw new SyntaxError("Unexpected token <");
          },
        };
      if (h % 11 === 2) return resp(200, []);
      if (h % 11 === 3) return resp(410, { error: "gone" });
      if (h % 11 === 4 && attempt === 1) return "throw-network";
      if (h % 11 === 5 && !isList(url)) return resp(200, { id: "x" }); // no referenced_works
      return null;
    case "budget-429":
      if (isList(url) && h % 13 === 0)
        return resp(
          429,
          { error: "Insufficient budget: daily budget exhausted" },
          { "retry-after": "36000", "x-ratelimit-remaining": "0" },
        );
      return null;
    case "budget-header":
      if (isList(url) && h % 13 === 0) {
        const r = answer(url);
        return { ...r, headers: headers({ "x-ratelimit-remaining": "0" }) };
      }
      return null;
    case "singleton-404s":
      if (!isList(url) && h % 3 === 0) return resp(404, { error: "not found" });
      return null;
  }
}

interface Net {
  /** Every network request, in send order. */
  log: string[];
  attempts: Map<string, number>;
  inFlight: number;
  maxInFlight: number;
  authHeaders: Set<string>;
}

function network(pattern: Pattern, latencySeed: number): { raw: FetchLike; net: Net } {
  const net: Net = {
    log: [],
    attempts: new Map(),
    inFlight: 0,
    maxInFlight: 0,
    authHeaders: new Set(),
  };
  const raw: FetchLike = async (url: string, init: FetchInit) => {
    const attempt = (net.attempts.get(url) ?? 0) + 1;
    net.attempts.set(url, attempt);
    net.log.push(url);
    if (url.includes("api.openalex.org")) {
      net.authHeaders.add(
        `${init.headers?.Authorization ?? "-"}|${init.headers?.["User-Agent"] ?? "-"}`,
      );
    }
    net.inFlight += 1;
    net.maxInFlight = Math.max(net.maxInFlight, net.inFlight);
    try {
      // 100-1300 ms, a function of (URL, attempt, seed) only.
      await fakeSleep(100 + (fnv(`${latencySeed}#${attempt}#${url}`) % 1200));
      const f = fault(pattern, url, attempt);
      if (f === "throw-timeout") throw new TimeoutError();
      if (f === "throw-network") throw new TypeError("fetch failed");
      return f ?? answer(url);
    } finally {
      net.inFlight -= 1;
    }
  };
  return { raw, net };
}

function readDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir).sort()) out[f] = readFileSync(join(dir, f), "utf8");
  return out;
}

const PREFETCH_LINE = /^openalex prefetch \[/;

// ---------------------------------------------------------------------------
// 1. + 2. a fetchRelated walk (the cross-node pass / pool shape)
// ---------------------------------------------------------------------------

/** References for 46 nodes (twins included, a few relation-cache hits, an
 * S2 id, a repeated node), then citations for 12. */
function walkJobs(): OpenAlexPrefetchJob[] {
  const jobs: OpenAlexPrefetchJob[] = [];
  for (let i = 0; i < 44; i++) {
    jobs.push({ paperId: `openalex:W${1000 + ((i * 53) % N)}`, kind: "references", limit: 100 });
  }
  jobs.splice(7, 0, { paperId: "openalex:W5000", kind: "references", limit: 100 });
  jobs.splice(9, 0, { paperId: "openalex:W5001", kind: "references", limit: 100 });
  jobs.splice(12, 0, {
    paperId: "0123456789abcdef0123456789abcdef01234567",
    kind: "references",
    limit: 100,
  });
  jobs.splice(20, 0, { paperId: `openalex:W${1000 + 53}`, kind: "references", limit: 100 });
  for (let i = 0; i < 12; i++) {
    jobs.push({ paperId: `openalex:W${1000 + ((i * 29) % N)}`, kind: "citations", limit: 24 });
  }
  return jobs;
}
/** Nodes whose reference list is already in the relation cache. */
const CACHED = ["openalex:W1106", "openalex:W1159"];

interface WalkRun {
  results: string;
  cache: Record<string, string>;
  ledger: { attempted: number; failed: number };
  gate: string;
  logs: string[];
  net: Net;
  elapsedMs: number;
  stats: OpenAlexPrefetchStats | null;
}

async function runWalk(opts: {
  prefetch: boolean;
  pattern: Pattern;
  latencySeed: number;
  jobs?: OpenAlexPrefetchJob[];
  /** Negative control: read ahead these instead of `jobs`. */
  prefetchJobs?: OpenAlexPrefetchJob[];
}): Promise<WalkRun> {
  const cacheDir = tmp("oa-626-walk-");
  for (const id of CACHED) {
    writeVersionedCache(relationCachePath(cacheDir, id, "references"), RELATION_CACHE_VERSION, []);
  }
  const jobs = opts.jobs ?? walkJobs();
  const { raw, net } = network(opts.pattern, opts.latencySeed);
  const logs: string[] = [];
  const gate = new OpenAlexGate({
    apiKey: "test-key",
    logger: { warn: (m) => logs.push(`G ${m}`) },
  });
  const pf = opts.prefetch ? new OpenAlexPrefetcher(raw) : null;
  const fetchImpl = gate.wrap(pf ? pf.fetchImpl : raw);
  pf?.attachGate(gate);
  const deps: FetchRelatedDeps = {
    fetchImpl,
    cacheDir,
    sleep: fakeSleep,
    now: () => Date.now(),
    logger: { warn: (m) => logs.push(`W ${m}`), info: (m) => logs.push(`I ${m}`) },
    openalexPrefetch: pf,
  };
  const ledger = new BuildCompleteness();
  let stats: OpenAlexPrefetchStats | null = null;
  const { value: results, elapsedMs } = await onFakeClock(async () => {
    const run = pf?.start("walk", opts.prefetchJobs ?? jobs, deps) ?? null;
    const out: unknown[] = [];
    try {
      for (const [i, job] of jobs.entries()) {
        try {
          out.push({ ok: await fetchRelated(job.paperId, job.kind, job.limit, deps, ledger) });
        } catch (exc) {
          out.push({ err: String(exc) });
        }
        // The walk's own work between lists (classification, S2 lookups).
        await fakeSleep(50 + (i % 5) * 150);
      }
    } finally {
      stats = run?.close() ?? null;
    }
    return JSON.stringify(out);
  });
  return {
    results,
    cache: readDir(cacheDir),
    ledger: { attempted: ledger.expansionsAttempted, failed: ledger.expansionsFailed },
    gate: gate.summary(),
    logs: logs.filter((m) => !PREFETCH_LINE.test(m.slice(2))),
    net,
    elapsedMs,
    stats,
  };
}

/** The network saw the same requests (multiset) and attempts per URL. */
function expectSameRequests(a: Net, b: Net): void {
  expect([...a.log].sort()).toEqual([...b.log].sort());
  expect(new Map([...a.attempts].sort())).toEqual(new Map([...b.attempts].sort()));
}

function expectSameOutcome(on: WalkRun, off: WalkRun): void {
  expect(on.results).toBe(off.results);
  expect(on.cache).toEqual(off.cache);
  expect(on.ledger).toEqual(off.ledger);
  expect(on.gate).toBe(off.gate);
  expect(on.logs).toEqual(off.logs);
}

describe("fetchRelated walk with OpenAlex read-ahead (#626)", () => {
  const patterns: Pattern[] = [
    "none",
    "transient",
    "failing",
    "singleton-404s",
    "budget-429",
    "budget-header",
  ];
  for (const pattern of patterns) {
    it(`same outcome and requests (${pattern})`, async () => {
      for (const latencySeed of [1, 2, 3]) {
        const off = await runWalk({ prefetch: false, pattern, latencySeed });
        const on = await runWalk({ prefetch: true, pattern, latencySeed });
        expectSameOutcome(on, off);
        // Both send the key and the same User-Agent.
        expect(on.net.authHeaders).toEqual(new Set(["Bearer test-key|PaperPilot/0.1"]));
        expect(off.net.authHeaders).toEqual(on.net.authHeaders);
        // Sequential stays sequential; read-ahead is bounded.
        expect(off.net.maxInFlight).toBe(1);
        expect(on.net.maxInFlight).toBeLessThanOrEqual(OPENALEX_PREFETCH_CONCURRENCY + 1);
        const stats = on.stats as unknown as OpenAlexPrefetchStats;
        expect(stats.used).toBeGreaterThan(0);
        if (BUDGET_PATTERNS.has(pattern)) {
          // The breaker opened mid-walk: requests read ahead past that
          // point are unread. Every sequential request is still there,
          // the extra ones are exactly the wasted ones, and bounded.
          const extra = [...on.net.log];
          for (const u of off.net.log) {
            const i = extra.indexOf(u);
            expect(i).toBeGreaterThanOrEqual(0);
            extra.splice(i, 1);
          }
          expect(extra.length).toBe(stats.wasted);
          expect(stats.wasted).toBeLessThanOrEqual(
            OPENALEX_PREFETCH_CONCURRENCY + 3 * OPENALEX_PREFETCH_LOOKAHEAD,
          );
          expect(on.gate).toMatch(/breaker=open/);
        } else {
          expectSameRequests(on.net, off.net);
          expect(stats.wasted).toBe(0);
        }
        if (pattern === "none") {
          expect(on.elapsedMs).toBeLessThan(off.elapsedMs * 0.6);
        }
      }
    }, 60_000);
  }

  it("the fixture exercises what it claims", async () => {
    const off = await runWalk({ prefetch: false, pattern: "none", latencySeed: 1 });
    // Two-batch reference lists, the twin batch shared through the memo,
    // and the cached nodes never requested.
    expect(off.net.log.some((u) => u.includes("per-page=100"))).toBe(true);
    expect(off.gate).toMatch(/cache_hits=[1-9]/);
    const failing = await runWalk({ prefetch: false, pattern: "failing", latencySeed: 1 });
    expect(failing.ledger.failed).toBeGreaterThan(0);
    expect(off.net.log.some((u) => u.includes("W1106?"))).toBe(false);
    const none = await runWalk({ prefetch: true, pattern: "none", latencySeed: 1 });
    expect(none.stats?.skipped).toBeGreaterThan(0); // twin batch / repeated node
  });

  it("negative control: an extra read-ahead is caught by the request comparison", async () => {
    const jobs = walkJobs().slice(0, 10);
    const off = await runWalk({ prefetch: false, pattern: "none", latencySeed: 4, jobs });
    const on = await runWalk({
      prefetch: true,
      pattern: "none",
      latencySeed: 4,
      jobs,
      // One list the walk never reads.
      prefetchJobs: [
        ...jobs.slice(0, 5),
        { paperId: "openalex:W1200", kind: "references", limit: 100 },
        ...jobs.slice(5),
      ],
    });
    expectSameOutcome(on, off); // the output still cannot change …
    expect(on.stats?.wasted).toBeGreaterThan(0); // … but it is counted …
    expect(() => expectSameRequests(on.net, off.net)).toThrow(); // … and detected.
  });

  it("a walk that throws mid-way stops reading ahead (bounded waste)", async () => {
    const cacheDir = tmp("oa-626-throw-");
    const { raw, net } = network("none", 5);
    const gate = new OpenAlexGate({ apiKey: null });
    const pf = new OpenAlexPrefetcher(raw);
    pf.attachGate(gate);
    const deps: FetchRelatedDeps = {
      fetchImpl: gate.wrap(pf.fetchImpl),
      cacheDir,
      sleep: fakeSleep,
      now: () => Date.now(),
      openalexPrefetch: pf,
    };
    const jobs = walkJobs();
    const { value: stats } = await onFakeClock(async () => {
      const run = pf.start("walk", jobs, deps);
      try {
        for (const [i, job] of jobs.entries()) {
          if (i === 3) throw new Error("boom");
          await fetchRelated(job.paperId, job.kind, job.limit, deps, null);
        }
      } catch {
        // expected
      } finally {
        run.close();
      }
      // Let in-flight read-aheads land; nothing new may start.
      await fakeSleep(60_000);
      return run.close();
    });
    expect(stats.wasted).toBeLessThanOrEqual(
      OPENALEX_PREFETCH_CONCURRENCY + 3 * OPENALEX_PREFETCH_LOOKAHEAD,
    );
    expect(net.log.length).toBeLessThanOrEqual(
      3 * 3 + OPENALEX_PREFETCH_CONCURRENCY + 3 * OPENALEX_PREFETCH_LOOKAHEAD,
    );
  });

  it("PAPERPILOT_OPENALEX_PREFETCH=off disables it", () => {
    const raw: FetchLike = async () => resp(200, {});
    expect(openalexPrefetchFromEnv({}, raw)).toBeInstanceOf(OpenAlexPrefetcher);
    expect(openalexPrefetchFromEnv({ PAPERPILOT_OPENALEX_PREFETCH: "on" }, raw)).not.toBeNull();
    for (const v of ["off", "OFF", "0", "false", "no"]) {
      expect(openalexPrefetchFromEnv({ PAPERPILOT_OPENALEX_PREFETCH: v }, raw)).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. the build: byte-identical lineage and caches, earlier finish
// ---------------------------------------------------------------------------

/** Two dimensions: "gate theme" words vs the rest. Deterministic. */
const EMBEDDER: TopicEmbedder = {
  model: "fake/626",
  revision: "rev0000000000626",
  queryPrefix: "Q: ",
  embed: async (texts) =>
    texts.map((t) => {
      const v = [
        (t.match(/\bgate\b|\btheme\b/gi) ?? []).length,
        (t.match(/\bother\b|\btopic\b/gi) ?? []).length,
        0.5,
      ];
      const n = Math.sqrt(v.reduce((a, b) => a + b * b, 0));
      return v.map((x) => x / n);
    }),
};

interface BuildRun {
  lineage: string;
  cache: Record<string, string>;
  gate: string;
  logs: string[];
  net: Net;
  elapsedMs: number;
  prefetchLines: string[];
}

async function runBuild(
  prefetch: boolean,
  pattern: Pattern,
  latencySeed: number,
): Promise<BuildRun> {
  const docsRoot = tmp("oa-626-docs-");
  const cacheDir = tmp("oa-626-cache-");
  const { raw, net } = network(pattern, latencySeed);
  const logs: string[] = [];
  const gate = new OpenAlexGate({
    apiKey: "test-key",
    logger: { warn: (m) => logs.push(`G ${m}`) },
  });
  const pf = prefetch ? new OpenAlexPrefetcher(raw) : null;
  const fetchImpl = gate.wrap(pf ? pf.fetchImpl : raw);
  pf?.attachGate(gate);
  const { value, elapsedMs } = await onFakeClock(async () => {
    const deps: BuildThemeLineageDeps = {
      fetchImpl,
      openalexPrefetch: pf,
      cacheDir,
      sleep: fakeSleep,
      monotonicNow: () => Date.now(),
      wallClockNow: () => new Date("2026-12-01T00:00:00Z"),
      docsRoot,
      identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
      githubCachePath: join(cacheDir, "github_stars.json"),
      logger: {
        info: (m: string) => logs.push(`I ${m}`),
        warn: (m: string) => logs.push(`W ${m}`),
      },
      buildProvider: () => {
        throw new Error("no LLM in this test");
      },
      topicEmbedder: EMBEDDER,
    };
    return buildThemeLineage(
      {
        theme: "Gate Theme",
        depth: 1,
        seedsCount: 4,
        width: 8,
        sinceYear: null,
        primarySource: "openalex",
        lineageLlm: "off" as const,
        allowIncomplete: true,
      },
      deps,
    );
  });
  return {
    lineage: readFileSync(value, "utf8"),
    cache: readDir(cacheDir),
    gate: gate.summary(),
    logs: logs
      .filter((m) => !PREFETCH_LINE.test(m.slice(2)))
      .map((m) => m.replaceAll(docsRoot, "<docs>").replaceAll(cacheDir, "<cache>")),
    prefetchLines: logs.filter((m) => PREFETCH_LINE.test(m.slice(2))),
    net,
    elapsedMs,
  };
}

describe("buildThemeLineage with the OpenAlex read-ahead (#626)", () => {
  for (const pattern of ["none", "transient"] as const) {
    it(`writes a byte-identical lineage and caches, same requests, earlier finish (${pattern})`, async () => {
      for (const latencySeed of [11, 12]) {
        const off = await runBuild(false, pattern, latencySeed);
        const on = await runBuild(true, pattern, latencySeed);
        // The fixture exercises both phases.
        const lineage = JSON.parse(off.lineage) as { nodes: unknown[]; edges: unknown[] };
        expect(lineage.nodes.length).toBeGreaterThan(10);
        expect(lineage.edges.length).toBeGreaterThan(10);
        expect(off.logs.some((m) => m.includes("topic gate: method=embedding"))).toBe(true);
        expect(off.logs.some((m) => m.includes("cross-node pass added"))).toBe(true);
        expect(on.prefetchLines.map((m) => m.replace(/:.*/, ""))).toEqual([
          "I openalex prefetch [topic-gate pool]",
          "I openalex prefetch [cross-node]",
        ]);
        expect(on.prefetchLines.every((m) => /wasted=0 /.test(m))).toBe(true);

        expect(on.lineage).toBe(off.lineage);
        expect(on.cache).toEqual(off.cache);
        expect(on.gate).toBe(off.gate);
        expect(on.logs).toEqual(off.logs);
        expectSameRequests(on.net, off.net);
        expect(on.elapsedMs).toBeLessThan(off.elapsedMs);
      }
    });
  }
});
