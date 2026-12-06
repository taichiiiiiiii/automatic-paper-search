/**
 * #668: the generate step's time table in the log — S2 waits (pacer,
 * 429 / other backoff, HTTP), the arXiv demand path's waits, and one mark
 * per pass. Log only: the lineage, caches and decision counters are those
 * of a build without the lines (the lines are new; nothing reads them).
 *
 * No network, virtual clocks.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import { ArxivHtmlContextSource } from "../../../src/lineage/theme/arxivHtmlSource.js";
import { type BuildThemeLineageDeps, buildThemeLineage } from "../../../src/lineage/theme/build.js";
import { S2CitationSource, s2TimeFields } from "../../../src/lineage/theme/s2Citations.js";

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

function jsonResp(status: number, body: unknown): HttpResponseLike {
  return { status, headers: new Headers(), json: async () => body } as HttpResponseLike;
}

/** A virtual clock: `sleep` and request latency move it forward. */
function virtualClock() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("S2CitationSource time telemetry (#668)", () => {
  it("adds pacer waits, 429 and 5xx backoffs and HTTP time, and prints them in one line", async () => {
    const clock = virtualClock();
    const answers = [429, 429, 200, 503, 200];
    const src = new S2CitationSource(null, {
      fetchImpl: async () => {
        clock.advance(300);
        const status = answers.shift() ?? 200;
        return jsonResp(status, status === 200 ? { data: [] } : {});
      },
      sleep: clock.sleep,
      monotonicNow: clock.now,
      apiKey: "k",
    });
    // Citing paper 1: 429, 429, 200. Citing paper 2: 503, 200.
    await src.lookup({ paperId: "openalex:W1", arxiv_id: "2101.00001" }, { paperId: "x:1" });
    await src.lookup({ paperId: "openalex:W2", arxiv_id: "2101.00002" }, { paperId: "x:1" });
    // Keyed 429: 1 s then 2 s. 503 (keyed, other failures): 2 s.
    expect(src.time.backoff429Ms).toBe(3000);
    expect(src.time.backoffOtherMs).toBe(2000);
    expect(src.time.httpMs).toBe(1500);
    // Every retry came >= 1.25 s after the previous send (300 ms + backoff),
    // and the second paper's first send 300 ms after the first's success:
    // 950 ms of pacer wait.
    expect(src.time.paceWaitMs).toBe(950);
    expect(src.timeLine()).toBe(
      "s2 time: requests=5 pace_wait_s=1.0 backoff_429_s=3.0 backoff_other_s=2.0 http_s=1.5",
    );
    expect(s2TimeFields({ paceWaitMs: 0, backoff429Ms: 0, backoffOtherMs: 0, httpMs: 49 })).toBe(
      "pace_wait_s=0.0 backoff_429_s=0.0 backoff_other_s=0.0 http_s=0.0",
    );
  });

  it("counts network errors as other backoff", async () => {
    const clock = virtualClock();
    let n = 0;
    const src = new S2CitationSource(null, {
      fetchImpl: async () => {
        clock.advance(100);
        n += 1;
        if (n === 1) throw new Error("socket hang up");
        return jsonResp(200, { data: [] });
      },
      sleep: clock.sleep,
      monotonicNow: clock.now,
      apiKey: "k",
    });
    await src.lookup({ paperId: "openalex:W1", arxiv_id: "2101.00001" }, { paperId: "x:1" });
    expect(src.time.backoffOtherMs).toBe(2000);
    expect(src.time.backoff429Ms).toBe(0);
    expect(src.time.httpMs).toBe(200);
  });
});

describe("ArxivHtmlContextSource time telemetry (#668)", () => {
  it("adds the demand path's pacer wait, blocked time and HTTP time", async () => {
    const clock = virtualClock();
    const src = new ArxivHtmlContextSource(null, {
      fetchText: async () => {
        clock.advance(1_000);
        return { status: 404, text: async () => "" };
      },
      sleep: clock.sleep,
      monotonicNow: clock.now,
      crawlDelayMs: 15_000,
    });
    const cited = { paperId: "x:1", title: "One" };
    await src.contexts("2101.00001", cited);
    clock.advance(4_000); // other work between two pairs
    await src.contexts("2101.00002", cited);
    // Second request: 15 s after the first start = 10 s of pacer wait.
    expect(src.time.requests).toBe(2);
    expect(src.time.httpMs).toBe(2_000);
    expect(src.time.demandPacerWaitMs).toBe(10_000);
    expect(src.time.demandBlockedMs).toBe(12_000);
    expect(src.timeLine()).toBe(
      "arxiv html time: requests=2 demand_blocked_s=12.0 demand_pacer_wait_s=10.0 http_s=2.0",
    );
    // Kept out of `stats`, which the #605 same-decision checks compare.
    expect(Object.keys(src.stats)).not.toContain("demandBlockedMs");
  });
});

