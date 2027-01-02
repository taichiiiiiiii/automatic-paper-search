/**
 * #1206: the arXiv pages are read beside the walk (`arxivBackground.ts`).
 *
 * Every comparison runs the whole build twice, with the walk waiting for each
 * page (`background: false`, the order before #1206) and with the pages beside
 * it, against the same answers per URL and the same random delays: the lineage,
 * both caches, the run's arXiv counters, the pages asked for and their order
 * must be the same bytes.
 *
 * No network: every fetch is injected; time is vitest's fake clock.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import type { LLMProvider } from "../../../src/collect/llm/provider.js";
import {
  ArxivBackground,
  arxivBackgroundEnabled,
} from "../../../src/lineage/theme/arxivBackground.js";
import {
  ARXIV_CRAWL_DELAY_MS,
  ArxivHtmlContextSource,
  type ArxivHtmlStats,
} from "../../../src/lineage/theme/arxivHtmlSource.js";
import { ArxivPacer } from "../../../src/lineage/theme/arxivPacer.js";
import { type BuildThemeLineageDeps, buildThemeLineage } from "../../../src/lineage/theme/build.js";
import { optInEvidenceDeps } from "../../../src/lineage/theme/cli.js";
import { RunTimingCollector } from "../../../src/lineage/theme/runTiming.js";
import { S2CitationSource } from "../../../src/lineage/theme/s2Citations.js";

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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Run `work` to completion on vitest's fake clock, then `after` ms more. */
async function onFakeClock<T>(
  work: () => Promise<T>,
  after = 0,
): Promise<{ value: T | null; error: unknown; elapsedMs: number }> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
  const t0 = Date.now();
  let settled = false;
  let value: T | null = null;
  let error: unknown = null;
  const p = work().then(
    (v) => {
      value = v;
      settled = true;
    },
    (e) => {
      error = e;
      settled = true;
    },
  );
  for (let i = 0; !settled && i < 200_000; i++) await vi.advanceTimersToNextTimerAsync();
  await p;
  const elapsedMs = Date.now() - t0;
  if (after > 0) await vi.advanceTimersByTimeAsync(after);
  vi.useRealTimers();
  return { value, error, elapsedMs };
}

/** {@link onFakeClock} for a test body: its failed expectations fail the test. */
async function checked(work: () => Promise<void>, after = 0): Promise<void> {
  const { error } = await onFakeClock(work, after);
  if (error !== null) throw error;
}

