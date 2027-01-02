/**
 * #1152: the surveys of the seeds stage overlap (`seedsOverlap.ts`): while one
 * survey is mapped to OpenAlex, the next one's reference list comes from S2.
 *
 * For the same answer per request (URL + attempt number), a whole build with
 * and without the overlap must agree on: lineage.json, every cache file, the
 * OpenAlex gate's counters, every log line (text and order), the exact
 * sequence of S2 requests of the stage, and each survey's exact sequence of
 * OpenAlex requests — under 429 streaks, give-ups, 404s, 5xx, broken bodies
 * and a closing budget gate on either side.
 *
 * No network: every fetch is injected; time is vitest's fake clock.
 */
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAlexGate } from "../../../src/collect/http/openalexGate.js";
import {
  type FetchLike,
  type HttpResponseLike,
  TimeoutError,
} from "../../../src/collect/http/requestWithRetry.js";
import { resetProcessPacerGateForTests } from "../../../src/lineage/shared/pacerClient.js";
import { type BuildThemeLineageDeps, buildThemeLineage } from "../../../src/lineage/theme/build.js";
import { seedsOverlapForRun } from "../../../src/lineage/theme/cli.js";
import {
  CHAIN_MIN_CREDITS,
  OPENALEX_PREFETCH_CONCURRENCY,
  OpenAlexPrefetcher,
} from "../../../src/lineage/theme/openalexPrefetch.js";

const dirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  twins = false;
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function onFakeClock<T>(work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  // One wall clock for both runs (the caches stamp `saved_at` with it).
  const wall = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T00:00:00Z"));
  let settled = false;
  const p = work().finally(() => {
    settled = true;
  });
  p.catch(() => {});
  for (let i = 0; !settled && i < 200_000; i++) await vi.advanceTimersToNextTimerAsync();
  try {
    return await p;
  } finally {
    wall.mockRestore();
    vi.useRealTimers();
  }
}

/** FNV-1a: latency and faults depend on the request only, never on order. */
function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h >>> 0;
}

// ---------------------------------------------------------------------------
// The world: surveys W1..W3 (arXiv id + DOI), methods W1000.. (arXiv DOI).
// Each survey cites 90 methods on S2 (3 mapping pages: 90 arXiv DOIs) and 120
// on OpenAlex (2 batches); neighbouring surveys share a third of them.
// ---------------------------------------------------------------------------

const METHODS = 320;
const sha = (n: number): string => n.toString(16).padStart(40, "a");
const arxivOf = (n: number): string =>
  n < 1000
    ? `2401.0000${n}`
    : `18${String((n % 12) + 1).padStart(2, "0")}.${String(n).padStart(5, "0")}`;
const surveyDoi = (n: number): string => `10.1145/survey.${n}`;
/** #1162: survey 2 is survey 1 under a second record: the same lists. */
let twins = false;
const listOf = (n: number): number => (twins && n === 2 ? 1 : n);
const s2Refs = (n: number): number[] =>
  Array.from({ length: 90 }, (_, i) => 1000 + (listOf(n) - 1) * 60 + i);
const oaRefs = (n: number): number[] =>
  n < 1000
    ? Array.from({ length: 120 }, (_, i) => 1000 + (listOf(n) - 1) * 60 + i)
    : Array.from({ length: n % 5 }, (_, i) => n - 1 - i).filter((m) => m >= 1000);

function work(n: number): Record<string, unknown> {
  const title = n < 1000 ? `A Survey of Gate Theme Methods Part ${n}` : `Gate Theme Method ${n}`;
  const words = `${title} we study the gate theme with new ideas`.toLowerCase().split(" ");
  const abstract: Record<string, number[]> = {};
  words.forEach((w, i) => {
    abstract[w] = [...(abstract[w] ?? []), i];
  });
  return {
    id: `https://openalex.org/W${n}`,
    title,
    display_name: title,
    publication_year: n < 1000 ? 2024 : 2018 + (n % 5),
    cited_by_count: n < 1000 ? 900 - n : 50 + ((n * 37) % 400),
    type: n < 1000 ? "review" : "article",
    doi:
      n < 1000 ? `https://doi.org/${surveyDoi(n)}` : `https://doi.org/10.48550/arxiv.${arxivOf(n)}`,
    authorships: [{ author: { display_name: `Author ${n}` } }],
    abstract_inverted_index: abstract,
    primary_location: {
      source: { display_name: "NeurIPS" },
      landing_page_url: `https://arxiv.org/abs/${arxivOf(n)}`,
    },
    referenced_works: oaRefs(n).map((r) => `https://openalex.org/W${r}`),
    ids: { arxiv_id: arxivOf(n) },
  };
}
const methodExists = (n: number): boolean => n >= 1000 && n < 1000 + METHODS;

