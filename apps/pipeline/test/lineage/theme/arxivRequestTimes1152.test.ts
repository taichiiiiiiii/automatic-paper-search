/**
 * #1152: the per-request arXiv times in the CLI's `--result-json`
 * (`arxiv_requests`): when each request held its slot, was sent and finished,
 * and whether the walk used the answer. Numbers and fixed words only; the
 * requests themselves, their order and spacing are those of before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArxivHtmlContextSource } from "../../../src/lineage/theme/arxivHtmlSource.js";
import { ArxivPacer } from "../../../src/lineage/theme/arxivPacer.js";
import { arxivRequestRows, RunTimingCollector } from "../../../src/lineage/theme/runTiming.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const clock = (): number => performance.now();
const CITED = { paperId: "openalex:W9", title: "A Cited Paper" };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => {
  vi.useRealTimers();
});

/** A source behind a pacer whose global gate takes 500 ms per slot. */
function setup(): { source: ArxivHtmlContextSource; sent: string[]; slots: () => number } {
  const sent: string[] = [];
  let slots = 0;
  const pacer = new ArxivPacer({
    sleep,
    clock,
    delayMs: 15_000,
    gate: {
      acquire: async () => {
        await sleep(500);
        slots += 1;
      },
    } as unknown as ConstructorParameters<typeof ArxivPacer>[0]["gate"],
  });
  const source = new ArxivHtmlContextSource(null, {
    fetchText: async (url: string) => {
      sent.push(url.split("/").at(-1) as string);
      await sleep(1_000);
      return { status: 404, text: async () => "" };
    },
    sleep,
    monotonicNow: clock,
    pacer,
  });
  return { source, sent, slots: () => slots };
}

describe("arXiv request times (#1152)", () => {
  it("records slot, send, finish and use of demand and prefetched pages", async () => {
    const { source, sent } = setup();
    source.prefetch(["2401.00001", "2401.00002", "2401.00003"]);
    await vi.advanceTimersByTimeAsync(2_000); // page 1 is here
    const walk = (async () => {
      await source.contexts("2401.00001", CITED); // the prefetched answer
      await source.contexts("2401.00009", CITED); // its own request
    })();
    await vi.advanceTimersByTimeAsync(20_000);
    await walk;
    await vi.advanceTimersByTimeAsync(20_000); // page 2, never asked for
    source.stopPrefetch(); // page 3 never held a slot
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual(["2401.00001", "2401.00009", "2401.00002"]);

    const rows = arxivRequestRows(source.requestTimes, clock(), clock());
    expect(rows.map((r) => [r.why, r.used, r.status])).toEqual([
      ["prefetch", true, 404],
      ["demand", true, 404],
      ["prefetch", false, 404],
    ]);
    const t0 = (rows[0]?.queued_ms as number) + 500;
    expect(rows.map((r) => (r.sent_ms as number) - t0)).toEqual([0, 15_500, 31_000]);
    for (const r of rows) {
      expect(r.reserved_ms).toBe(r.sent_ms);
      expect((r.finished_ms as number) - (r.sent_ms as number)).toBe(1_000);
    }
    // Numbers and fixed words only: no id, no URL.
    expect(JSON.stringify(rows)).not.toMatch(/2401|arxiv\.org|http/);
  });

  it("shows a slot that was taken and then not used", async () => {
    const { source, sent, slots } = setup();
    source.prefetch(["2401.00001"]);
    await vi.advanceTimersByTimeAsync(100);
    source.stopPrefetch(); // while the gate is being asked
    await vi.advanceTimersByTimeAsync(5_000);
    expect(slots()).toBe(1);
    expect(sent).toEqual([]);
    expect(arxivRequestRows(source.requestTimes, clock(), clock())).toMatchObject([
      { why: "prefetch", sent_ms: null, finished_ms: null, status: null, used: false },
    ]);
  });

  it("a slot handed to a demand counts once, for the demand", async () => {
    const { source, sent, slots } = setup();
    source.prefetch(["2401.00001"]);
    await vi.advanceTimersByTimeAsync(100);
    const walk = source.contexts("2401.00009", CITED); // arrives during the gate wait
    await vi.advanceTimersByTimeAsync(3_000);
    await walk;
    expect(sent).toEqual(["2401.00009"]);
    expect(slots()).toBe(1);
    expect(
      arxivRequestRows(source.requestTimes, clock(), clock()).map((r) => [r.why, r.reserved_ms]),
    ).toHaveLength(1);
  });

  it("the collector puts every attempt's rows on the first build's clock", () => {
    let now = 1_000;
    const c = new RunTimingCollector(() => now);
    expect(c.arxivRequests()).toEqual([]);
    c.start();
    const base = { why: "demand" as const, status: 200, used: true };
    const row = (at: number) => ({
      ...base,
      queuedAt: at,
      reservedAt: at,
      sentAt: at,
      finishedAt: at + 5,
    });
    // The source's own clock runs 50 000 ahead of the collector's.
    c.addArxivRows((elapsed) => arxivRequestRows([row(51_300)], now + 50_000, elapsed));
    c.addArxivRows((elapsed) => arxivRequestRows([row(51_100)], now + 50_000, elapsed));
    c.addArxivRows(() => {
      throw new Error("a broken source must not fail the run");
    });
    now = 2_000;
    expect(c.arxivRequests().map((r) => [r.sent_ms, r.finished_ms])).toEqual([
      [100, 105],
      [300, 305],
    ]);
  });
});