// ---------------------------------------------------------------------------
// The build: one mark per pass, the two time lines, nothing else changes.
// ---------------------------------------------------------------------------

const THEME = "Gate Theme";
function s2Paper(pid: string, title: string, year: number, cites: number, arxivId: string) {
  return {
    paperId: pid,
    title,
    year,
    venue: "NeurIPS",
    citationCount: cites,
    abstract: `${title}. We study the gate theme in depth with new methods and results.`,
    authors: [{ name: "Author Z" }],
    externalIds: { ArXiv: arxivId },
  };
}
const sha = (n: number) => n.toString(16).padStart(40, "a");
const SEEDS = [
  s2Paper(sha(1), "Gate Theme Seed One", 2021, 300, "2301.00011"),
  s2Paper(sha(2), "Gate Theme Seed Two", 2022, 200, "2301.00012"),
];
const PARENTS = [
  s2Paper(sha(4), "Gate Theme Foundations Revisited", 2018, 120, "1801.00001"),
  s2Paper(sha(5), "A Gate Theme Benchmark Study", 2018, 400, "1801.00002"),
];

async function runBuild(): Promise<{ lineage: string; logs: string[] }> {
  const docsRoot = tmp("tb668-docs-");
  const cacheDir = tmp("tb668-cache-");
  const logs: string[] = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
  const fakeSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  let settled = false;
  const deps: BuildThemeLineageDeps = {
    fetchImpl: async (url) => {
      await fakeSleep(500);
      const seed = SEEDS.find((s) => url.includes(s.paperId) || url.includes(s.externalIds.ArXiv));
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
    logger: { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) },
    buildProvider: () => {
      throw new Error("no LLM in this test");
    },
    s2Citations: { cachePath: join(cacheDir, "s2_references.json") },
    arxivHtml: {
      cachePath: join(cacheDir, "arxiv_html_contexts.json"),
      fetchText: async () => {
        await fakeSleep(1_000);
        return { status: 404, text: async () => "" };
      },
    },
  };
  const p = buildThemeLineage(
    {
      theme: THEME,
      depth: 1,
      seedsCount: 2,
      width: 4,
      sinceYear: null,
      lineageLlm: "off" as const,
    },
    deps,
  ).finally(() => {
    settled = true;
  });
  p.catch(() => {});
  for (let i = 0; !settled && i < 100_000; i++) await vi.advanceTimersToNextTimerAsync();
  const out = await p;
  vi.useRealTimers();
  return { lineage: readFileSync(out, "utf8"), logs };
}

describe("buildThemeLineage time marks (#668)", () => {
  it("logs one mark per pass in order and the S2 / arXiv time lines", async () => {
    const { lineage, logs } = await runBuild();
    expect(JSON.parse(lineage).nodes.length).toBeGreaterThan(0);
    const marks = logs.filter((m) => m.startsWith("phase: "));
    expect(marks.map((m) => m.replace(/ done.*/, ""))).toEqual([
      "phase: ancestors",
      "phase: descendants",
      "phase: cross-node",
    ]);
    for (const m of marks) {
      expect(m).toMatch(
        /^phase: [a-z-]+ done \(nodes=\d+ edges=\d+\); s2 requests=\d+ 429=\d+; arxiv fetches=\d+$/,
      );
    }
    expect(
      logs.some((m) => /^s2 time: requests=\d+ pace_wait_s=[\d.]+ backoff_429_s=/.test(m)),
    ).toBe(true);
    expect(logs.some((m) => /^arxiv html time: requests=\d+ demand_blocked_s=/.test(m))).toBe(true);
    // The time lines come right after their summary lines.
    const s2At = logs.findIndex((m) => m.startsWith("s2 429 telemetry:"));
    expect(logs[s2At + 1]).toMatch(/^s2 time: /);
    const axAt = logs.findIndex((m) => m.startsWith("arxiv html summary:"));
    expect(logs[axAt + 1]).toMatch(/^arxiv html time: /);
  });
});