function resp(status: number, body: unknown, h: Record<string, string> = {}): HttpResponseLike {
  return { status, headers: new Headers(h), json: async () => structuredClone(body) };
}
const broken: HttpResponseLike = {
  status: 200,
  headers: new Headers(),
  json: async () => {
    throw new SyntaxError("Unexpected token <");
  },
};

/** Which survey an S2 reference-list URL is for (0 = none). */
function surveyOfS2(url: string): number {
  const u = decodeURIComponent(url);
  for (const n of [1, 2, 3]) {
    if (u.includes(`ARXIV:${arxivOf(n)}/`) || u.includes(`DOI:${surveyDoi(n)}/`)) return n;
  }
  return 0;
}

function s2Answer(url: string): HttpResponseLike {
  const u = decodeURIComponent(url);
  if (!u.includes("/references")) return resp(200, { data: [] });
  const survey = surveyOfS2(url);
  const m = /ARXIV:([\d.]+)\//.exec(u);
  const id = survey || Number(m?.[1]?.split(".")[1] ?? Number.NaN);
  if (!survey && !methodExists(id)) return resp(404, {});
  const refs = survey ? s2Refs(survey) : oaRefs(id);
  return resp(200, {
    data: refs.map((r, i) => ({
      isInfluential: i % 9 === 0,
      intents: i % 2 ? ["methodology"] : [],
      contexts: i % 3 === 0 ? [`We build on Gate Theme Method ${r} [${i}] for our model.`] : [],
      citedPaper: {
        paperId: sha(r),
        title: `Gate Theme Method ${r}`,
        year: 2018 + (r % 5),
        venue: "NeurIPS",
        citationCount: 60 + ((r * 37) % 400),
        abstract: `Gate Theme Method ${r}. We study the gate theme.`,
        authors: [{ name: `Author ${r}` }],
        externalIds: { ArXiv: arxivOf(r) },
      },
    })),
  });
}

function openalexAnswer(url: string, surveys: number): HttpResponseLike {
  const u = new URL(url);
  const single = /^\/works\/W(\d+)$/.exec(u.pathname);
  if (single) return resp(200, work(Number(single[1])));
  const filter = u.searchParams.get("filter") ?? "";
  if (u.searchParams.has("search")) {
    const hits = [
      ...Array.from({ length: surveys }, (_, i) => i + 1),
      ...Array.from({ length: 8 }, (_, i) => 1300 + i),
    ];
    return resp(200, { results: hits.map((n) => ({ ...work(n), relevance_score: 100 })) });
  }
  if (filter.startsWith("openalex:")) {
    const ids = filter
      .slice(9)
      .split("|")
      .map((s) => Number(s.slice(1)));
    return resp(200, { results: ids.filter((n) => n < 1000 || methodExists(n)).map(work) });
  }
  if (filter.startsWith("doi:")) {
    const ids = filter
      .slice(4)
      .split("|")
      .map((d) => Number(d.split(".").at(-1)))
      // OpenAlex does not know every tenth one: it keeps its S2 id.
      .filter((n) => methodExists(n) && n % 10 !== 3);
    return resp(200, { results: ids.map(work) });
  }
  return resp(200, { results: [] });
}

type Fault = (url: string, attempt: number) => HttpResponseLike | Error | null;
const isDoiPage = (url: string): boolean => decodeURIComponent(url).includes("filter=doi:");
const clean: Fault = () => null;
const s2Only =
  (f: (survey: number, url: string, attempt: number) => HttpResponseLike | null): Fault =>
  (url, attempt) => {
    const n = url.includes("semanticscholar.org") ? surveyOfS2(url) : 0;
    return n ? f(n, url, attempt) : null;
  };
