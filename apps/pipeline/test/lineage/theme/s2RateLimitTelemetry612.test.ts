// #612: with an S2 key about half of the requests still come back 429
// (34/61, 91/169, 7/14 in the run summaries). To tell "S2 sheds load" from
// "our real spacing is tighter than the 1.25 s pacer interval", every 429
// now records whether it carried `Retry-After` (and its value) and the real
// gap since the previous S2 send on the shared pacer. One summary line
// reports it. Waits, attempts and spacing are unchanged (the existing S2
// tests pass as they are), and the line never carries the key, a header
// value other than the parsed seconds, or a URL.
import { describe, expect, it } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import { S2_KEYED_INTERVAL_MS, S2CitationSource } from "../../../src/lineage/theme/s2Citations.js";

const KEY = "fake-s2-key-value-612";

const paper = (i: number): ThemePaper => ({
  paperId: `openalex:W${i}`,
  title: `Paper ${i}`,
  year: 2024,
  venue: "",
  citationCount: 1,
  abstract: "",
  authors: [],
  externalIds: { ArXiv: `2401.0000${i}` },
});
const CITED = paper(0);

type Scripted = { status: number; retryAfter?: string };

/** A fake S2 answering the scripted responses in order (then 200), on a
 * fake monotonic clock that only `sleep` advances. */
