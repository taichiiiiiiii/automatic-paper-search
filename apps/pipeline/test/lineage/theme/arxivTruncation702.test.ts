/**
 * #702 (#605 D6a=b): the theme CLI records whether the run's arXiv HTML
 * demand was truncated by the fetch budget (`budgetSkips > 0`) in its
 * `--result-json` as `arxiv_html_truncated`, so theme-on-demand.yml can
 * dispatch ONE background budget-40 rebuild after the publish. The signal
 * lives only in the runner-temp result JSON — never in the published
 * lineage.json — so audited bytes are untouched.
 *
 *  1. CLI: the result JSON carries the signal (off / not-truncated /
 *     truncated / aggregated across auto-expand attempts).
 *  2. Build: `buildThemeLineage` reports the real source stats through
 *     `deps.arxivHtml.onStats`, and a small budget really produces
 *     `budgetSkips > 0` while the default 40 does not.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import {
  ARXIV_CRAWL_DELAY_MS,
  type ArxivHtmlStats,
  type FetchTextLike,
} from "../../../src/lineage/theme/arxivHtmlSource.js";
import {
  type BuildThemeLineageDeps,
  type BuildThemeLineageOptions,
  buildThemeLineage,
} from "../../../src/lineage/theme/build.js";
import { runThemeCli } from "../../../src/lineage/theme/cli.js";

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. the CLI result JSON
// ---------------------------------------------------------------------------

const MINIMAL = JSON.stringify({
  meta: {
    theme: "Gate Theme",
    slug: "gate-theme",
    generated_at: "2026-12-09T00:00:00.000Z",
    depth: 1,
  },
  nodes: [
    { id: "a", title: "A" },
    { id: "b", title: "B" },
  ],
  edges: [{ src: "a", dst: "b", relation: "extends" }],
});
const SPARSE = MINIMAL; // 2 nodes / 1 edge: below SPARSE_NODES/EDGES, triggers auto-expand

function stats(over: Partial<ArxivHtmlStats>): ArxivHtmlStats {
  return {
    lookups: 0,
    cacheHits: 0,
    fetches: 0,
    noHtml: 0,
    failed: 0,
    budgetSkips: 0,
    blocked: false,
    matched: 0,
    withContexts: 0,
    strongEdges: 0,
    prefetched: 0,
    prefetchUsed: 0,
    ...over,
  };
}

/** Fake build: writes `passes[i]`, reports `reports[i]` via deps.arxivHtml.onStats. */
function fakeBuild(passes: string[], reports: Array<Partial<ArxivHtmlStats> | null>) {
  let n = 0;
  const buildFn = async (
    _o: BuildThemeLineageOptions,
    deps: BuildThemeLineageDeps,
  ): Promise<string> => {
    const i = Math.min(n, passes.length - 1);
    n += 1;
    const rep = reports[Math.min(i, reports.length - 1)];
    if (rep != null) deps.arxivHtml?.onStats?.(stats(rep));
    const out = _o.output as string;
    writeFileSync(out, passes[i] as string);
    return out;
  };
  return buildFn;
}

function cliDeps(dir: string, arxiv: boolean): BuildThemeLineageDeps {
  return {
    fetchImpl: async () => ({ status: 500, json: async () => ({}) }),
    cacheDir: dir,
    sleep: async () => {},
    docsRoot: dir,
    identityAliasesPath: join(dir, "identity-aliases-v1.json"),
    githubCachePath: join(dir, "github_stars.json"),
    wallClockNow: () => new Date("2026-12-09T00:00:00Z"),
    arxivHtml: arxiv
      ? {
          cachePath: join(dir, "arxiv_html_contexts.json"),
          fetchText: async () => ({ status: 404, text: async () => "" }),
        }
      : null,
  };
}

async function runCli(
  arxiv: boolean,
  passes: string[],
  reports: Array<Partial<ArxivHtmlStats> | null>,
  extraFlags: string[] = [],
) {
  const dir = tmp("r702-cli-");
  const out = join(dir, "lineage.json");
  const resultPath = join(dir, "result.json");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const rc = await runThemeCli(
    [
      "--theme",
      "Gate Theme",
      "--depth",
      "1",
      "--seeds",
      "5",
      "--width",
      "8",
      "--output",
      out,
      "--result-json",
      resultPath,
      ...extraFlags,
    ],
    {
      deps: cliDeps(dir, arxiv),
      buildFn: fakeBuild(passes, reports),
      policyPath: null,
      fixturesPath: null,
    },
  );
  return { rc, result: JSON.parse(readFileSync(resultPath, "utf-8")) as Record<string, unknown> };
}