const openalexOnly =
  (f: Fault): Fault =>
  (url, attempt) =>
    url.includes("api.openalex.org") && !url.includes("search=") ? f(url, attempt) : null;

const FAULTS: Record<string, Fault> = {
  clean,
  "s2 429 streaks": s2Only((n, _u, k) => (k <= n ? resp(429, {}) : null)),
  "s2 gives up on the first survey": s2Only((n) => (n === 1 ? resp(429, {}) : null)),
  "s2 gives up on every survey (breaker)": s2Only(() => resp(429, {})),
  // The walk fetches survey 2 itself (S2 just gave up), in two requests.
  "s2 give-up, then a survey under its second id": s2Only((n, url) =>
    n === 1 ? resp(429, {}) : n === 2 && url.includes("ARXIV") ? resp(404, {}) : null,
  ),
  "s2 does not know the second survey": s2Only((n) => (n === 2 ? resp(404, {}) : null)),
  "s2 403": s2Only((n) => (n === 2 ? resp(403, {}) : null)),
  "s2 broken bodies": s2Only((_n, _u, k) => (k === 1 ? broken : null)),
  "openalex transient": openalexOnly((url, k) => {
    if (k !== 1) return null;
    const h = fnv(url) % 4;
    if (h === 0) return resp(503, {});
    if (h === 1) return resp(429, { error: "slow down" }, { "retry-after": "1" });
    return h === 2 ? new TimeoutError() : null;
  }),
  "openalex mapping fails for good": openalexOnly((url) =>
    isDoiPage(url) && fnv(url) % 3 === 0 ? resp(500, {}) : null,
  ),
  "openalex broken mapping bodies": openalexOnly((url) =>
    isDoiPage(url) && fnv(url) % 3 === 1 ? broken : null,
  ),
  "openalex mapping is not a list": openalexOnly((url) =>
    isDoiPage(url) && fnv(url) % 3 === 2 ? resp(200, { results: null }) : null,
  ),
  "openalex leaves works out and loses a batch": openalexOnly((url) => {
    const u = decodeURIComponent(url);
    if (!u.includes("filter=openalex:")) return null;
    if (fnv(url) % 2 === 0) return resp(500, {});
    return resp(200, { results: [] });
  }),
  // Both warn: S2 about survey 2 while survey 1's mapping is still going on.
  "s2 403 while an earlier mapping fails": (url, k) =>
    s2Only((n) => (n === 2 ? resp(403, {}) : null))(url, k) ??
    openalexOnly((u) => (isDoiPage(u) ? resp(500, {}) : null))(url, k),
  "openalex network errors": openalexOnly((url) =>
    fnv(url) % 3 === 0 ? new TypeError("fetch failed") : null,
  ),
  "both sides": (url, k) =>
    k === 1 && fnv(url) % 2 === 0
      ? url.includes("semanticscholar.org")
        ? surveyOfS2(url)
          ? resp(429, {})
          : null
        : url.includes("search=")
          ? null
          : resp(503, {})
      : null,
};

interface Run {
  lineage: string;
  cache: Record<string, string>;
  gate: string;
  logs: string[];
  /** Requests of the seeds stage in send order. */
  s2: string[];
  openalex: string[];
  /** All requests in send order, to cut the serial run into surveys. */
  all: string[];
  maxS2: number;
  maxOpenalex: number;
  /** Smallest time between two S2 sends of the stage, ms. */
  minS2Gap: number;
  seedsMs: number;
  overlapLine: string | undefined;
  /** OpenAlex list requests of the stage sent after its first 429 answer. */
  listsAfter429: string[];
  cacheDir: string;
}

/** Lines that say how the work was done (waits, hits), not what came out. */
const HOW = /^. (openalex prefetch \[|s2 read-ahead:|s2 time:|s2 429 telemetry:|arxiv html time:)/;

function readTree(dir: string, base = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir).sort()) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) Object.assign(out, readTree(p, `${base}${f}/`));
    else out[base + f] = readFileSync(p, "utf8");
  }
  return out;
}

