/**
 * #558 §6: OpenAlex `concepts` are deprecated and frozen, so the eval
 * candidate collector (`collectRelevanceCandidates.ts`, a research tool, not
 * the generator) no longer asks for them:
 *  (a) the works `select` has no `concepts`,
 *  (b) no `/concepts?search=` request is sent,
 *  (c) neither a candidate nor `openalex_search` carries a `concepts` key
 *      (the key is gone, not `[]`: the eval CLI's #582 guard counts a missing
 *      key as "no data" and exits 2 instead of scoring an empty list as 0).
 * Everything else (title, abstract, topics, keywords, …) is pinned to the
 * pre-change output for one synthetic work. No test reaches the network.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchWorks,
  searchThemeVocabulary,
  slimWork,
} from "../../../src/lineage/theme/eval/collectRelevanceCandidates.js";

const dirs: string[] = [];
function args() {
  const cacheDir = mkdtempSync(join(tmpdir(), "oa-concepts-558-"));
  dirs.push(cacheDir);
  return { cacheDir, mailto: "unused@example.org", out: "unused.json", cites: 16 };
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function stubFetch(bodyFor: (url: string) => unknown): string[] {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify(bodyFor(String(url))), { status: 200 });
    }),
  );
  return urls;
}

const WORK = {
  id: "https://openalex.org/W123",
  doi: "https://doi.org/10.1/x",
  display_name: "Attention Is All You Need",
  publication_year: 2017,
  type: "article",
  cited_by_count: 42,
  abstract_inverted_index: { The: [0], dominant: [1], models: [2] },
  topics: [
    {
      id: "https://openalex.org/T1",
      display_name: "Transformers",
      score: 0.9,
      subfield: { display_name: "Artificial Intelligence" },
      field: { display_name: "Computer Science" },
    },
  ],
  concepts: [
    { id: "https://openalex.org/C1", display_name: "Deep learning", level: 1, score: 0.5 },
  ],
  keywords: [{ display_name: "attention", score: 0.7 }],
};

/** slimWork's output for WORK before #558, minus the `concepts` key. */
const EXPECTED_SLIM = {
  openalex: "W123",
  doi: "https://doi.org/10.1/x",
  arxiv: null,
  title: "Attention Is All You Need",
  year: 2017,
  type: "article",
  cited_by_count: 42,
  abstract: "The dominant models",
  topics: [
    {
      id: "T1",
      name: "Transformers",
      score: 0.9,
      subfield: "Artificial Intelligence",
      field: "Computer Science",
    },
  ],
  keywords: [{ name: "attention", score: 0.7 }],
};

describe("#558 collectRelevanceCandidates drops OpenAlex concepts", () => {
  it("(a) the works select asks for no concepts, other fields stay", async () => {
    const urls = stubFetch(() => ({ results: [WORK] }));
    const works = await fetchWorks(["openalex:W123"], args());
    expect(urls).toHaveLength(1);
    const select = new URL(urls[0]!).searchParams.get("select")?.split(",") ?? [];
    expect(select).not.toContain("concepts");
    expect(select).toEqual([
      "id",
      "doi",
      "ids",
      "display_name",
      "publication_year",
      "type",
      "cited_by_count",
      "abstract_inverted_index",
      "primary_topic",
      "topics",
      "keywords",
    ]);
    expect(works.get("W123")?.display_name).toBe("Attention Is All You Need");
  });

  it("(b, c) theme search sends no /concepts request and has no concepts key", async () => {
    const urls = stubFetch((url) => ({
      results: [
        {
          id: `https://openalex.org/${url.includes("/topics") ? "T9" : "K9"}`,
          display_name: "Mixture of Experts",
          works_count: 10,
          subfield: { display_name: "Artificial Intelligence" },
          level: 2,
        },
      ],
    }));
    const search = await searchThemeVocabulary("Mixture of Experts", args());
    expect(urls.filter((u) => u.includes("/concepts"))).toEqual([]);
    expect(urls.map((u) => new URL(u).pathname)).toEqual(["/topics", "/keywords"]);
    expect(Object.keys(search)).toEqual(["topics", "keywords"]);
    expect(search).not.toHaveProperty("concepts");
    expect(search.topics).toEqual([
      {
        id: "T9",
        name: "Mixture of Experts",
        works_count: 10,
        subfield: "Artificial Intelligence",
        level: 2,
      },
    ]);
  });

  it("(c) a candidate has no concepts key; everything else is unchanged", () => {
    const slim = slimWork(WORK);
    expect(slim).not.toHaveProperty("concepts");
    expect(slim).toEqual(EXPECTED_SLIM);
  });
});