function harness(script: Scripted[], apiKey: string | null = KEY) {
  let now = 0;
  const sentAt: number[] = [];
  const keysSeen: string[] = [];
  const sleeps: number[] = [];
  const src = new S2CitationSource(null, {
    fetchImpl: async (_url, init) => {
      sentAt.push(now);
      const k = init?.headers?.["x-api-key"];
      if (k) keysSeen.push(k);
      const next = script.shift() ?? { status: 200 };
      const headers = new Headers();
      if (next.retryAfter !== undefined) headers.set("retry-after", next.retryAfter);
      return {
        status: next.status,
        headers,
        json: async () => ({ data: [] }),
      } as HttpResponseLike;
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    monotonicNow: () => now,
    now: () => new Date(Date.UTC(2026, 11, 2, 0, 0, 0) + now),
    apiKey,
  });
  return { src, sentAt, keysSeen, sleeps };
}

describe("S2 429 telemetry (#612)", () => {
  it("counts 429s, Retry-After presence/max and the real gap before each 429", async () => {
    // 1st lookup: 200 (sets the pacer). 2nd lookup: 429 with Retry-After 3,
    // 429 without, then 200.
    const h = harness([
      { status: 200 },
      { status: 429, retryAfter: "3" },
      { status: 429 },
      { status: 200 },
    ]);
    await h.src.lookup(paper(1), CITED);
    await h.src.lookup(paper(2), CITED);
    // Gaps actually seen by the fake server: 1250 (pacer), 3000 (Retry-After
    // wait), 2000 (keyed 2nd backoff).
    const gaps = h.sentAt.slice(1).map((t, i) => t - (h.sentAt[i] as number));
    expect(gaps).toEqual([S2_KEYED_INTERVAL_MS, 3000, 2000]);
    const t = h.src.rateLimitTelemetry;
    expect(t.count).toBe(2);
    expect(t.retryAfterPresent).toBe(1);
    expect(t.retryAfterMaxS).toBe(3);
    expect(t.gapsBefore429Ms).toEqual([S2_KEYED_INTERVAL_MS, 3000]);
    expect(h.src.rateLimitTelemetryLine()).toBe(
      "s2 429 telemetry: count=2 retry_after_present=1 retry_after_max_s=3 " +
        "gap_before_429_ms_min/median=1250/2125",
    );
    // Same 429 count as the existing summary's `429=`.
    expect(h.src.summary()).toContain("429=2 ");
  });

  it("a 429 on the very first request has no previous send: counted, no gap", async () => {
    const h = harness([{ status: 429 }, { status: 200 }]);
    await h.src.lookup(paper(1), CITED);
    expect(h.src.rateLimitTelemetryLine()).toBe(
      "s2 429 telemetry: count=1 retry_after_present=0 retry_after_max_s=- " +
        "gap_before_429_ms_min/median=-/-",
    );
  });

  it("an HTTP-date Retry-After is read as seconds from now", async () => {
    const h = harness([
      { status: 200 },
      { status: 429, retryAfter: new Date(Date.UTC(2026, 11, 2, 0, 0, 11)).toUTCString() },
      { status: 200 },
    ]);
    await h.src.lookup(paper(1), CITED);
    await h.src.lookup(paper(2), CITED);
    const t = h.src.rateLimitTelemetry;
    expect(t.retryAfterPresent).toBe(1);
    // The 2nd send happens at fake ms 1250, so the date is ~9.75 s away.
    expect(t.retryAfterMaxS).toBeCloseTo(9.75, 2);
  });

  it("an unparseable Retry-After counts as present without a value", async () => {
    const h = harness([{ status: 200 }, { status: 429, retryAfter: "soon" }, { status: 200 }]);
    await h.src.lookup(paper(1), CITED);
    await h.src.lookup(paper(2), CITED);
    expect(h.src.rateLimitTelemetryLine()).toBe(
      "s2 429 telemetry: count=1 retry_after_present=1 retry_after_max_s=- " +
        "gap_before_429_ms_min/median=1250/1250",
    );
  });

  it("loose strings that Date.parse would accept are not read as dates", async () => {
    const h = harness([
      { status: 200 },
      { status: 429, retryAfter: "-1" },
      { status: 429, retryAfter: "120 seconds" },
      { status: 200 },
    ]);
    await h.src.lookup(paper(1), CITED);
    await h.src.lookup(paper(2), CITED);
    expect(h.src.rateLimitTelemetryLine()).toContain("retry_after_present=2 retry_after_max_s=- ");
  });

  it("odd number of gaps: the median is the middle value", async () => {
    const h = harness([
      { status: 200 },
      { status: 429, retryAfter: "5" },
      { status: 429, retryAfter: "2" },
      { status: 429 },
      { status: 200 },
    ]);
    await h.src.lookup(paper(1), CITED);
    await h.src.lookup(paper(2), CITED);
    // gaps before the 429s: 1250, 5000 (RA 5 s), 2000 (RA 2 s ≥ backoff 2 s)
    expect(h.src.rateLimitTelemetry.gapsBefore429Ms).toEqual([1250, 5000, 2000]);
    expect(h.src.rateLimitTelemetryLine()).toContain("retry_after_present=2 retry_after_max_s=5 ");
    expect(h.src.rateLimitTelemetryLine()).toContain("gap_before_429_ms_min/median=1250/2000");
  });

  it("no 429 → count=0 and dashes", async () => {
    const h = harness([]);
    await h.src.lookup(paper(1), CITED);
    expect(h.src.rateLimitTelemetryLine()).toBe(
      "s2 429 telemetry: count=0 retry_after_present=0 retry_after_max_s=- " +
        "gap_before_429_ms_min/median=-/-",
    );
  });

  it("never prints the API key, the raw header or a URL", async () => {
    const h = harness([
      { status: 200 },
      { status: 429, retryAfter: `1 ${KEY}` },
      { status: 429, retryAfter: "2" },
      { status: 200 },
    ]);
    await h.src.lookup(paper(1), CITED);
    await h.src.lookup(paper(2), CITED);
    expect(h.keysSeen.length).toBeGreaterThan(0);
    expect(h.keysSeen.every((k) => k === KEY)).toBe(true);
    const out = `${h.src.rateLimitTelemetryLine()}\n${h.src.summary()}`;
    expect(out).not.toContain(KEY);
    expect(out).not.toContain("x-api-key");
    expect(out).not.toMatch(/https?:\/\//);
    expect(out).not.toContain("?");
  });

  it("pacing and backoff are unchanged by the telemetry", async () => {
    const h = harness([{ status: 200 }, { status: 429 }, { status: 429 }, { status: 200 }]);
    await h.src.lookup(paper(1), CITED);
    await h.src.lookup(paper(2), CITED);
    // pacer 1250, keyed 429 backoff 1000 then 2000 (pacer satisfied after).
    expect(h.sleeps).toEqual([S2_KEYED_INTERVAL_MS, 1000, 250, 2000]);
  });
});
