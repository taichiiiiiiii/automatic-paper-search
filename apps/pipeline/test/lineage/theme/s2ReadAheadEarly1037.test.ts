/**
 * #1037: the descendants' pairs handed to the S2 read-ahead (#669) at the
 * start, behind a switch that defaults to OFF and is forced off offline.
 *
 *  1. Priority: the walk's own S2 requests go first; an early job (priority
 *     2) never starts while a job of the running passes may start, steps
 *     back for one queued after it (before its first send), holds its
 *     answers in a buffer of its own, and the first early give-up is
 *     dropped (the walk asks itself) and stops further early jobs.
 *  2. The switch: off by default, needs the read-ahead, never offline.
 *  3. The prediction is pure (no fold count, no observer, no mutation).
 *  4. The build: with the same answers, `lineage.json`, both caches, the S2
 *     summary / 429 lines and the warnings are byte-identical with the
 *     read-ahead off, on, and on with early descendants, under several
 *     latency seeds (different completion orders); S2 saw the serial
 *     run's requests plus exactly the counted `wasted_requests`; spacing
 *     stays polite; no rejection is left unhandled and no timer is left.
 *  5. Timing: the read-ahead's hit / miss / unused / extra counts and the
 *     last arXiv request's time reach the CLI timing; a moment is combined
 *     by max, not summed.
 *
 * No network: every fetch is injected; time is vitest's fake clock.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_TIMING_FIELDS_1037 } from "@paperpilot/core/run-timing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import { predictDescendantChildren } from "../../../src/lineage/theme/bfs.js";
import { type BuildThemeLineageDeps, buildThemeLineage } from "../../../src/lineage/theme/build.js";
import { s2EarlyDescendantsForRun } from "../../../src/lineage/theme/cli.js";
import { TitleIdentity } from "../../../src/lineage/theme/dedup.js";
import { RunTimingCollector } from "../../../src/lineage/theme/runTiming.js";
import {
  S2_KEYED_INTERVAL_MS,
  S2_READ_AHEAD_EARLY_ENV,
  S2_READ_AHEAD_PRIORITY_EARLY,
  S2CitationSource,
  s2ReadAheadEarlyEnabled,
} from "../../../src/lineage/theme/s2Citations.js";
import type { TopicEmbedder } from "../../../src/lineage/theme/topicEmbedding.js";
import { setTopicGateDecisionObserver, TopicScope } from "../../../src/lineage/theme/topicScope.js";

const EARLY = S2_READ_AHEAD_PRIORITY_EARLY;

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

/** Runs `work` on the fake clock; also returns the timers still pending
 * once it settled (work left running after it returned). */
async function onFakeClock<T>(
  work: () => Promise<T>,
): Promise<{ value: T; elapsedMs: number; timersLeft: number }> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
  const t0 = Date.now();
  let settled = false;
  const p = work().finally(() => {
    settled = true;
  });
  p.catch(() => {});
  for (let i = 0; !settled && i < 400_000; i++) await vi.advanceTimersToNextTimerAsync();
  const value = await p;
  const elapsedMs = Date.now() - t0;
  const timersLeft = vi.getTimerCount();
  vi.useRealTimers();
  return { value, elapsedMs, timersLeft };
}

const fakeSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function jsonResp(status: number, body: unknown): HttpResponseLike {
  return { status, headers: new Headers(), json: async () => body } as HttpResponseLike;
}

const paper = (name: string, arxiv: string) => ({
  paperId: `openalex:W${name}`,
  title: `Citing Paper ${name} on Gates`,
  arxiv_id: arxiv,
});
const CITED = { paperId: "openalex:WX1", title: "Gate Networks Revisited", doi: "10.1/x1" };

/** A source logging which arXiv id each S2 send was for (`<id>`), with a
 * per-id behaviour (`429` = always 429) and a 500 ms latency. */