/** FNV-1a: a delay that depends on the request, not on the call order. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0) / 2 ** 32;
}

// ---------------------------------------------------------------------------
// 1. the queue
// ---------------------------------------------------------------------------

describe("ArxivBackground (#1206)", () => {
  const queue = () => new ArxivBackground<string>({ clock: () => Date.now() });

  it("reads one at a time in the order asked, whatever each one takes", async () => {
    const log: string[] = [];
    await checked(async () => {
      const q = queue();
      for (const [name, ms] of [
        ["a", 30_000],
        ["b", 5],
        ["c", 9_000],
      ] as const) {
        q.add(async () => {
          log.push(`${name}+`);
          await sleep(ms);
          log.push(`${name}-`);
          return name;
        });
      }
      expect(log).toEqual([]);
      await q.drain();
      expect(q.blockedMs).toBe(39_005);
    });
    expect(log).toEqual(["a+", "a-", "b+", "b-", "c+", "c-"]);
  });

  it("applies strong answers only in settle, in queue order; null applies nothing", async () => {
    await checked(async () => {
      const q = queue();
      const applied: string[] = [];
      const late = (v: string | null, ms: number) => {
        const read = q.add(async () => {
          await sleep(ms);
          return v;
        });
        q.onStrong({ read, apply: (x) => applied.push(x) });
        return read;
      };
      late("first", 20_000);
      late(null, 1);
      const third = late("third", 1);
      expect(await q.wait(third)).toBe("third");
      expect(applied).toEqual([]);
      await q.settle();
      expect(applied).toEqual(["first", "third"]);
      expect(q.stats).toEqual({ queued: 3, waited: 1, replaced: 2 });
    });
  });

  it("a failed read fails the walk at its next step and starts nothing after it", async () => {
    await checked(async () => {
      const q = queue();
      const started: string[] = [];
      q.add(async () => {
        throw new Error("bad page");
      });
      q.add(async () => {
        started.push("second");
        return null;
      });
      await expect(q.settle()).rejects.toThrow("bad page");
      expect(() => q.add(async () => null)).toThrow("bad page");
      expect(started).toEqual([]);
    });
  });

  it("starts nothing after close", async () => {
    await checked(async () => {
      const q = queue();
      const started: string[] = [];
      for (const n of ["a", "b"]) {
        q.add(async () => {
          started.push(n);
          await sleep(10);
          return null;
        });
      }
      await sleep(5);
      q.close();
      await q.drain();
      expect(started).toEqual(["a"]);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. the page source
// ---------------------------------------------------------------------------

describe("ArxivHtmlContextSource beside the walk (#1206)", () => {
  const cited = { paperId: "openalex:W1", title: "Cited" };
  const source = (sent: string[], pacer?: ArxivPacer) =>
    new ArxivHtmlContextSource(null, {
      sleep,
      pacer: pacer ?? null,
      monotonicNow: () => Date.now(),
      fetchText: async (url) => {
        sent.push(`${Date.now() - Date.parse("2027-01-01T00:00:00Z")} ${url.split("/").pop()}`);
        return { status: 404, text: async () => "" };
      },
    });

  it("a prefetched page the walk has asked for survives the end of the prefetch", async () => {
    const sent: string[] = [];
    await checked(async () => {
      const src = source(sent);
      src.prefetch(["2301.00001", "2301.00002", "2301.00003"]);
      await sleep(1_000);
      const asked = src.contexts("2301.00002", cited);
      await sleep(1_000);
      src.stopPrefetch();
      expect(src.slotWaitMs()).toBe(13_000);
      await asked;
      expect(src.stats.prefetchUsed).toBe(1);
      expect(src.slotWaitMs()).toBe(0);
    }, 60_000);
    // Once, in its own slot; the one nobody asked for is never sent.
    expect(sent).toEqual(["0 2301.00001", "15000 2301.00002"]);
  });

  it("abandon: a page that waits for its slot is not sent, and the pacer stays usable", async () => {
    const sent: string[] = [];
    await checked(async () => {
      const pacer = new ArxivPacer({ sleep, clock: () => Date.now(), delayMs: 15_000 });
      const src = source(sent, pacer);
      await src.contexts("2301.00001", cited);
      const waiting = src.contexts("2301.00002", cited);
      await sleep(1_000);
      src.abandon();
      expect(await waiting).toEqual({ kind: "none", reason: "blocked" });
      await source(sent, pacer).contexts("2301.00003", cited);
    }, 60_000);
    expect(sent).toEqual(["0 2301.00001", "15000 2301.00003"]);
  });

  it("a refused guess no walk page needs: the pages go on, more of them, inside the cap", async () => {
    // The one case where the two orders may differ (design 54 §3.12). The walk
    // needs A and B, works 16 s, then needs C-H; the guessed page U would be
    // refused. Waiting for A and B leaves U a slot and its refusal ends arXiv
    // for the run; beside the walk C-H come first and U is dropped unsent.
    const U = "2301.00009";
    const needed = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `2301.0000${n}`);
    const run = async (background: boolean) => {
      const sent: { id: string; at: number }[] = [];
      let fetches = 0;
      let endedAt = 0;
      await checked(async () => {
        const t0 = Date.now();
        const src = new ArxivHtmlContextSource(null, {
          sleep,
          monotonicNow: () => Date.now(),
          pacer: new ArxivPacer({
            sleep,
            clock: () => Date.now(),
            delayMs: ARXIV_CRAWL_DELAY_MS,
          }),
          maxFetches: 10,
          logger: { warn: () => {} },
          fetchText: async (url) => {
            const id = url.split("/").pop() as string;
            sent.push({ id, at: Date.now() - t0 });
            return { status: id === U ? 429 : 404, text: async () => "" };
          },
        });
        const q = new ArxivBackground<null>({ clock: () => Date.now() });
        const need = async (id: string) => {
          const read = () => src.contexts(id, cited).then(() => null);
          if (background) q.add(read);
          else await read();
        };
        src.prefetch([...needed.slice(0, 2), U]);
        for (const id of needed.slice(0, 2)) await need(id);
        await sleep(16_000);
        for (const id of needed.slice(2)) await need(id);
        src.stopPrefetch();
        await q.settle();
        fetches = src.stats.fetches;
        endedAt = Date.now() - t0;
      }, 120_000);
      return { sent, fetches, endedAt };
    };
    const off = await run(false);
    const on = await run(true);
    expect(off.sent.map((s) => s.id)).toEqual([...needed.slice(0, 2), U]);
    expect(on.sent.map((s) => s.id)).toEqual(needed);
    // More pages and a later end than before, so neither may be promised.
    expect(on.sent.length).toBeGreaterThan(off.sent.length);
    expect(on.endedAt).toBeGreaterThan(off.endedAt);
    expect(on.fetches).toBeLessThanOrEqual(10);
    for (const { sent } of [off, on])
      sent.slice(1).forEach((s, i) => {
        expect(s.at - (sent[i]?.at as number)).toBeGreaterThanOrEqual(ARXIV_CRAWL_DELAY_MS);
      });
  });
});

// ---------------------------------------------------------------------------
// 3. whole builds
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

const sha = (n: number) => n.toString(16).padStart(40, "a");
interface P {
  paperId: string;
  title: string;
  year: number;
  venue: string;
  citationCount: number;
  abstract: string;
  authors: { name: string }[];
  externalIds: { ArXiv: string };
}
const NAMES = ["Lovelace", "Turing", "Hopper", "Noether", "Curie", "Euler", "Gauss", "Fermat"];
function paper(i: number, title: string, year: number): P {
  return {
    paperId: sha(i),
    title,
    year,
    venue: "NeurIPS",
    citationCount: 500 - i * 20,
    abstract: `${title}. We study the gate theme in depth with new gate theme methods.`,
    authors: [{ name: `Ada ${NAMES[i - 1]}` }],
    externalIds: { ArXiv: `${year % 100}01.0000${i}` },
  };
}
const SEEDS = [
  paper(1, "Gate Theme Seed One", 2021),
  paper(2, "Gate Theme Seed Two", 2022),
  paper(3, "Gate Theme Seed Three", 2023),
];
const PARENTS = [
  paper(4, "Gate Theme Foundations Revisited", 2018),
  paper(5, "A Gate Theme Benchmark Study", 2018),
  paper(6, "Sparse Gate Theme Estimators", 2019),
  paper(7, "Recurrent Gate Theme Machines", 2020),
];
const ALL = [...SEEDS, ...PARENTS];
const older = (p: P) => ALL.filter((q) => q.year < p.year);
/** The page of `p`: builds on the older papers whose index is odd, and only
 * mentions the others. */