async function build(
  overlap: boolean,
  opts: {
    fault?: Fault;
    latency?: number;
    surveys?: number;
    credits?: number;
    cacheFrom?: string;
    onWarn?: (m: string) => void;
    /** Ms to keep the clock running after a build that throws. */
    linger?: number;
    /** #1162: every S2 send of the whole build is appended here, among the
     * Pacer calls of `useGlobalPacer`. */
    pacerEvents?: string[];
  } = {},
): Promise<Run> {
  const { fault = clean, latency = 1, surveys = 3 } = opts;
  const docsRoot = tmp("so-docs-");
  const cacheDir = tmp("so-cache-");
  if (opts.cacheFrom) cpSync(opts.cacheFrom, cacheDir, { recursive: true });
  const attempts = new Map<string, number>();
  const logs: string[] = [];
  const s2: string[] = [];
  const openalex: string[] = [];
  const all: string[] = [];
  let inSeeds = true;
  let seedsMs = 0;
  let startedAt = 0;
  const now = { s2: 0, oa: 0 };
  let maxS2 = 0;
  let maxOpenalex = 0;
  let lastS2 = Number.NEGATIVE_INFINITY;
  let minS2Gap = Number.POSITIVE_INFINITY;
  let refused = false;
  const listsAfter429: string[] = [];
  let credits = opts.credits ?? 10_000;
  const raw: FetchLike = async (url) => {
    const k = (attempts.get(url) ?? 0) + 1;
    attempts.set(url, k);
    const side = url.includes("semanticscholar.org") ? "s2" : "oa";
    const list = side === "oa" && !/\/works\/W/.test(url);
    if (side === "s2") opts.pacerEvents?.push(`send ${url}`);
    if (inSeeds) {
      (side === "s2" ? s2 : openalex).push(url);
      all.push(url);
      if (side === "s2") {
        minS2Gap = Math.min(minS2Gap, performance.now() - lastS2);
        lastS2 = performance.now();
      }
    }
    now[side] += 1;
    if (inSeeds) {
      maxS2 = Math.max(maxS2, now.s2);
      maxOpenalex = Math.max(maxOpenalex, now.oa);
    }
    if (list && inSeeds && refused) listsAfter429.push(url);
    if (list) credits -= 1;
    const left = Math.max(0, credits);
    try {
      await sleep(200 + (fnv(`${latency}#${k}#${url}`) % 1_300));
      const f = fault(url, k);
      if (f instanceof Error) throw f;
      if (f?.status === 429 && side === "oa") refused = true;
      if (f !== null) return f;
      if (side === "s2") return s2Answer(url);
      const r = openalexAnswer(url, surveys);
      return { ...r, headers: new Headers({ "x-ratelimit-remaining": String(left) }) };
    } finally {
      now[side] -= 1;
    }
  };
  const warn = (m: string): void => {
    if (m.startsWith("seeds: picked")) {
      inSeeds = false;
      seedsMs = performance.now() - startedAt;
    }
    logs.push(`W ${m}`);
    opts.onWarn?.(m);
  };
  const gate = new OpenAlexGate({ apiKey: "k", logger: { warn: (m) => logs.push(`G ${m}`) } });
  const pf = new OpenAlexPrefetcher(raw);
  const fetchImpl = gate.wrap(pf.fetchImpl);
  pf.attachGate(gate);
  const path = await onFakeClock(async () => {
    startedAt = performance.now();
    const deps: BuildThemeLineageDeps = {
      fetchImpl,
      openalexPrefetch: pf,
      seedsOverlap: overlap,
      cacheDir,
      sleep,
      monotonicNow: () => performance.now(),
      wallClockNow: () => new Date("2026-12-01T00:00:00Z"),
      docsRoot,
      identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
      githubCachePath: join(cacheDir, "github_stars.json"),
      logger: { info: (m: string) => void logs.push(`I ${m}`), warn },
      buildProvider: () => {
        throw new Error("no LLM in this test");
      },
      s2Citations: {
        cachePath: join(cacheDir, "s2_references.json"),
        apiKey: "k",
        readAhead: true,
      },
    };
    try {
      return await buildThemeLineage(
        {
          theme: "Gate Theme",
          depth: 1,
          seedsCount: 4,
          width: 4,
          sinceYear: null,
          primarySource: "openalex",
          lineageLlm: "off" as const,
          allowIncomplete: true,
        },
        deps,
      );
    } catch (exc) {
      if (opts.linger === undefined) throw exc;
      const sent = all.length;
      await sleep(opts.linger);
      return `threw:${String(exc)}|${all.length - sent}`;
    }
  });
  return {
    lineage: existsSync(path) ? readFileSync(path, "utf8") : path,
    cache: readTree(cacheDir),
    gate: gate.summary(),
    logs: logs
      .filter((m) => !HOW.test(m))
      .map((m) => m.replaceAll(docsRoot, "<docs>").replaceAll(cacheDir, "<cache>")),
    s2,
    openalex,
    all,
    maxS2,
    maxOpenalex,
    minS2Gap,
    seedsMs,
    overlapLine: logs.find((m) => m.includes("openalex prefetch [seeds]")),
    listsAfter429,
    cacheDir,
  };
}