function source(opts: { sent: string[]; always429?: Set<string>; maxBuffered?: number }) {
  const starts: number[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const src = new S2CitationSource(null, {
    fetchImpl: async (url) => {
      const id = /ARXIV:(\d+\.\d+)/.exec(url)?.[1] ?? "?";
      opts.sent.push(id);
      starts.push(Date.now());
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await fakeSleep(500);
      inFlight -= 1;
      if (opts.always429?.has(id)) return jsonResp(429, {});
      return jsonResp(200, { data: [] });
    },
    sleep: fakeSleep,
    now: () => new Date("2026-12-01T00:00:00Z"),
    monotonicNow: () => Date.now(),
    apiKey: "k",
  });
  src.startReadAhead(opts.maxBuffered !== undefined ? { maxBuffered: opts.maxBuffered } : {});
  const assertPolite = () => {
    for (let i = 1; i < starts.length; i++)
      expect((starts[i] as number) - (starts[i - 1] as number)).toBeGreaterThanOrEqual(
        S2_KEYED_INTERVAL_MS,
      );
    expect(maxInFlight).toBeLessThanOrEqual(1);
  };
  return { src, assertPolite };
}

const E1 = paper("E1", "2201.00001");
const E2 = paper("E2", "2201.00002");
const E3 = paper("E3", "2201.00003");
const A1 = paper("A1", "1801.00001");
const A2 = paper("A2", "1801.00002");
const W1 = paper("W1", "1901.00001");

// ---------------------------------------------------------------------------
// 1. priority
// ---------------------------------------------------------------------------

describe("#1037 early read-ahead priority", () => {
  it("a job of the running pass queued after an early job goes first (the early job steps back before its first send)", async () => {
    const sent: string[] = [];
    let polite = () => {};
    await onFakeClock(async () => {
      const { src, assertPolite } = source({ sent });
      polite = assertPolite;
      src.readAhead([E1, E2], EARLY);
      // E1 is already waiting for an idle window when the ancestors walk
      // hands over its own paper.
      await fakeSleep(1_000);
      src.readAhead([A1], 0);
      src.noteWalkIdle(60_000);
      await fakeSleep(60_000);
      expect(src.readAheadStats).toMatchObject({ queued: 3, earlyQueued: 2, aborted: 0 });
      src.closeReadAhead();
    });
    expect(sent).toEqual(["1801.00001", "2201.00001", "2201.00002"]);
    polite();
  });

  it("an early job never starts while a job of the running passes may start", async () => {
    const sent: string[] = [];
    await onFakeClock(async () => {
      const { src } = source({ sent });
      src.readAhead([A1, A2], 1);
      src.readAhead([E1], EARLY);
      src.readAhead([W1], 0);
      src.noteWalkIdle(60_000);
      await fakeSleep(60_000);
      src.closeReadAhead();
    });
    // A1 (priority 1) was already running; W1 (priority 0) next; E1 last.
    expect(sent).toEqual(["1801.00001", "1901.00001", "1801.00002", "2201.00001"]);
  });

  it("early answers have a buffer of their own: they never take room from the running pass", async () => {
    const sent: string[] = [];
    await onFakeClock(async () => {
      const { src } = source({ sent, maxBuffered: 1 });
      src.readAhead([E1, E2], EARLY);
      src.noteWalkIdle(60_000);
      await fakeSleep(30_000);
      // One early answer waits; the second early job does not start.
      expect(sent).toEqual(["2201.00001"]);
      // The running pass still gets its full room (2 x maxBuffered).
      src.readAhead([A1, A2], 0);
      await fakeSleep(10_000);
      expect(sent).toEqual(["2201.00001", "1801.00001", "1801.00002"]);
      // The walk takes E1's answer (no request): the early buffer frees.
      const before = sent.length;
      await src.lookup(E1, CITED);
      expect(sent.length).toBe(before);
      src.noteWalkIdle(60_000);
      await fakeSleep(20_000);
      expect(sent).toEqual(["2201.00001", "1801.00001", "1801.00002", "2201.00002"]);
      expect(src.readAheadStats).toMatchObject({ used: 1, earlyUsed: 1 });
      src.closeReadAhead();
    });
  });

  it("the walk's own request goes before a waiting early send (at most the one in flight)", async () => {
    const sent: string[] = [];
    let polite = () => {};
    await onFakeClock(async () => {
      const { src, assertPolite } = source({ sent });
      polite = assertPolite;
      src.readAhead([E1, E2, E3], EARLY);
      src.noteWalkIdle(60_000);
      await fakeSleep(100); // E1 is in flight
      await src.lookup(W1, CITED);
      src.closeReadAhead();
    });
    expect(sent.slice(0, 2)).toEqual(["2201.00001", "1901.00001"]);
    polite();
  });

  it("the first early give-up is dropped (the walk asks itself) and stops further early jobs; the running pass's jobs still run", async () => {
    const sentOn: string[] = [];
    const sentOff: string[] = [];
    const always429 = new Set(["2201.00001"]);
    let onResult: unknown;
    let offResult: unknown;
    let onStats: Record<string, unknown> = {};
    let tries = 0;
    let offStats: Record<string, unknown> = {};
    await onFakeClock(async () => {
      const { src } = source({ sent: sentOn, always429 });
      src.readAhead([E1, E2], EARLY);
      src.noteWalkIdle(900_000);
      await fakeSleep(900_000);
      // E1 gave up (every keyed 429 attempt); E2 never started.
      tries = sentOn.filter((x) => x === "2201.00001").length;
      expect(tries).toBeGreaterThan(1);
      expect(sentOn).not.toContain("2201.00002");
      expect(src.readAheadStats).toMatchObject({
        aborted: 1,
        wastedRequests: tries,
        wasted429: tries,
        earlyQueued: 2,
        earlyUsed: 0,
      });
      // A job of the running pass still runs.
      src.readAhead([A1], 0);
      src.noteWalkIdle(60_000);
      await fakeSleep(60_000);
      expect(sentOn).toContain("1801.00001");
      onResult = await src.lookup(E1, CITED);
      onStats = { ...src.stats };
      src.closeReadAhead();
    });
    await onFakeClock(async () => {
      const off = new S2CitationSource(null, {
        fetchImpl: async (url) => {
          const id = /ARXIV:(\d+\.\d+)/.exec(url)?.[1] ?? "?";
          sentOff.push(id);
          await fakeSleep(500);
          return always429.has(id) ? jsonResp(429, {}) : jsonResp(200, { data: [] });
        },
        sleep: fakeSleep,
        now: () => new Date("2026-12-01T00:00:00Z"),
        monotonicNow: () => Date.now(),
        apiKey: "k",
      });
      offResult = await off.lookup(E1, CITED);
      offStats = { ...off.stats };
    });
    // The walk's own lookup: the same answer and counters as without read-ahead.
    expect(onResult).toEqual(offResult);
    expect(onResult).toMatchObject({ kind: "no_s2_data", reason: "fetch-failed" });
    expect(onStats).toEqual(offStats);
    expect(sentOff.length).toBe(tries);
  });
});

// ---------------------------------------------------------------------------
// 2. the switch
// ---------------------------------------------------------------------------

describe("#1037 switch", () => {
  it("is off by default, needs the read-ahead and is never on in an offline capture / replay", () => {
    expect(S2_READ_AHEAD_EARLY_ENV).toBe("PAPERPILOT_S2_READAHEAD_EARLY_DESCENDANTS");
    expect(s2ReadAheadEarlyEnabled({})).toBe(false);
    for (const v of ["on", "1", "true", "YES", " on "])
      expect(s2ReadAheadEarlyEnabled({ [S2_READ_AHEAD_EARLY_ENV]: v }), v).toBe(true);
    for (const v of ["off", "0", "", "maybe"])
      expect(s2ReadAheadEarlyEnabled({ [S2_READ_AHEAD_EARLY_ENV]: v }), v).toBe(false);
    const on = { [S2_READ_AHEAD_EARLY_ENV]: "on" };
    expect(s2EarlyDescendantsForRun({})).toBe(false);
    expect(s2EarlyDescendantsForRun(on)).toBe(true);
    expect(s2EarlyDescendantsForRun({ ...on, PAPERPILOT_S2_READAHEAD: "off" })).toBe(false);
    expect(s2EarlyDescendantsForRun({ ...on, PAPERPILOT_OFFLINE_REPLAY: "/tmp/snap" })).toBe(false);
    expect(s2EarlyDescendantsForRun({ ...on, PAPERPILOT_OFFLINE_CAPTURE: "/tmp/snap" })).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// 3. the prediction is pure
// ---------------------------------------------------------------------------

describe("#1037 predictDescendantChildren", () => {
  const p = (n: number, title: string, cites: number, extra: Record<string, unknown> = {}) => ({
    paperId: `openalex:W${n}`,
    title,
    abstract: `${title}. A study of gate theme methods.`,
    citationCount: cites,
    year: 2024,
    ...extra,
  });

  it("follows the pass's steps, records nothing and changes no paper", () => {
    const seed = p(1, "Gate Theme Seed One", 500);
    const other = p(2, "Gate Theme Seed Two", 400);
    const scope = TopicScope.forTheme("Gate Theme", {});
    const titles = new TitleIdentity();
    titles.register(seed.paperId, seed);
    titles.register(other.paperId, other);
    const nodes = new Map<string, unknown>([
      [seed.paperId, {}],
      [other.paperId, {}],
    ]);
    const list = [
      p(10, "Gate Theme Transformers", 30),
      p(11, "Gate Theme at Scale", 90, { _is_influential: false }),
      p(12, "Efficient Gate Theme Inference", 60),
      p(10, "Gate Theme Transformers", 30), // a repeat
      { ...p(13, "Gate Theme Without Text", 70), abstract: undefined }, // no gate text
      p(14, "Banana Ripening Dynamics", 80, { abstract: "Fruit." }), // off topic
      { ...seed }, // the seed itself
      p(15, "Gate Theme Seed Two", 10), // another record of seed two
      p(16, "Gate Theme Robustness", 20),
    ];
    const before = JSON.stringify(list);
    const decisions: unknown[] = [];
    const prev = setTopicGateDecisionObserver((d) => decisions.push(d));
    let got: { paperId: string }[];
    try {
      type Args = Parameters<typeof predictDescendantChildren>;
      got = predictDescendantChildren(seed as unknown as Args[0], list as unknown as Args[1], {
        maxSeedCite: 500,
        descWidth: 4,
        scope,
        relevance: { z: (id: string) => (id === "openalex:W14" ? -1 : 2) },
        nodes,
        titles,
      });
    } finally {
      setTopicGateDecisionObserver(prev);
    }
    // influential first by count, then the non-influential; width 4; the
    // record of seed two folds onto it (a known node, admitted as is).
    expect(got.map((c) => c.paperId)).toEqual([
      "openalex:W12",
      "openalex:W10",
      "openalex:W16",
      "openalex:W2",
    ]);
    expect(JSON.stringify(list)).toBe(before);
    expect(decisions).toEqual([]);
    expect(nodes.size).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 4. the build
// ---------------------------------------------------------------------------

const THEME = "Gate Theme";
const sha = (n: number) => n.toString(16).padStart(40, "a");
function s2Paper(n: number, title: string, year: number, cites: number, arxivId: string) {
  const onTopic = /gate theme/i.test(title);
  return {
    paperId: sha(n),
    title,
    year,
    venue: "NeurIPS",
    citationCount: cites,
    abstract: onTopic
      ? `${title}. We study the gate theme in depth with new methods and results.`
      : `${title}. A field study of orchards, harvest timing and storage.`,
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
/** Off-topic papers in the pool: they give the embedding z-scores a spread
 * and are turned away by the gate in every mode. */
const OFF = [
  s2Paper(20, "Banana Ripening Dynamics", 2019, 30, "1901.00020"),
  s2Paper(21, "Orchard Irrigation Schedules", 2023, 20, "2301.00021"),
  s2Paper(22, "Apple Storage Temperatures", 2024, 10, "2401.00022"),
];
const ALL = [...SEEDS, ...PARENTS, ...CHILDREN];

function referencesOf(p: (typeof ALL)[number]) {
  const older = ALL.filter(
    (q) => (q.year < p.year || (q.year === p.year && q.paperId < p.paperId)) && q !== p,
  );
  return [...older.slice(0, 5), OFF[0] as (typeof OFF)[number]].map((q, i) => ({
    citedPaper: q,
    isInfluential: i === 0,
    intents: i % 2 === 0 ? ["methodology"] : [],
    contexts: i % 3 === 0 ? [`We build on ${q.title} [${i + 1}] for our gate model.`] : [],
  }));
}

const embedder: TopicEmbedder = {
  model: "fake/1037",
  revision: "rev1037",
  queryPrefix: "",
  embed: async (texts: readonly string[]) =>
    texts.map((t) => (/gate theme/i.test(t) ? [1, (hash(t) % 100) / 1000] : [0.05, 1])),
};

type Mode = "off" | "on" | "early";

interface BuildRun {
  lineage: string;
  s2Cache: string;
  arxivCache: string;
  s2Summary: string;
  t429: string;
  readAhead: string | undefined;
  warnings: string[];
  sends: number;
  sent429: number;
  elapsedMs: number;
  timersLeft: number;
  timing: Record<string, unknown> | null;
  unhandled: number;
}

async function runBuild(mode: Mode, latencySeed: number): Promise<BuildRun> {
  const docsRoot = tmp("s2early-docs-");
  const cacheDir = tmp("s2early-cache-");
  const infos: string[] = [];
  const attempts = new Map<string, number>();
  const starts: number[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let sends = 0;
  let sent429 = 0;
  let unhandled = 0;
  const onUnhandled = () => {
    unhandled += 1;
  };
  process.on("unhandledRejection", onUnhandled);
  const timing = new RunTimingCollector(() => Date.now());
  try {
    const { value, elapsedMs, timersLeft } = await onFakeClock(async () => {
      const deps: BuildThemeLineageDeps = {
        fetchImpl: async (url) => {
          const citationSource = url.includes("fields=contexts");
          const k = (attempts.get(url) ?? 0) + 1;
          attempts.set(url, k);
          if (citationSource) {
            sends += 1;
            starts.push(Date.now());
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
          }
          // Latency by (URL, attempt), not by call order.
          await fakeSleep(300 + (hash(`${latencySeed}|${url}|${k}`) % 1_500));
          if (citationSource) inFlight -= 1;
          const p = [...ALL, ...OFF].find(
            (s) => url.includes(s.paperId) || url.includes(s.externalIds.ArXiv),
          );
          if (url.includes("/references")) {
            if (p === undefined || OFF.includes(p as (typeof OFF)[number]))
              return jsonResp(200, { data: [] });
            // A deterministic 429 streak per URL (0-4 answers).
            if (citationSource && k <= Number.parseInt(p.paperId.at(-1) as string, 16) % 5) {
              sent429 += 1;
              return jsonResp(429, {});
            }
            return jsonResp(200, { data: referencesOf(p as (typeof ALL)[number]) });
          }
          if (url.includes("/citations")) {
            if (p === undefined || !SEEDS.includes(p as (typeof SEEDS)[number]))
              return jsonResp(200, { data: [] });
            return jsonResp(200, {
              data: [...CHILDREN, OFF[1], OFF[2]].map((c) => ({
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
        topicEmbedder: embedder,
        timing,
        s2Citations: {
          cachePath: join(cacheDir, "s2_references.json"),
          apiKey: "k",
          readAhead: mode !== "off",
          earlyDescendants: mode === "early",
        },
        arxivHtml: {
          cachePath: join(cacheDir, "arxiv_html_contexts.json"),
          fetchText: async (u: string) => {
            await fakeSleep(500 + (hash(`${latencySeed}|${u}`) % 2_000));
            return { status: 404, text: async () => "" };
          },
        },
      };
      const path = await buildThemeLineage(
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
      // Read on the fake clock (the collector's clock).
      return { path, snap: timing.snapshot() as Record<string, unknown> | null };
    });
    for (let i = 1; i < starts.length; i++)
      expect((starts[i] as number) - (starts[i - 1] as number)).toBeGreaterThanOrEqual(
        S2_KEYED_INTERVAL_MS,
      );
    expect(maxInFlight).toBeLessThanOrEqual(1);
    return {
      lineage: readFileSync(value.path, "utf8"),
      s2Cache: readFileSync(join(cacheDir, "s2_references.json"), "utf8"),
      arxivCache: readFileSync(join(cacheDir, "arxiv_html_contexts.json"), "utf8"),
      s2Summary: infos.find((m) => m.startsWith("s2 citations summary")) ?? "",
      t429: (infos.find((m) => m.startsWith("s2 429 telemetry")) ?? "")
        .replace(/ gap_before_429_ms_min\/median=\S+/, "")
        .replace(/ read_ahead_429=\d+$/, ""),
      readAhead: infos.find((m) => m.startsWith("s2 read-ahead:")),
      warnings: infos
        .filter((m) => m.startsWith("W "))
        .map((m) => m.replaceAll(docsRoot, "<docs>").replaceAll(cacheDir, "<cache>")),
      sends,
      sent429,
      elapsedMs,
      timersLeft,
      timing: value.snap,
      unhandled,
    };
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

const field = (line: string | undefined, k: string) =>
  Number(new RegExp(`${k}=(\\d+)`).exec(line ?? "")?.[1] ?? Number.NaN);

describe("buildThemeLineage with early descendants (#1037)", () => {
  it("writes byte-identical output with the read-ahead off, on, and on with early descendants", async () => {
    let earlyUsedSomewhere = false;
    for (const latencySeed of [21, 22, 23, 24]) {
      const off = await runBuild("off", latencySeed);
      const on = await runBuild("on", latencySeed);
      const early = await runBuild("early", latencySeed);
      const lineage = JSON.parse(off.lineage) as { nodes: { id: string }[]; edges: unknown[] };
      // The fixture exercises what it claims: descendants joined, S2 429s.
      expect(lineage.nodes.length).toBeGreaterThanOrEqual(6);
      expect(lineage.edges.length).toBeGreaterThanOrEqual(6);
      expect(JSON.stringify(lineage.nodes)).toContain(CHILDREN[0]?.title);
      expect(JSON.stringify(lineage.nodes)).not.toContain(OFF[1]?.title);
      expect(off.s2Summary).toMatch(/429=[1-9]/);
      expect(off.readAhead).toBeUndefined();
      expect(on.readAhead).not.toMatch(/early_queued/);
      expect(early.readAhead).toMatch(/ early_queued=[1-9]\d* early_used=\d+$/);
      if (field(early.readAhead, "early_used") > 0) earlyUsedSomewhere = true;
      for (const run of [on, early]) {
        expect(run.lineage).toBe(off.lineage);
        expect(run.s2Cache).toBe(off.s2Cache);
        expect(run.arxivCache).toBe(off.arxivCache);
        expect(run.s2Summary).toBe(off.s2Summary);
        expect(run.t429).toBe(off.t429);
        expect(run.warnings).toEqual(off.warnings);
        // What S2 saw = the serial run's requests / 429s + the counted waste.
        expect(run.sends).toBe(
          field(run.s2Summary, "requests") + field(run.readAhead, "wasted_requests"),
        );
        expect(run.sent429).toBe(
          field(run.s2Summary, "429") + field(run.readAhead, "read_ahead_429"),
        );
        expect(run.unhandled).toBe(0);
        // Nothing left running once the build returned (no more than off).
        expect(run.timersLeft).toBeLessThanOrEqual(off.timersLeft);
      }
      expect(off.sends).toBe(field(off.s2Summary, "requests"));
      expect(off.unhandled).toBe(0);
      // 5. timing: the read-ahead counts only when it ran; the last arXiv
      // request's time within the run.
      const offCli = off.timing as Record<string, number>;
      const earlyCli = early.timing as Record<string, number>;
      expect(offCli.s2_readahead_used).toBeUndefined();
      expect(earlyCli.s2_readahead_used).toBe(field(early.readAhead, "used"));
      expect(earlyCli.s2_readahead_missed).toBe(field(early.readAhead, "preempted"));
      expect(earlyCli.s2_readahead_unused).toBe(
        field(early.readAhead, "wasted") + field(early.readAhead, "aborted"),
      );
      expect(earlyCli.s2_readahead_extra).toBe(field(early.readAhead, "wasted_requests"));
      expect(earlyCli.s2_readahead_early_used).toBe(field(early.readAhead, "early_used"));
      for (const run of [off, on, early]) {
        const cli = run.timing as Record<string, number>;
        expect(cli.arxiv_pages).toBeGreaterThan(0);
        expect(cli.arxiv_last_request_ms).toBeGreaterThan(0);
        expect(cli.arxiv_last_request_ms).toBeLessThanOrEqual(run.elapsedMs);
      }
      if (process.env.RA_DEBUG)
        console.log(latencySeed, off.elapsedMs, on.elapsedMs, early.elapsedMs, early.readAhead);
    }
    expect(earlyUsedSomewhere).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. timing collector
// ---------------------------------------------------------------------------

describe("RunTimingCollector (#1037)", () => {
  it("passes the time since the first build's start and keeps the latest moment, not a sum", () => {
    let now = 1_000;
    const c = new RunTimingCollector(() => now);
    const seen: Array<number | undefined> = [];
    c.addProbe((elapsed) => {
      seen.push(elapsed);
      return { arxiv_last_request_ms: 400, s2_readahead_used: 2 };
    });
    c.addProbe(() => ({ arxiv_last_request_ms: 900, s2_readahead_used: 3 }));
    c.start();
    now = 1_500;
    c.start(); // a second build attempt (auto-expand)
    now = 2_000;
    const snap = c.snapshot() as Record<string, number>;
    expect(seen).toEqual([1_000]);
    expect(snap.arxiv_last_request_ms).toBe(900);
    expect(snap.s2_readahead_used).toBe(5);
    expect(CLI_TIMING_FIELDS_1037).toContain("arxiv_last_request_ms");
  });
});