describe("theme CLI result JSON carries the arXiv truncation signal (#702)", () => {
  it("arXiv HTML off -> not truncated, null counters", async () => {
    const { rc, result } = await runCli(false, [MINIMAL], [null]);
    expect(rc).toBe(0);
    expect(result).toMatchObject({
      status: "ok",
      arxiv_html_truncated: false,
      arxiv_html_fetches: null,
      arxiv_html_budget_skips: null,
    });
  });

  it("demand within budget (budgetSkips 0) -> not truncated", async () => {
    const { result } = await runCli(true, [MINIMAL], [{ fetches: 5, budgetSkips: 0 }]);
    expect(result).toMatchObject({
      arxiv_html_truncated: false,
      arxiv_html_fetches: 5,
      arxiv_html_budget_skips: 0,
    });
  });

  it("demand truncated by the budget (budgetSkips > 0) -> truncated", async () => {
    const { result } = await runCli(true, [MINIMAL], [{ fetches: 10, budgetSkips: 3 }]);
    expect(result).toMatchObject({
      arxiv_html_truncated: true,
      arxiv_html_fetches: 10,
      arxiv_html_budget_skips: 3,
    });
  });

  it("aggregates across auto-expand attempts: truncated when ANY attempt was cut", async () => {
    // First pass sparse -> auto-expand retry. Attempt 1 cut, attempt 2 not.
    const a = await runCli(
      true,
      [SPARSE, MINIMAL],
      [
        { fetches: 10, budgetSkips: 2 },
        { fetches: 0, budgetSkips: 0 },
      ],
      ["--auto-expand"],
    );
    expect(a.result.arxiv_html_truncated).toBe(true);
    // Attempt 1 not cut, attempt 2 cut.
    const b = await runCli(
      true,
      [SPARSE, MINIMAL],
      [
        { fetches: 3, budgetSkips: 0 },
        { fetches: 10, budgetSkips: 4 },
      ],
      ["--auto-expand"],
    );
    expect(b.result.arxiv_html_truncated).toBe(true);
    // Neither cut.
    const c = await runCli(
      true,
      [SPARSE, MINIMAL],
      [
        { fetches: 3, budgetSkips: 0 },
        { fetches: 2, budgetSkips: 0 },
      ],
      ["--auto-expand"],
    );
    expect(c.result.arxiv_html_truncated).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. the build reports the real source stats (wiring)
// ---------------------------------------------------------------------------

async function onFakeClock<T>(work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-09T00:00:00Z"));
  let settled = false;
  const p = work().finally(() => {
    settled = true;
  });
  p.catch(() => {});
  for (let i = 0; !settled && i < 100_000; i++) await vi.advanceTimersToNextTimerAsync();
  const value = await p;
  vi.useRealTimers();
  return value;
}
const fakeSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
function jsonResp(status: number, body: unknown): HttpResponseLike {
  return { status, headers: new Headers(), json: async () => body } as HttpResponseLike;
}
function latexmlPage(
  arxivId: string,
  sentences: string[],
  bibs: { key: string; text: string }[],
): string {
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
const PARENT_BIBS = [
  { key: "bib.bib1", text: "Ada Lovelace. Gate theme foundations revisited. In ICML, 2018." },
  { key: "bib.bib2", text: "Alan Turing. A gate theme benchmark study. In NeurIPS, 2018." },
];
const SEEDS = [
  {
    paperId: sha(1),
    title: "Gate Theme Seed One",
    year: 2021,
    venue: "NeurIPS",
    citationCount: 300,
    abstract: "Gate Theme Seed One. We study the gate theme in depth with new methods and results.",
    authors: [{ name: "Author Z" }],
    externalIds: { ArXiv: "2301.00011" },
  },
  {
    paperId: sha(2),
    title: "Gate Theme Seed Two",
    year: 2022,
    venue: "NeurIPS",
    citationCount: 200,
    abstract: "Gate Theme Seed Two. We study the gate theme in depth with new methods and results.",
    authors: [{ name: "Author Z" }],
    externalIds: { ArXiv: "2301.00012" },
  },
  {
    paperId: sha(3),
    title: "Gate Theme Seed Three",
    year: 2022,
    venue: "NeurIPS",
    citationCount: 150,
    abstract:
      "Gate Theme Seed Three. We study the gate theme in depth with new methods and results.",
    authors: [{ name: "Author Z" }],
    externalIds: { ArXiv: "2301.00013" },
  },
];
const PARENTS = [
  {
    paperId: sha(4),
    title: "Gate Theme Foundations Revisited",
    year: 2018,
    venue: "ICML",
    citationCount: 120,
    abstract: "Foundations.",
    authors: [{ name: "Ada Lovelace" }],
    externalIds: { ArXiv: "1801.00001" },
  },
  {
    paperId: sha(5),
    title: "A Gate Theme Benchmark Study",
    year: 2018,
    venue: "NeurIPS",
    citationCount: 400,
    abstract: "Benchmark.",
    authors: [{ name: "Alan Turing" }],
    externalIds: { ArXiv: "1801.00002" },
  },
];
const BUILD_PAGES: Record<string, string | number> = {
  "2301.00011": latexmlPage(
    "2301.00011",
    [`Our method builds on Lovelace ${cite("bib.bib1", "2018")}.`],
    PARENT_BIBS,
  ),
  "2301.00012": latexmlPage(
    "2301.00012",
    [`Gates appeared in prior work ${cite("bib.bib1", "Lovelace, 2018")}.`],
    PARENT_BIBS,
  ),
  "2301.00013": latexmlPage(
    "2301.00013",
    [`We compare against Turing ${cite("bib.bib2", "2018")}.`],
    PARENT_BIBS,
  ),
};

async function buildWithBudget(maxFetches: number | undefined) {
  const docsRoot = tmp("r702-docs-");
  const cacheDir = tmp("r702-cache-");
  const reported: ArxivHtmlStats[] = [];
  await onFakeClock(async () => {
    const fetchText: FetchTextLike = async (url) => {
      await fakeSleep(500);
      const p = BUILD_PAGES[url.replace("https://arxiv.org/html/", "")];
      return typeof p === "string"
        ? { status: 200, text: async () => p }
        : { status: p ?? 404, text: async () => "" };
    };
    const deps: BuildThemeLineageDeps = {
      fetchImpl: async (url) => {
        await fakeSleep(2_000);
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
      wallClockNow: () => new Date("2026-12-09T00:00:00Z"),
      docsRoot,
      identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
      githubCachePath: join(cacheDir, "github_stars.json"),
      logger: { info: () => {}, warn: () => {} },
      buildProvider: () => {
        throw new Error("no LLM in this test");
      },
      s2Citations: { cachePath: join(cacheDir, "s2_references.json") },
      arxivHtml: {
        cachePath: join(cacheDir, "arxiv_html_contexts.json"),
        fetchText,
        maxFetches,
        onStats: (s) => reported.push({ ...s }),
      },
    };
    await buildThemeLineage(
      {
        theme: "Gate Theme",
        depth: 1,
        seedsCount: 3,
        width: 4,
        sinceYear: null,
        lineageLlm: "off" as const,
      },
      deps,
    );
  });
  return reported;
}

describe("buildThemeLineage reports arXiv stats through onStats (#702)", () => {
  it("a 1-page budget truncates the 3 seed pages (budgetSkips > 0); the default 40 does not", async () => {
    const capped = await buildWithBudget(1);
    expect(capped).toHaveLength(1);
    expect(capped[0]?.fetches).toBeLessThanOrEqual(1);
    expect(capped[0]?.budgetSkips).toBeGreaterThan(0);

    const full = await buildWithBudget(undefined);
    expect(full).toHaveLength(1);
    expect(full[0]?.budgetSkips).toBe(0);
    expect(full[0]?.fetches).toBeGreaterThanOrEqual(2);
  });

  it("the reported stats match the source's own counters (fetches + budgetSkips)", async () => {
    const capped = await buildWithBudget(2);
    expect(capped[0]?.fetches).toBeLessThanOrEqual(2);
    // 3 seed pages demanded, budget 2 -> at least one skip.
    expect(capped[0]?.budgetSkips).toBeGreaterThan(0);
    expect(ARXIV_CRAWL_DELAY_MS).toBe(15_000);
    expect(
      existsSync(join(tmpDirs[tmpDirs.length - 1] as string, "arxiv_html_contexts.json")),
    ).toBe(true);
  });
});
