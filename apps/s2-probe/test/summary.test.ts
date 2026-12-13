import { describe, expect, it } from "vitest";
import { runArm } from "../scripts/arm-g.mjs";
import { runSequence, SEQUENCE } from "../shared/orchestrate.mjs";
import { formatTable, judge, median, summarize } from "../shared/summary.mjs";

const rows = (statuses: number[], lat = 100) =>
  statuses.map((status, index) => ({ index, status, durationMs: lat + index }));

describe("summarize", () => {
  it("429 rate, requests until first 429, median latency", () => {
    const s = summarize(rows([200, 200, 429, 200, 429]));
    expect(s.n).toBe(5);
    expect(s.n429).toBe(2);
    expect(s.rate429).toBeCloseTo(0.4);
    expect(s.firstRequest429).toBe(3);
    expect(s.medianLatencyMs).toBe(102);
    expect(s.statusCounts).toEqual({ 200: 3, 429: 2 });
  });
  it("no 429 -> null first; empty -> null rate; order-independent", () => {
    expect(summarize(rows([200, 200])).firstRequest429).toBeNull();
    expect(summarize([]).rate429).toBeNull();
    expect(summarize([...rows([200, 429])].reverse()).firstRequest429).toBe(2);
  });
  it("achieved median start-to-start spacing per block", () => {
    const starts = [0, 1250, 2600, 3850, 5100];
    const s = summarize(
      starts.map((startedAt, index) => ({ index, status: 200, durationMs: 9, startedAt })),
    );
    expect(s.medianSpacingMs).toBe(1250);
    expect(summarize(rows([200])).medianSpacingMs).toBeNull();
    expect(summarize(rows([200, 200])).medianSpacingMs).toBeNull(); // no startedAt
    const t = formatTable([{ g: s, c: s }]);
    expect(t).toContain("spacing ms");
    expect(t).toContain("1250");
  });
  it("median handles even counts and ignores nulls", () => {
    expect(median([10, 20, 30, 40])).toBe(25);
    expect(median([null as unknown as number, 5])).toBe(5);
    expect(median([])).toBeNull();
  });
});

describe("judge / table", () => {
  const mk = (rate: number) =>
    summarize(rows(Array.from({ length: 10 }, (_, i) => (i < rate * 10 ? 429 : 200))));
  it("C lower by >= 20 points in all three pairs", () => {
    const pairs = [0, 1, 2].map(() => ({ g: mk(0.5), c: mk(0.2) }));
    expect(judge(pairs).verdict).toMatch(/^C-lower-in-all-pairs/);
  });
  it("otherwise no consistent difference; missing data is incomplete", () => {
    expect(
      judge([
        { g: mk(0.5), c: mk(0.2) },
        { g: mk(0.3), c: mk(0.3) },
        { g: mk(0.5), c: mk(0.2) },
      ]).verdict,
    ).toMatch(/^no-consistent/);
    expect(judge([{ g: summarize([]), c: mk(0.1) }]).verdict).toBe("incomplete");
  });
  it("table lists both arms per pair", () => {
    const t = formatTable([{ g: mk(0.5), c: mk(0.2) }]);
    expect(t.split("\n")).toHaveLength(3);
    expect(t).toContain("50.0%");
  });
});

describe("runSequence", () => {
  it("runs G,C,G,C,G,C strictly one at a time with 3 min gaps", async () => {
    const events: string[] = [];
    let inFlight = 0;
    let max = 0;
    const block = (arm: string) => async () => {
      inFlight++;
      max = Math.max(max, inFlight);
      events.push(`start ${arm}`);
      await Promise.resolve();
      events.push(`end ${arm}`);
      inFlight--;
      return { rows: rows([200, arm === "G" ? 429 : 200]) };
    };
    const gaps: number[] = [];
    const out = await runSequence({
      preflight: async () => [],
      poll: async () => [],
      abort: async () => {},
      pollSleep: () => new Promise<void>(() => {}),
      runG: block("G"),
      runC: block("C"),
      sleep: async (ms) => {
        events.push("sleep");
        gaps.push(ms);
      },
    });
    expect(SEQUENCE).toEqual(["G", "C", "G", "C", "G", "C"]);
    expect(max).toBe(1);
    expect(events.filter((e) => e.startsWith("start")).map((e) => e.slice(6))).toEqual(SEQUENCE);
    expect(gaps).toEqual([180_000, 180_000, 180_000, 180_000, 180_000]);
    // an end is always followed by sleep before the next start
    expect(events.join(",")).toContain("end G,sleep,start C");
    expect(out.pairs).toHaveLength(3);
    expect(out.judgement.verdict).toMatch(/^C-lower/);
  });
});

describe("arm G", () => {
  it("sends 96 requests, never retries a 429, keeps start-to-start 1.25 s", async () => {
    let t = 0;
    const sleeps: number[] = [];
    const urls: string[] = [];
    const out = await runArm({
      keys: { s2ApiKey: "k" },
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
      fetchImpl: (async (url: string) => {
        urls.push(url);
        t += 30;
        return new Response("x", { status: 429, headers: { "retry-after": "1" } });
      }) as unknown as typeof fetch,
    });
    expect(urls).toHaveLength(96);
    expect(new Set(urls).size).toBe(96);
    expect(sleeps).toHaveLength(95);
    expect(sleeps.every((s: number) => s === 1220)).toBe(true);
    expect(out.summary.n429).toBe(96);
    expect(out.summary.firstRequest429).toBe(1);
  });
});
