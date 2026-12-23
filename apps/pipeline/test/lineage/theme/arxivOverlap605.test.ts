/**
 * #605: the arXiv HTML seed prefetch and the shared arxiv.org pacer.
 *
 *  1. Politeness: whatever runs concurrently (demand path, prefetch, a
 *     second source, a second process), two arxiv.org requests never start
 *     less than 15 s apart and never overlap.
 *  2. Same output: for the same inputs (same answer per URL), the lineage
 *     (nodes / edges / rationales / provenance), the arXiv HTML cache file
 *     and every decision-relevant counter are byte-identical with and
 *     without the prefetch, under any request latency.
 *  3. The prefetch moves the seed pages into the time the topic gate and
 *     the S2 lookups take (virtual time), so the build finishes earlier.
 *
 * No network: every fetch is injected; time is vitest's fake clock.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import {
  ARXIV_CRAWL_DELAY_MS,
  ArxivHtmlContextSource,
  type ArxivHtmlStats,
  type FetchTextLike,
  type HtmlContextResult,
} from "../../../src/lineage/theme/arxivHtmlSource.js";
import {
  ArxivPacer,
  PRIORITY_DEMAND,
  PRIORITY_PREFETCH,
} from "../../../src/lineage/theme/arxivPacer.js";
import { type BuildThemeLineageDeps, buildThemeLineage } from "../../../src/lineage/theme/build.js";
import { optInEvidenceDeps } from "../../../src/lineage/theme/cli.js";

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
  for (let i = 0; !settled && i < 100_000; i++) await vi.advanceTimersToNextTimerAsync();
  const value = await p;
  const elapsedMs = Date.now() - t0;
  vi.useRealTimers();
  return { value, elapsedMs };
}

const fakeSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Deterministic pseudo-random latencies (no Math.random: reproducible). */
function lcg(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

/** Records request windows and checks the spacing / one-at-a-time rule. */
function requestLog() {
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
          ARXIV_CRAWL_DELAY_MS,
        );
      }
      expect(maxInFlight).toBeLessThanOrEqual(1);
    },
  };
}

// ---------------------------------------------------------------------------
// LaTeXML-shaped pages
// ---------------------------------------------------------------------------

interface Bib {
  key: string;
  text: string;
}
function latexmlPage(arxivId: string, sentences: string[], bibs: Bib[]): string {
  const body = sentences
    .map((s) => `<div class="ltx_para"><p class="ltx_p">${s}</p></div>`)
    .join("\n");
  const items = bibs
    .map(
      (b) =>
        `<li id="${b.key}" class="ltx_bibitem"><span class="ltx_bibblock">${b.text}</span></li>`,
    )
    .join("\n");
  return `<!DOCTYPE html><html><head><title>p</title></head><body>
<header class="ltx_page_header">arXiv:${arxivId}v2 [cs.LG]</header>
<article class="ltx_document">
<section id="S1" class="ltx_section"><h2 class="ltx_title">1 Introduction</h2>
${body}
</section>
<section id="bib" class="ltx_bibliography"><h2 class="ltx_title">References</h2><ul class="ltx_biblist">
${items}
</ul></section></article></body></html>`;
}
const cite = (key: string, label: string) =>
  `<cite class="ltx_cite ltx_citemacro_citep">(<a href="#${key}" class="ltx_ref">${label}</a>)</cite>`;

// ---------------------------------------------------------------------------
// 1. the pacer
// ---------------------------------------------------------------------------

