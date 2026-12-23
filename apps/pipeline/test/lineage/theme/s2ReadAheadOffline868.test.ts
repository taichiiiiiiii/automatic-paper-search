/**
 * #868: an offline replay of a capture with many S2 429s asked for S2
 * requests the capture never sent (exit 7). The #669 reference-list
 * read-ahead sends only inside idle windows of the walk measured on the
 * clock, so WHICH requests it sends depends on how long the walk's waits
 * really last — the networked capture and the instant replay differ there.
 * Offline capture / replay therefore run without it (the walk sends each
 * list itself; #669 pins that the output is the same).
 *
 * No network: every fetch is injected; time is vitest's fake clock.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import { s2ReadAheadForRun } from "../../../src/lineage/theme/cli.js";
import { S2CitationSource } from "../../../src/lineage/theme/s2Citations.js";

afterEach(() => {
  vi.useRealTimers();
});

async function onFakeClock(work: () => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-12-22T00:00:00Z"));
  let settled = false;
  const p = work().finally(() => {
    settled = true;
  });
  p.catch(() => {});
  for (let i = 0; !settled && i < 100_000; i++) await vi.advanceTimersToNextTimerAsync();
  await p;
  vi.useRealTimers();
}

const fakeSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const jsonResp = (status: number, body: unknown): HttpResponseLike =>
  ({ status, headers: new Headers(), json: async () => body }) as HttpResponseLike;

const citing = (n: number, arxiv: string) => ({
  paperId: `openalex:WC${n}`,
  title: `Citing Paper Number ${n} on Experts`,
  arxiv_id: arxiv,
});
const CITED = { paperId: "openalex:WX1", title: "Sparse Gates", doi: "10.1/x1" };

/**
 * The same walk with the same S2 answers, only the length of one walk wait
 * differs (an arXiv pacer wait / a 429 backoff: on the network it lasts
 * what the capture measured, in a replay what the replay measures). The
 * walk queues two citing papers for the read-ahead, announces its wait,
 * then looks up only the first one. Returns the URLs sent.
 */
async function walk(readAhead: boolean, idleMs: number): Promise<string[]> {
  const sent: string[] = [];
  await onFakeClock(async () => {
    const src = new S2CitationSource(null, {
      fetchImpl: async (url) => {
        sent.push(url.replace(/\?.*$/, ""));
        await fakeSleep(150);
        return jsonResp(200, { data: [] });
      },
      sleep: fakeSleep,
      monotonicNow: () => Date.now(),
      apiKey: "k",
    });
    if (readAhead) src.startReadAhead();
    src.readAhead([citing(1, "2101.00001"), citing(2, "2101.00002")]);
    src.noteWalkIdle(idleMs);
    await fakeSleep(idleMs);
    await src.lookup(citing(1, "2101.00001"), CITED);
    src.closeReadAhead();
  });
  return sent;
}

describe("#868: the S2 read-ahead picks its requests by the clock", () => {
  it("with the read-ahead, the same answers give different requests when a wait lasts differently", async () => {
    // A short wait (shorter than the read-ahead margin): nothing extra.
    const short = await walk(true, 1_000);
    // A long wait (e.g. a 429 backoff or an arXiv pacer wait that lasted
    // longer): the read-ahead also fetches paper 2, which the walk never
    // looks up — a request a replay of the short run does not hold (exit 7).
    const long = await walk(true, 10_000);
    expect(short).not.toEqual(long);
    expect(long.some((u) => u.includes("2101.00002"))).toBe(true);
    expect(short.some((u) => u.includes("2101.00002"))).toBe(false);
  });

  it("without it, the requests are the walk's alone, whatever the waits", async () => {
    const short = await walk(false, 1_000);
    const long = await walk(false, 10_000);
    expect(short).toEqual(long);
    expect(long.every((u) => u.includes("2101.00001"))).toBe(true);
  });
});

describe("#868: s2ReadAheadForRun (CLI wiring)", () => {
  it("is off in an offline capture and in an offline replay", () => {
    for (const offline of ["PAPERPILOT_OFFLINE_CAPTURE", "PAPERPILOT_OFFLINE_REPLAY"]) {
      expect(s2ReadAheadForRun({ [offline]: "/tmp/snap" })).toBe(false);
      expect(s2ReadAheadForRun({ [offline]: "/tmp/snap", PAPERPILOT_S2_READAHEAD: "on" })).toBe(
        false,
      );
    }
  });

  it("is unchanged for a normal (networked) build", () => {
    expect(s2ReadAheadForRun({})).toBe(true);
    expect(s2ReadAheadForRun({ PAPERPILOT_S2_READAHEAD: "off" })).toBe(false);
    // An empty value is not an offline run.
    expect(s2ReadAheadForRun({ PAPERPILOT_OFFLINE_REPLAY: " " })).toBe(true);
  });
});