function pageOf(p: P): string {
  const cited = older(p);
  const bibs = cited.map((q, i) => ({
    key: `bib.bib${i + 1}`,
    text: `${q.authors[0]?.name}. ${q.title}. In NeurIPS, ${q.year}.`,
  }));
  const label = (q: P) => `${q.authors[0]?.name.split(" ")[1]}, ${q.year}`;
  return latexmlPage(
    p.externalIds.ArXiv,
    cited.map((q, i) =>
      ALL.indexOf(q) % 2 === 1
        ? `Our method builds on ${label(q)} ${cite(`bib.bib${i + 1}`, String(q.year))}, which introduced the gate.`
        : `Gates appeared in prior work ${cite(`bib.bib${i + 1}`, label(q))}.`,
    ),
    bibs,
  );
}

class FixedProvider implements LLMProvider {
  readonly name = "fixed";
  enabled = true;
  batchSize = 1;
  async evaluateBatch() {
    return [];
  }
  async chat() {
    return null;
  }
  async classifyRelation() {
    return {
      relation: "baseline_only" as const,
      confidence: 0.9,
      rationale: "the citing paper compares against this one as a baseline",
    };
  }
  async completeJson() {
    return null;
  }
}

type PageFault = number | "error";
interface Scenario {
  seed: number;
  background: boolean;
  /** Longest answer of each service (ms); each request draws its own share. */
  s2Ms?: number;
  arxivMs?: number;
  maxFetches?: number;
  faults?: Record<string, PageFault>;
  /** Citing papers (index in ALL) whose S2 list never answers but with 429. */
  s2Down?: number[];
  /** Citing papers whose list answers 429 this many times first. */
  s2Busy?: Record<number, number>;
  /** With a model (a fixed stand-in). */
  llm?: boolean;
  /** An expansion (深掘り) instead of a first build. */
  expansion?: boolean;
  /** Every citation is influential in S2: no pair needs its page to exist. */
  influential?: boolean;
  prefetch?: boolean;
  keyed?: boolean;
  /** The build fails when it logs a line that starts with this. */
  breakAt?: string;
}
interface Run {
  lineage: string | null;
  arxivCache: string | null;
  s2Cache: string | null;
  stats: ArxivHtmlStats | null;
  log: string[];
  /** Pages in the order they were sent, with the times. */
  sent: string[];
  sentAt: number[];
  s2Sent: number;
  s2SentAt: number[];
  brokeAt: number | null;
  elapsedMs: number;
  error: unknown;
  timing: ReturnType<RunTimingCollector["snapshot"]>;
}