describe("ArxivPacer (#605): 15 s between any two arxiv.org requests", () => {
  it("holds under concurrent demand + prefetch callers with random request latency", async () => {
    const log = requestLog();
    const rnd = lcg(7);
    const { value } = await onFakeClock(async () => {
      const pacer = new ArxivPacer({
        sleep: fakeSleep,
        clock: () => Date.now(),
        delayMs: ARXIV_CRAWL_DELAY_MS,
      });
      const req = async (tag: string) => {
        log.begin();
        await fakeSleep(Math.floor(rnd() * 25_000)); // 0-25 s, sometimes > the delay
        log.end();
        return tag;
      };
      const jobs: Promise<unknown>[] = [];
      for (let i = 0; i < 6; i++) jobs.push(pacer.schedule(() => req(`p${i}`)).promise);
      for (let i = 0; i < 6; i++) {
        await fakeSleep(Math.floor(rnd() * 20_000));
        jobs.push(pacer.run(() => req(`d${i}`), PRIORITY_DEMAND));
      }
      return Promise.all(jobs);
    });
    expect(value).toHaveLength(12);
    expect(log.starts).toHaveLength(12);
    log.assertPolite();
  });

  it("serves a demand before queued prefetches; a waiting prefetch yields its slot", async () => {
    const order: string[] = [];
    await onFakeClock(async () => {
      const pacer = new ArxivPacer({ sleep: fakeSleep, clock: () => Date.now(), delayMs: 15_000 });
      const req = (tag: string) => async () => {
        order.push(tag);
        return tag;
      };
      const pre = [0, 1, 2, 3].map((i) => pacer.schedule(req(`p${i}`), PRIORITY_PREFETCH));
      await fakeSleep(5_000); // p0 has started; p1 is waiting out the delay
      const demand = pacer.run(req("d"), PRIORITY_DEMAND);
      pre[3]?.cancel();
      await Promise.all([demand, ...pre.map((t) => t.promise)]);
      expect(pre[3]?.state()).toBe("cancelled");
    });
    expect(order).toEqual(["p0", "d", "p1", "p2"]);
  });

  it("keeps the spacing across sources sharing the pacer and across processes (stamp file)", async () => {
    const log = requestLog();
    const stampPath = join(tmp("arxiv-stamp-"), "stamp");
    await onFakeClock(async () => {
      const shared = new ArxivPacer({
        sleep: fakeSleep,
        clock: () => Date.now(),
        delayMs: 15_000,
        stampPath,
      });
      const fetchText: FetchTextLike = async () => {
        log.begin();
        await fakeSleep(1_000);
        log.end();
        return { status: 404, text: async () => "" };
      };
      const mk = (pacer: ArxivPacer) =>
        new ArxivHtmlContextSource(null, { fetchText, sleep: fakeSleep, pacer });
      // Two builds of one process (the auto-expand retry) ...
      const a = mk(shared);
      const b = mk(shared);
      await Promise.all([
        a.contexts("2101.00001", { paperId: "x:1", title: "One" }),
        b.contexts("2101.00002", { paperId: "x:1", title: "One" }),
        (async () => {
          a.prefetch(["2101.00003", "2101.00004"]);
        })(),
      ]);
      await a.contexts("2101.00003", { paperId: "x:1", title: "One" });
      // ... and two processes one after the other (fresh pacers, one stamp).
      const p1 = new ArxivPacer({
        sleep: fakeSleep,
        clock: () => Date.now(),
        delayMs: 15_000,
        stampPath,
      });
      await mk(p1).contexts("2101.00005", { paperId: "x:1", title: "One" });
      const p2 = new ArxivPacer({
        sleep: fakeSleep,
        clock: () => Date.now(),
        delayMs: 15_000,
        stampPath,
      });
      await mk(p2).contexts("2101.00006", { paperId: "x:1", title: "One" });
      a.stopPrefetch();
    });
    expect(log.starts.length).toBeGreaterThanOrEqual(5);
    log.assertPolite();
  });
});

// ---------------------------------------------------------------------------
// 2. the source: prefetch is invisible to every decision
// ---------------------------------------------------------------------------

