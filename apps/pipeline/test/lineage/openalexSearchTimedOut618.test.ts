/**
 * #618 / #558 D6: OpenAlex stops a search after 5 s and answers 200 with
 * the works found so far plus `meta.timed_out: true`. The theme seed
 * search and the collect search log one WARN line for it. Logging only:
 * the returned works are the same with and without the flag. No network.
 */
import { describe, expect, it } from "vitest";
import type { HttpResponseLike } from "../../src/collect/http/requestWithRetry.js";
import { OpenAlexSource } from "../../src/collect/sources/openalex.js";
import {
  discoverSeedsViaOpenalex,
  openalexSearchTimedOut,
} from "../../src/lineage/theme/openalexFetch.js";

function jsonResp(body: unknown): HttpResponseLike {
  return { status: 200, headers: new Headers(), json: async () => body } as HttpResponseLike;
}

const seedWork = {
  id: "https://openalex.org/W1",
  title: "Prompt Tuning",
  display_name: "Prompt Tuning",
  publication_year: 2021,
  cited_by_count: 10,
  authorships: [],
};

const collectWork = {
  id: "https://openalex.org/W2",
  title: "Sample Work",
  display_name: "Sample Work",
  publication_date: "2026-04-10",
  publication_year: 2026,
  authorships: [{ author: { display_name: "Alice" }, institutions: [] }],
  primary_location: {},
  open_access: {},
};

describe("openalexSearchTimedOut", () => {
  it("is true only for meta.timed_out === true", () => {
    expect(openalexSearchTimedOut({ meta: { timed_out: true }, results: [] })).toBe(true);
    expect(openalexSearchTimedOut({ meta: { timed_out: false } })).toBe(false);
    expect(openalexSearchTimedOut({ meta: { count: 3 } })).toBe(false);
    expect(openalexSearchTimedOut({ meta: "timed_out" })).toBe(false);
    expect(openalexSearchTimedOut([])).toBe(false);
    expect(openalexSearchTimedOut(null)).toBe(false);
  });
});

describe("theme seed search (#618)", () => {
  async function run(meta: unknown) {
    const warn: string[] = [];
    const out = await discoverSeedsViaOpenalex(
      { query: "Prompt Tuning", topN: 5, sinceYear: null },
      {
        fetchImpl: async () => jsonResp({ meta, results: [seedWork] }),
        sleep: async () => {},
        logger: { warn: (m: string) => warn.push(m) },
      },
    );
    return { out, warn };
  }

  it("logs one warning for a timed-out search and keeps the partial results", async () => {
    const cut = await run({ timed_out: true, count: 1 });
    const full = await run({ count: 1 });
    expect(cut.out).toEqual(full.out);
    expect(cut.warn.filter((l) => l.startsWith("openalex search timed out:"))).toEqual([
      'openalex search timed out: query="Prompt Tuning" returned=1 (meta.timed_out; partial results used as-is)',
    ]);
    expect(full.warn.filter((l) => l.includes("timed out"))).toEqual([]);
  });
});

describe("collect search (#618)", () => {
  async function run(meta: unknown) {
    const warn: string[] = [];
    const src = new OpenAlexSource(
      { delaySeconds: 0 },
      {
        fetchImpl: async () => jsonResp({ meta, results: [collectWork] }),
        sleep: async () => {},
        logger: { warn: (m: string) => warn.push(m) },
      },
    );
    const out = await src.search("kw", "2026-01-01", 10);
    return { out, warn };
  }

  it("logs one warning for a timed-out search and keeps the outcome", async () => {
    const cut = await run({ timed_out: true });
    const full = await run({});
    expect(cut.out).toEqual(full.out);
    expect(cut.warn).toEqual([
      'openalex search timed out: keyword="kw" returned=1 (meta.timed_out; partial results used as-is)',
    ]);
    expect(full.warn).toEqual([]);
  });
});