/** #1162: the build takes the process's global Pacer from the env, as in
 * production (`processPacerGate`). The background lane reserves, waits and
 * commits; this in-memory ledger hands out slots 1600 ms apart. */
function useGlobalPacer(events: string[]): void {
  let n = 0;
  let last = Number.NEGATIVE_INFINITY;
  vi.stubEnv("PAPERPILOT_PACER_URL", "https://pacer.example.workers.dev");
  vi.stubEnv("PAPERPILOT_PACER_TOKEN", "test-only");
  vi.stubEnv("PAPERPILOT_PACER_LANE", "background");
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const op = url.split("/").at(-1);
    const body = JSON.parse(init.body) as { resource?: string; reservationId?: string };
    let answer: Record<string, unknown> = { sendWithinMs: 300 };
    if (op === "reserve") {
      const id = `r${++n}`;
      const now = performance.now();
      // Never due at once: a `waitMs: 0` slot is sent without a commit.
      last = Math.max(now + 1, last + 1_600);
      events.push(`reserve ${body.resource} ${id}`);
      answer = { reservationId: id, waitMs: last - now, notBefore: last, intervalMs: 1_600 };
    } else {
      events.push(`${op} ${body.reservationId}`);
    }
    await sleep(50);
    return new Response(JSON.stringify(answer));
  });
  // The per-slot trace lines are noise here.
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  vi.spyOn(console, "warn").mockImplementation((m) => void events.push(`warn ${m}`));
  resetProcessPacerGateForTests();
}

/** The serial run's OpenAlex requests, cut at each survey's S2 requests. */
function perSurvey(off: Run): string[][] {
  const out: string[][] = [];
  let survey = 0;
  for (const url of off.all) {
    if (!url.includes("semanticscholar.org")) {
      if (survey) out.at(-1)?.push(url);
      continue;
    }
    const n = surveyOfS2(url);
    if (n && n !== survey) {
      survey = n;
      out.push([]);
    }
  }
  return out;
}

/** `sameSpend: false`: both gates' counters, but not OpenAlex's own count of
 * the credits left (requests nobody read were paid for too). */
function expectSameOutcome(on: Run, off: Run, sameSpend = true): void {
  expect(on.lineage).toBe(off.lineage);
  expect(on.cache).toEqual(off.cache);
  const gate = (r: Run): string => (sameSpend ? r.gate : r.gate.replace(/remaining=\d+/, ""));
  expect(gate(on)).toBe(gate(off));
  expect(on.logs).toEqual(off.logs);
}

function expectSameRequests(on: Run, off: Run): void {
  expect(on.s2).toEqual(off.s2); // the same requests in the same order
  expect([...on.openalex].sort()).toEqual([...off.openalex].sort());
  // Surveys share papers, not pages: a URL belongs to one survey.
  for (const urls of perSurvey(off)) {
    const mine = new Set(urls);
    expect(on.openalex.filter((u) => mine.has(u))).toEqual(urls);
  }
}