const CITED_A = {
  paperId: "openalex:WA",
  title: "Alpha Networks for Gate Modelling",
  authors: ["Ann Alpha"],
  year: 2018,
};
const CITED_B = {
  paperId: "openalex:WB",
  title: "Beta Methods in Gate Learning",
  authors: ["Ben Beta"],
  year: 2019,
};
const BIBS: Bib[] = [
  { key: "bib.bib1", text: "Ann Alpha. Alpha networks for gate modelling. In ICML, 2018." },
  { key: "bib.bib2", text: "Ben Beta. Beta methods in gate learning. In NeurIPS, 2019." },
];
const STRONG = latexmlPage(
  "2301.00001",
  [
    `Our model builds on Alpha networks ${cite("bib.bib1", "Alpha, 2018")}, which introduced gates.`,
    `We compare against Beta ${cite("bib.bib2", "Beta, 2019")}.`,
  ],
  BIBS,
);
const PLAIN = latexmlPage(
  "2301.00002",
  [`Gates were studied before ${cite("bib.bib1", "Alpha, 2018")}.`],
  BIBS,
);
const NO_BIB = latexmlPage("2301.00003", ["No bibliography here."], []);

/** Per-URL answers: a page, a status, or a thrown error. */
const PAGES: Record<string, string | number | Error> = {
  "2301.00001": STRONG,
  "2301.00002": PLAIN,
  "2301.00003": NO_BIB,
  "2301.00004": 404,
  "2301.00005": new Error("socket hang up"),
  "2301.00006": STRONG,
  "2301.00007": PLAIN,
  "2301.00008": STRONG,
  "2301.00009": 410,
};

/** The demand sequence the "BFS" asks, in order (repeats included). */
const DEMANDS: Array<[string, typeof CITED_A]> = [
  ["2301.00001", CITED_A],
  ["2301.00001", CITED_B],
  ["2301.00002", CITED_A],
  ["2301.00003", CITED_A],
  ["2301.00004", CITED_B],
  ["2301.00005", CITED_A],
  ["2301.00006", CITED_B],
  ["2301.00002", CITED_B],
  ["2301.00007", CITED_A],
  ["2301.00008", CITED_A],
  ["2301.00009", CITED_A],
  ["2301.00001", CITED_A],
];

interface SourceRun {
  results: HtmlContextResult[];
  stats: ArxivHtmlStats;
  cache: string;
  requested: string[];
}

async function runSource(opts: {
  prefetch: string[] | null;
  latencySeed: number;
  maxFetches?: number;
  priorityIds?: Set<string>;
  pages?: Record<string, string | number | Error>;
}): Promise<SourceRun> {
  const pages = opts.pages ?? PAGES;
  const dir = tmp("arxiv-605-src-");
  const cachePath = join(dir, "arxiv_html_contexts.json");
  const rnd = lcg(opts.latencySeed);
  const log = requestLog();
  const requested: string[] = [];
  const { value } = await onFakeClock(async () => {
    const fetchText: FetchTextLike = async (url) => {
      const id = url.replace("https://arxiv.org/html/", "");
      requested.push(id);
      log.begin();
      await fakeSleep(Math.floor(rnd() * 20_000));
      log.end();
      const p = pages[id];
      if (p instanceof Error) throw p;
      return typeof p === "string"
        ? { status: 200, text: async () => p }
        : { status: p ?? 404, text: async () => "" };
    };
    const src = new ArxivHtmlContextSource(cachePath, {
      fetchText,
      sleep: fakeSleep,
      monotonicNow: () => Date.now(),
      // Fixed wall clock: `fetched_at` must not depend on when a page came.
      now: () => new Date("2026-12-01T00:00:00Z"),
      maxFetches: opts.maxFetches,
      priorityIds: opts.priorityIds,
    });
    if (opts.prefetch !== null) src.prefetch(opts.prefetch);
    const results: HtmlContextResult[] = [];
    for (const [i, [id, cited]] of DEMANDS.entries()) {
      // The "BFS" does other work between pairs (S2 / OpenAlex / gate).
      await fakeSleep(Math.floor(rnd() * 30_000));
      results.push(await src.contexts(id, cited));
      if (i === 6) src.stopPrefetch();
    }
    src.flush();
    return { results, stats: { ...src.stats } };
  });
  log.assertPolite();
  return {
    results: value.results,
    stats: value.stats,
    cache: existsSync(cachePath) ? readFileSync(cachePath, "utf8") : "",
    requested,
  };
}