const resp = (status: number, body: unknown): HttpResponseLike =>
  ({ status, headers: new Headers(), json: async () => body }) as HttpResponseLike;

async function build(sc: Scenario): Promise<Run> {
  const docsRoot = tmp("arxiv-1206-docs-");
  const cacheDir = tmp("arxiv-1206-cache-");
  const log: string[] = [];
  const sent: string[] = [];
  const sentAt: number[] = [];
  const tries = new Map<string, number>();
  let stats: ArxivHtmlStats | null = null;
  let s2Sent = 0;
  const s2SentAt: number[] = [];
  let brokeAt: number | null = null;
  const share = (key: string) => hash(`${sc.seed} ${key}`);
  const timing = new RunTimingCollector(() => Date.now());
  const read = (name: string) => {
    try {
      return readFileSync(join(cacheDir, name), "utf8");
    } catch {
      return null;
    }
  };
  let snapshot: Run["timing"] = null;
  const run = await onFakeClock(async () => {
    const t0 = Date.now();
    const deps: BuildThemeLineageDeps = {
      timing,
      fetchImpl: async (url) => {
        const k = (tries.get(url) ?? 0) + 1;
        tries.set(url, k);
        s2Sent += 1;
        if (url.includes("/references")) s2SentAt.push(Date.now() - t0);
        await sleep(20 + Math.floor(share(`${url} ${k}`) * (sc.s2Ms ?? 3_000)));
        const at = ALL.findIndex(
          (p) => url.includes(p.paperId) || url.includes(p.externalIds.ArXiv),
        );
        if (url.includes("/references")) {
          if (at < 0) return resp(200, { data: [] });
          if (sc.s2Down?.includes(at)) return resp(429, {});
          if (k <= (sc.s2Busy?.[at] ?? 0)) return resp(429, {});
          return resp(200, {
            data: older(ALL[at] as P).map((p) => ({
              citedPaper: p,
              // false = dropped unless the page quotes a strong relation: the
              // walk has to wait for that page.
              isInfluential: sc.influential === true || (ALL.indexOf(p) + at) % 3 !== 0,
              intents: [],
              contexts: [],
            })),
          });
        }
        if (url.includes("/citations")) return resp(200, { data: [] });
        return resp(200, { data: SEEDS, results: [] });
      },
      cacheDir,
      sleep,
      monotonicNow: () => Date.now(),
      wallClockNow: () => new Date("2027-01-01T00:00:00Z"),
      docsRoot,
      identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
      githubCachePath: join(cacheDir, "github_stars.json"),
      logger: {
        info: (m: string) => {
          if (sc.breakAt !== undefined && m.startsWith(sc.breakAt)) {
            brokeAt = Date.now() - t0;
            throw new RangeError("test: the walk breaks here");
          }
          log.push(m);
        },
        warn: (m: string) => log.push(`W ${m.replaceAll(docsRoot, "")}`),
      },
      buildProvider: () => {
        if (sc.llm === true) return { provider: new FixedProvider(), rateDelay: 0 };
        throw new Error("no LLM in this test");
      },
      s2Citations: {
        cachePath: join(cacheDir, "s2_references.json"),
        ...(sc.keyed === false ? {} : { apiKey: "k", readAhead: true }),
      },
      arxivHtml: {
        cachePath: join(cacheDir, "arxiv_html_contexts.json"),
        maxFetches: sc.maxFetches ?? 10,
        prefetchSeeds: sc.prefetch ?? true,
        background: sc.background,
        onStats: (s) => {
          stats = s;
        },
        fetchText: async (url) => {
          const id = url.replace("https://arxiv.org/html/", "");
          sent.push(id);
          sentAt.push(Date.now() - t0);
          await sleep(5 + Math.floor(share(url) * (sc.arxivMs ?? 4_000)));
          const fault = sc.faults?.[id];
          if (fault === "error") throw new TypeError("socket hang up");
          if (typeof fault === "number") return { status: fault, text: async () => "" };
          const p = ALL.find((q) => q.externalIds.ArXiv === id);
          return p === undefined
            ? { status: 404, text: async () => "" }
            : { status: 200, text: async () => pageOf(p) };
        },
      },
    };
    try {
      return await buildThemeLineage(
        {
          theme: "Gate Theme",
          depth: sc.expansion === true ? 2 : 1,
          seedsCount: 3,
          width: sc.expansion === true ? 12 : 6,
          sinceYear: null,
          lineageLlm: sc.llm === true ? ("on" as const) : ("off" as const),
        },
        deps,
      );
    } finally {
      snapshot = timing.snapshot();
    }
  }, 120_000);
  return {
    lineage: run.value === null ? null : readFileSync(run.value, "utf8"),
    arxivCache: read("arxiv_html_contexts.json"),
    s2Cache: read("s2_references.json"),
    stats,
    log,
    sent,
    sentAt,
    s2Sent,
    s2SentAt,
    brokeAt,
    elapsedMs: run.elapsedMs,
    error: run.error,
    timing: snapshot,
  };
}