describe("seeds overlap (#1152): same answers, same build", () => {
  for (const [name, fault] of Object.entries(FAULTS)) {
    it(name, async () => {
      for (const latency of [1, 2, 3]) {
        const off = await build(false, { fault, latency });
        const on = await build(true, { fault, latency });
        expectSameOutcome(on, off);
        expectSameRequests(on, off);
        expect(off.overlapLine).toBeUndefined();
        expect(on.overlapLine).toMatch(/ wasted=0 /);
        // S2: still one request at a time, with the key's spacing.
        expect(on.maxS2).toBe(1);
        expect(on.minS2Gap).toBeGreaterThanOrEqual(Math.min(off.minS2Gap, 1_250));
        expect(off.maxOpenalex).toBe(1);
        expect(on.maxOpenalex).toBeLessThanOrEqual(OPENALEX_PREFETCH_CONCURRENCY);
        // An S2 429 must not stop the OpenAlex side (half of them are 429s).
        if (name === "s2 429 streaks") {
          expect(on.overlapLine).toMatch(/ used=1[0-9] /);
          expect(on.seedsMs).toBeLessThan(off.seedsMs);
        }
        if (name === "clean") {
          const lineage = JSON.parse(off.lineage) as { nodes: unknown[]; edges: unknown[] };
          expect(lineage.nodes.length).toBeGreaterThan(5);
          expect(lineage.edges.length).toBeGreaterThan(5);
          expect(off.logs.some((m) => /cited by 3 survey\(s\): canonical:/.test(m))).toBe(true);
          expect(perSurvey(off).map((u) => u.length)).toEqual([6, 6, 6]);
          expect(on.maxOpenalex).toBeGreaterThan(1);
          expect(on.seedsMs).toBeLessThan(off.seedsMs * 0.7);
        }
      }
    }, 120_000);
  }

  it("through the global Pacer: one reservation per S2 send, in the serial order", async () => {
    try {
      for (const fault of [clean, FAULTS["s2 429 streaks"] as Fault]) {
        const serial: string[] = [];
        useGlobalPacer(serial);
        await build(false, { fault, pacerEvents: serial });
        const events: string[] = [];
        useGlobalPacer(events);
        const on = await build(true, { fault, pacerEvents: events });
        expect(on.overlapLine).toMatch(/ wasted=0 /);
        const sends = events.filter((e) => e.startsWith("send "));
        expect(sends.length).toBeGreaterThan(3);
        expect(sends).toEqual(serial.filter((e) => e.startsWith("send ")));
        // Reservation i is claimed and then spent on send i: none skipped,
        // none doubled, none left over.
        const paced = sends.flatMap((send, i) => [
          `reserve s2 r${i + 1}`,
          `commit r${i + 1}`,
          send,
        ]);
        expect(serial).toEqual(paced);
        expect(events).toEqual(paced);
      }
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      resetProcessPacerGateForTests();
    }
  }, 60_000);

  it("one survey or none: nothing is sent for surveys that are not there", async () => {
    for (const surveys of [0, 1, 2]) {
      const off = await build(false, { surveys });
      const on = await build(true, { surveys });
      expectSameOutcome(on, off);
      expectSameRequests(on, off);
      expect(new Set(on.s2.map(surveyOfS2)).size).toBe(surveys);
    }
  }, 60_000);

  it("two surveys with the same lists: no page is sent twice (#1162)", async () => {
    twins = true;
    let read = 0;
    for (const latency of [1, 2, 3, 4, 5, 6]) {
      const off = await build(false, { latency });
      const on = await build(true, { latency });
      expectSameOutcome(on, off);
      expect(on.s2).toEqual(off.s2);
      expect(new Set(off.openalex).size).toBe(off.openalex.length);
      // A page the walk was waiting for used to go out again for survey 2.
      expect([...on.openalex].sort()).toEqual([...off.openalex].sort());
      expect(on.overlapLine).toMatch(/ wasted=0 /);
      read += Number(/ used=(\d+) /.exec(on.overlapLine ?? "")?.[1]);
    }
    expect(read).toBeGreaterThan(0);
  }, 60_000);

  it("cached lists ask S2 for nothing, and a partly warm cache keeps the order", async () => {
    const cold = await build(false);
    const warm = tmp("so-warm-");
    cpSync(cold.cacheDir, warm, { recursive: true });
    const again = {
      off: await build(false, { cacheFrom: warm }),
      on: await build(true, { cacheFrom: warm }),
    };
    expectSameOutcome(again.on, again.off);
    expectSameRequests(again.on, again.off);
    expect(again.on.s2).toEqual([]);
    // Survey 2's seed list is gone, but S2's pair cache still knows the paper;
    // survey 3's OpenAlex list is gone too.
    for (const f of readdirSync(warm)) {
      if (/^s2seedrefs_references_openalex_W[23]\.json$/.test(f)) rmSync(join(warm, f));
      if (f === "references_openalex:W3.json") rmSync(join(warm, f));
    }
    const part = {
      off: await build(false, { cacheFrom: warm }),
      on: await build(true, { cacheFrom: warm }),
    };
    expectSameOutcome(part.on, part.off);
    expectSameRequests(part.on, part.off);
    expect(part.on.s2.map(surveyOfS2)).toEqual([2, 3]);
    expect(part.on.overlapLine).toMatch(/ wasted=0 /);
  }, 60_000);

  it("little budget left: no reading ahead, so the same requests get the last credits", async () => {
    for (const credits of [CHAIN_MIN_CREDITS, 12, 5]) {
      const off = await build(false, { credits });
      const on = await build(true, { credits });
      expectSameOutcome(on, off);
      expect(on.openalex).toEqual(off.openalex);
      if (credits < 18) expect(on.gate).toMatch(/breaker=open/);
    }
  }, 60_000);

  it("a budget refusal nobody could foresee: same result, and no list is sent after it", async () => {
    // A mapping page of survey 1 (the walk is there) or of survey 2 (read
    // ahead: the walk hears of it later) is refused, with and without header.
    const pages = perSurvey(await build(false));
    let unread = 0;
    const headerSets: Record<string, string>[] = [{ "x-ratelimit-remaining": "0" }, {}];
    for (const [headers, second] of headerSets.flatMap((h) =>
      [pages[0]?.[1], pages[1]?.[0]].map((u) => [h, u] as const),
    )) {
      const fault = openalexOnly((url) =>
        url === second ? resp(429, { error: "daily budget exhausted" }, headers) : null,
      );
      for (const latency of [1, 2, 3]) {
        const off = await build(false, { fault, latency });
        const on = await build(true, { fault, latency });
        expectSameOutcome(on, off, false);
        expect(on.s2).toEqual(off.s2);
        const extra = [...on.openalex];
        for (const u of off.openalex) extra.splice(extra.indexOf(u), 1);
        // Counted: the other surveys' pages sent before the refusal was known.
        expect(extra.length).toBe(Number(/ wasted=(\d+) /.exec(on.overlapLine ?? "")?.[1]));
        unread += extra.length;
        // After it, only what the serial run sends too.
        expect(on.listsAfter429.filter((u) => !off.openalex.includes(u))).toEqual([]);
        expect(off.gate).toMatch(/breaker=open/);
      }
    }
    expect(unread).toBeGreaterThan(0); // the case does occur
  }, 60_000);

  it("a build that throws between surveys leaves no work and no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const note = (e: unknown): void => void unhandled.push(e);
    process.on("unhandledRejection", note);
    try {
      // The logger throws on survey 1's failed mapping; surveys 2 and 3 are
      // in long 429 back-offs by then.
      const fault: Fault = (url, k) =>
        isDoiPage(url) ? resp(500, {}) : s2Only((n) => (n > 1 ? resp(429, {}) : null))(url, k);
      const on = await build(true, {
        fault,
        linger: 300_000,
        onWarn: (m) => {
          if (m.includes("openalex DOI lookup failed")) throw new Error("boom");
        },
      });
      expect(on.lineage).toBe("threw:Error: boom|0");
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", note);
    }
  }, 60_000);
});

describe("seedsOverlapForRun (CLI wiring)", () => {
  it("is on by default, off with the switch, without the read-ahead and offline", () => {
    expect(seedsOverlapForRun({})).toBe(true);
    for (const v of ["off", "0", "false", "no", " OFF "]) {
      expect(seedsOverlapForRun({ PAPERPILOT_SEEDS_OVERLAP: v })).toBe(false);
    }
    expect(seedsOverlapForRun({ PAPERPILOT_S2_READAHEAD: "off" })).toBe(false);
    expect(seedsOverlapForRun({ PAPERPILOT_OFFLINE_REPLAY: "/tmp/x" })).toBe(false);
    expect(seedsOverlapForRun({ PAPERPILOT_OFFLINE_CAPTURE: "/tmp/x" })).toBe(false);
  });
});