/** The counters a decision can depend on (prefetch telemetry excluded). */
function decisionStats(s: ArxivHtmlStats) {
  const { prefetched: _p, prefetchUsed: _u, ...rest } = s;
  return rest;
}

describe("ArxivHtmlContextSource.prefetch (#605): same answers, same cache, same budget", () => {
  const variants: Array<{ name: string; prefetch: string[] }> = [
    { name: "the first demanded pages, in demand order", prefetch: ["2301.00001", "2301.00002"] },
    {
      name: "out of order, with a page never demanded and a failing one",
      prefetch: ["2301.00006", "2399.99999", "2301.00005", "2301.00001", "2301.00004"],
    },
    { name: "every page", prefetch: Object.keys(PAGES) },
  ];
  for (const budget of [undefined, 4]) {
    for (const v of variants) {
      it(`${v.name} (budget ${budget ?? "default"})`, async () => {
        for (const latencySeed of [1, 2, 3]) {
          const base = await runSource({ prefetch: null, latencySeed, maxFetches: budget });
          const pre = await runSource({ prefetch: v.prefetch, latencySeed, maxFetches: budget });
          expect(pre.results).toEqual(base.results);
          expect(pre.cache).toBe(base.cache);
          expect(decisionStats(pre.stats)).toEqual(decisionStats(base.stats));
          expect(pre.stats.prefetched).toBeGreaterThan(0);
        }
      });
    }
  }

  it("keeps the #527 reservation (priority ids) identical", async () => {
    const priorityIds = new Set(["2301.00008"]);
    const base = await runSource({ prefetch: null, latencySeed: 4, maxFetches: 4, priorityIds });
    const pre = await runSource({
      prefetch: ["2301.00002", "2301.00008", "2301.00003"],
      latencySeed: 4,
      maxFetches: 4,
      priorityIds,
    });
    expect(pre.results).toEqual(base.results);
    expect(pre.cache).toBe(base.cache);
    expect(decisionStats(pre.stats)).toEqual(decisionStats(base.stats));
  });

  it("a refused prefetch (429) stops every later arxiv.org request of the run", async () => {
    const pages = { ...PAGES, "2301.00002": 429 };
    const pre = await runSource({ prefetch: ["2301.00002"], latencySeed: 5, pages });
    expect(pre.requested).toEqual(["2301.00002"]);
    expect(pre.stats.blocked).toBe(true);
    expect(pre.results.every((r) => r.kind === "none")).toBe(true);
  });

  it("a page with a fresh cache entry is not prefetched", async () => {
    const first = await runSource({ prefetch: null, latencySeed: 6 });
    expect(first.requested.length).toBeGreaterThan(0);
    const dir = tmp("arxiv-605-fresh-");
    const cachePath = join(dir, "arxiv_html_contexts.json");
    writeFileSync(cachePath, first.cache);
    const requested: string[] = [];
    const src = new ArxivHtmlContextSource(cachePath, {
      fetchText: async (url) => {
        requested.push(url);
        return { status: 404, text: async () => "" };
      },
      sleep: async () => {},
      now: () => new Date("2026-12-02T00:00:00Z"),
    });
    expect(src.prefetch(["2301.00001", "2301.00004"])).toBe(0);
    expect(requested).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. the build: byte-identical lineage, earlier finish
// ---------------------------------------------------------------------------

function jsonResp(status: number, body: unknown): HttpResponseLike {
  return { status, headers: new Headers(), json: async () => body } as HttpResponseLike;
}

const THEME = "Gate Theme";
const AUTHORS: Record<string, string> = {
  "Gate Theme Foundations Revisited": "Ada Lovelace",
  "A Gate Theme Benchmark Study": "Alan Turing",
};
function s2Paper(pid: string, title: string, year: number, cites: number, arxivId: string) {
  return {
    paperId: pid,
    title,
    year,
    venue: "NeurIPS",
    citationCount: cites,
    abstract: `${title}. We study the gate theme in depth with new methods and results.`,
    authors: [{ name: AUTHORS[title] ?? "Author Z" }],
    externalIds: { ArXiv: arxivId },
  };
}
/** S2-style 40-hex paper ids (the S2 expansion keeps only those). */
const sha = (n: number) => n.toString(16).padStart(40, "a");
const SEEDS = [
  s2Paper(sha(1), "Gate Theme Seed One", 2021, 300, "2301.00011"),
  s2Paper(sha(2), "Gate Theme Seed Two", 2022, 200, "2301.00012"),
  s2Paper(sha(3), "Gate Theme Seed Three", 2022, 150, "2301.00013"),
];
const PARENTS = [
  s2Paper(sha(4), "Gate Theme Foundations Revisited", 2018, 120, "1801.00001"),
  s2Paper(sha(5), "A Gate Theme Benchmark Study", 2018, 400, "1801.00002"),
];
const PARENT_BIBS: Bib[] = [
  { key: "bib.bib1", text: "Ada Lovelace. Gate theme foundations revisited. In ICML, 2018." },
  { key: "bib.bib2", text: "Alan Turing. A gate theme benchmark study. In NeurIPS, 2018." },
];
/** seed1: a strong cue for par1; seed2: plain mentions; seed3: no HTML. */
const BUILD_PAGES: Record<string, string | number> = {
  "2301.00011": latexmlPage(
    "2301.00011",
    [
      `Our method builds on Lovelace et&nbsp;al. ${cite("bib.bib1", "2018")}, which introduced the gate.`,
      `We evaluate on the benchmark of Turing ${cite("bib.bib2", "2018")}.`,
    ],
    PARENT_BIBS,
  ),
  "2301.00012": latexmlPage(
    "2301.00012",
    [
      `Gates appeared in prior work ${cite("bib.bib1", "Lovelace, 2018")} and ${cite("bib.bib2", "Turing, 2018")}.`,
    ],
    PARENT_BIBS,
  ),
  "2301.00013": 404,
};

interface BuildRun {
  lineage: string;
  arxivCache: string;
  arxivSummary: string;
  elapsedMs: number;
  arxivStarts: number[];
}

async function runBuild(prefetchSeeds: boolean, latencySeed: number): Promise<BuildRun> {
  const docsRoot = tmp("arxiv-605-docs-");
  const cacheDir = tmp("arxiv-605-cache-");
  const rnd = lcg(latencySeed);
  const log = requestLog();
  const infos: string[] = [];
  const { value, elapsedMs } = await onFakeClock(async () => {
    const deps: BuildThemeLineageDeps = {
      fetchImpl: async (url) => {
        // Every S2 / search call takes 2-6 s: the topic gate and the S2
        // lookups are the "other work" the prefetch overlaps with.
        await fakeSleep(2_000 + Math.floor(rnd() * 4_000));
        const seed = SEEDS.find(
          (s) => url.includes(s.paperId) || url.includes(s.externalIds.ArXiv),
        );
        if (url.includes("/references")) {
          if (seed === undefined) return jsonResp(200, { data: [] });
          return jsonResp(200, {
            data: PARENTS.map((p) => ({
              citedPaper: p,
              isInfluential: false,
              intents: [],
              contexts: [],
            })),
          });
        }
        if (url.includes("/citations")) return jsonResp(200, { data: [] });
        return jsonResp(200, { data: SEEDS, results: [] });
      },
      cacheDir,
      sleep: fakeSleep,
      monotonicNow: () => Date.now(),
      wallClockNow: () => new Date("2026-12-01T00:00:00Z"),
      docsRoot,
      identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
      githubCachePath: join(cacheDir, "github_stars.json"),
      logger: {
        info: (m: string) => infos.push(m),
        warn: (m: string) => infos.push(`W ${m}`),
      },
      buildProvider: () => {
        throw new Error("no LLM in this test");
      },
      s2Citations: { cachePath: join(cacheDir, "s2_references.json") },
      arxivHtml: {
        cachePath: join(cacheDir, "arxiv_html_contexts.json"),
        fetchText: async (url) => {
          log.begin();
          await fakeSleep(500 + Math.floor(rnd() * 3_000));
          log.end();
          const p = BUILD_PAGES[url.replace("https://arxiv.org/html/", "")];
          return typeof p === "string"
            ? { status: 200, text: async () => p }
            : { status: p ?? 404, text: async () => "" };
        },
        prefetchSeeds,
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
    arxivCache: readFileSync(join(cacheDir, "arxiv_html_contexts.json"), "utf8"),
    arxivSummary: infos.find((m) => m.startsWith("arxiv html summary")) ?? "",
    elapsedMs,
    arxivStarts: log.starts,
  };
}

describe("buildThemeLineage with the seed prefetch (#605)", () => {
  it("writes a byte-identical lineage and arXiv cache, and finishes earlier", async () => {
    for (const latencySeed of [11, 12, 13]) {
      const off = await runBuild(false, latencySeed);
      const on = await runBuild(true, latencySeed);
      // The fixture exercises the source: pages were read and one strong
      // edge rests on arXiv HTML.
      expect(off.arxivStarts.length).toBeGreaterThanOrEqual(2);
      expect(off.lineage).toContain("arxiv_html");
      expect(on.lineage).toBe(off.lineage);
      expect(on.arxivCache).toBe(off.arxivCache);
      expect(on.arxivSummary.replace(/, prefetched=.*$/, "")).toBe(off.arxivSummary);
      expect(on.arxivSummary).toMatch(/prefetched=\d+ \(used \d+\)/);
      expect(on.elapsedMs).toBeLessThan(off.elapsedMs);
    }
  });
});

describe("theme CLI wiring (#605)", () => {
  it("shares one process pacer and prefetches unless PAPERPILOT_ARXIV_HTML_PREFETCH=off", () => {
    const a = optInEvidenceDeps({ PAPERPILOT_ARXIV_HTML: "on" }, "/tmp/c", null, () => {});
    const b = optInEvidenceDeps({ PAPERPILOT_ARXIV_HTML: "on" }, "/tmp/c", null, () => {});
    expect(a.arxivHtml?.pacer).toBeDefined();
    expect(a.arxivHtml?.pacer).toBe(b.arxivHtml?.pacer);
    expect(a.arxivHtml?.pacer?.delayMs).toBe(ARXIV_CRAWL_DELAY_MS);
    expect(a.arxivHtml?.prefetchSeeds).toBe(true);
    const off = optInEvidenceDeps(
      { PAPERPILOT_ARXIV_HTML: "on", PAPERPILOT_ARXIV_HTML_PREFETCH: "off" },
      "/tmp/c",
      null,
      () => {},
    );
    expect(off.arxivHtml?.prefetchSeeds).toBe(false);
  });

  it("#854: no seed prefetch in an offline capture or replay (timing must not pick the requests)", () => {
    for (const offline of ["PAPERPILOT_OFFLINE_CAPTURE", "PAPERPILOT_OFFLINE_REPLAY"]) {
      const d = optInEvidenceDeps(
        { PAPERPILOT_ARXIV_HTML: "on", [offline]: "/tmp/snap" },
        "/tmp/c",
        null,
        () => {},
      );
      expect(d.arxivHtml?.prefetchSeeds).toBe(false);
    }
    // An empty value is not an offline run.
    const blank = optInEvidenceDeps(
      { PAPERPILOT_ARXIV_HTML: "on", PAPERPILOT_OFFLINE_REPLAY: " " },
      "/tmp/c",
      null,
      () => {},
    );
    expect(blank.arxivHtml?.prefetchSeeds).toBe(true);
  });
});