/** The log lines that state a count or a decision of the build. */
const decisions = (r: Run) =>
  r.log
    .filter((l) =>
      /^(W |lineage-llm|citation detail|s2 relations summary|arxiv html summary)/.test(l),
    )
    .map((l) => l.replace(/, prefetched=.*$/, ""))
    // A page's own warning comes when it arrives (not a decision of the walk).
    .filter((l) => !l.startsWith("W arxiv html: "));
const prefetchFree = (s: ArxivHtmlStats | null) =>
  s === null ? null : { ...s, prefetched: 0, prefetchUsed: 0 };

async function both(sc: Omit<Scenario, "background">): Promise<{ off: Run; on: Run }> {
  const off = await build({ ...sc, background: false });
  const on = await build({ ...sc, background: true });
  expect(on.error).toBe(null);
  expect(off.error).toBe(null);
  expect(on.lineage).toBe(off.lineage);
  expect(on.arxivCache).toBe(off.arxivCache);
  expect(on.s2Cache).toBe(off.s2Cache);
  expect(prefetchFree(on.stats)).toEqual(prefetchFree(off.stats));
  expect(decisions(on)).toEqual(decisions(off));
  // No page more, none twice, never closer than the crawl delay.
  for (const id of on.sent) expect(off.sent).toContain(id);
  expect(new Set(on.sent).size).toBe(on.sent.length);
  for (const r of [off, on])
    r.sentAt.slice(1).forEach((t, i) => {
      expect(t - (r.sentAt[i] as number)).toBeGreaterThanOrEqual(ARXIV_CRAWL_DELAY_MS);
    });
  return { off, on };
}
const strongFromArxiv = (r: Run) => (r.lineage?.match(/"arxiv_html"/g) ?? []).length;

describe("buildThemeLineage with the pages beside the walk (#1206)", () => {
  it("the same bytes under 24 delay patterns, and never later", async () => {
    for (let seed = 1; seed <= 24; seed++) {
      const { off, on } = await both({
        seed,
        s2Ms: [300, 3_000, 9_000][seed % 3],
        arxivMs: [10, 4_000, 20_000, 55_000][seed % 4],
        prefetch: seed % 5 !== 0,
        keyed: seed % 7 !== 0,
      });
      // The fixture exercises it: several relations rest on a page.
      expect(strongFromArxiv(off)).toBeGreaterThanOrEqual(3);
      expect(on.elapsedMs).toBeLessThanOrEqual(off.elapsedMs);
    }
  }, 120_000);

  it("the same bytes in an expansion: two generations, 40 pages", async () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      const { off } = await both({
        seed,
        expansion: true,
        maxFetches: 40,
        prefetch: seed % 2 === 0,
        arxivMs: [10, 20_000, 55_000][seed % 3],
      });
      expect(strongFromArxiv(off)).toBeGreaterThanOrEqual(3);
    }
  }, 60_000);

  it("finishes earlier when the walk has other work between the pages", async () => {
    for (const keyed of [true, false])
      for (const seed of [1, 2, 3]) {
        const { off, on } = await both({
          seed,
          keyed,
          influential: true,
          prefetch: false,
          arxivMs: 100,
          s2Busy: { 3: 3, 4: 3, 5: 3, 6: 3 },
        });
        expect(off.elapsedMs - on.elapsedMs).toBeGreaterThan(8_000);
      }
  });

  it("replaces a provisional citation and takes its count off; waits where no edge would be", async () => {
    const { off, on } = await both({ seed: 3 });
    const line = on.log.find((l) => l.startsWith("arxiv html background:")) ?? "";
    const [, replaced] = /replaced=(\d+)/.exec(line) ?? [];
    const [, waited] = /waited=(\d+)/.exec(line) ?? [];
    expect(Number(replaced)).toBeGreaterThan(0);
    expect(Number(waited)).toBeGreaterThan(0);
    const count = (r: Run) => /api_citation=(\d+)/.exec(r.log.join("\n"))?.[1];
    expect(count(on)).toBe(count(off));
    expect(off.log.some((l) => l.startsWith("arxiv html background:"))).toBe(false);
  });

  it("the same pages are used when the page budget runs out", async () => {
    for (const maxFetches of [1, 2, 3, 4])
      for (const seed of [1, 2, 3]) {
        const { off } = await both({ seed, maxFetches });
        expect(off.stats?.budgetSkips).toBeGreaterThan(0);
      }
  });

  it("missing, failing and refused pages fall back the same way", async () => {
    const ids = ALL.map((p) => p.externalIds.ArXiv);
    const cases: Record<string, PageFault>[] = [
      { [ids[0] as string]: 404, [ids[2] as string]: "error" },
      { [ids[1] as string]: 410, [ids[6] as string]: 500 },
      { [ids[6] as string]: 429 },
      { [ids[5] as string]: 403, [ids[0] as string]: "error" },
      { [ids[2] as string]: 503 },
      Object.fromEntries(ids.map((id) => [id, 404])),
    ];
    for (const faults of cases)
      for (const seed of [1, 2, 3]) await both({ seed, faults, prefetch: seed !== 2 });
  }, 60_000);

  it("S2 429s, give-ups and the open breaker: the walk keeps its pace", async () => {
    for (const seed of [1, 2, 3]) {
      await both({ seed, s2Busy: { 0: 2, 3: 3, 5: 1 } });
      await both({ seed, s2Down: [4] });
      const { off } = await both({ seed, s2Down: [0, 1, 2] });
      expect(off.log.some((l) => l.includes("breaker opened"))).toBe(true);
    }
  }, 60_000);

  it("waits for each page while the S2 breaker is open, and not otherwise", async () => {
    const waited = (r: Run) => Number(/waited=(\d+)/.exec(r.log.join("\n"))?.[1]);
    for (const seed of [1, 2, 3]) {
      const open = await both({ seed, influential: true, expansion: true, s2Down: [2, 3, 4] });
      expect(waited(open.on)).toBeGreaterThan(0);
      const shut = await both({ seed, influential: true, expansion: true });
      expect(waited(shut.on)).toBe(0);
    }
  }, 60_000);

  it("tells the S2 read-ahead that the walk is idle only when it is", async () => {
    const at: number[] = [];
    const note = vi.spyOn(S2CitationSource.prototype, "noteWalkIdle").mockImplementation(() => {
      at.push(Date.now() - Date.parse("2027-01-01T00:00:00Z"));
    });
    try {
      const on = await build({ seed: 2, influential: true, background: true });
      expect(on.error).toBe(null);
      const wait = on.timing?.phases_ms?.arxiv_wait ?? 0;
      const first = Math.min(...at);
      // No 429 and no pair that needs its page: the walk never stood still, so
      // the first notice is the wait after it.
      expect(wait).toBeGreaterThan(0);
      expect(first).toBeGreaterThan(Math.max(...on.s2SentAt));
    } finally {
      note.mockRestore();
    }
  });

  it("is not used with a model: there the page decides whether it is asked", async () => {
    const off = await build({ seed: 2, llm: true, background: false });
    const on = await build({ seed: 2, llm: true, background: true });
    expect(on.error).toBe(null);
    expect(on.lineage).toBe(off.lineage);
    expect(on.sentAt).toEqual(off.sentAt);
    expect(on.log.some((l) => l.startsWith("arxiv html background:"))).toBe(false);
  });

  it("a walk that breaks sends no page after it", async () => {
    for (const breakAt of ["phase: descendants", "phase: cross-node"]) {
      const whole = await build({ seed: 2, background: true, arxivMs: 10 });
      const r = await build({ seed: 2, background: true, arxivMs: 10, breakAt });
      expect(r.lineage).toBe(null);
      expect(String(r.error)).toContain("the walk breaks here");
      // Pages were still to come; 2 more minutes of the clock send none.
      expect(r.sent.length).toBeLessThan(whole.sent.length);
      for (const at of r.sentAt) expect(at).toBeLessThanOrEqual(r.brokeAt as number);
    }
  });

  it("times the walk's S2 share apart from the arXiv waits", async () => {
    const { off, on } = await both({ seed: 4 });
    const [a, b] = [off.timing, on.timing];
    for (const t of [a, b]) {
      expect(t?.s2_walk_ms).toBeGreaterThan(0);
      const walk = Object.entries(t?.phases_ms ?? {})
        .filter(([k]) => ["seeds", "ancestors", "descendants", "cross_node"].includes(k))
        .reduce((n, [, v]) => n + (v ?? 0), 0);
      // S2 and arXiv never cover the same moment of the walk.
      expect((t?.s2_walk_ms ?? 0) + (t?.arxiv_blocked_ms ?? 0)).toBeLessThanOrEqual(
        walk + (t?.phases_ms?.arxiv_wait ?? 0) + 1,
      );
    }
    expect(a?.phases_ms?.arxiv_wait).toBeUndefined();
    expect(b?.phases_ms?.arxiv_wait).toBeGreaterThan(0);
    expect(b?.arxiv_blocked_ms).toBeLessThan(a?.arxiv_blocked_ms ?? 0);
  });
});

// ---------------------------------------------------------------------------
// 4. the switch
// ---------------------------------------------------------------------------

describe("PAPERPILOT_ARXIV_BACKGROUND (#1206)", () => {
  it("is on unless switched off", () => {
    for (const v of [undefined, "", "on", "1", "yes"])
      expect(arxivBackgroundEnabled({ PAPERPILOT_ARXIV_BACKGROUND: v })).toBe(true);
    for (const v of ["off", "OFF", " 0 ", "false", "no"])
      expect(arxivBackgroundEnabled({ PAPERPILOT_ARXIV_BACKGROUND: v })).toBe(false);
  });

  it("reaches the build through the CLI's deps", () => {
    const deps = (env: Record<string, string>) =>
      optInEvidenceDeps({ PAPERPILOT_ARXIV_HTML: "on", ...env }, "/tmp/c", null, () => {});
    expect(deps({}).arxivHtml?.background).toBe(true);
    expect(deps({ PAPERPILOT_ARXIV_BACKGROUND: "off" }).arxivHtml?.background).toBe(false);
  });
});
