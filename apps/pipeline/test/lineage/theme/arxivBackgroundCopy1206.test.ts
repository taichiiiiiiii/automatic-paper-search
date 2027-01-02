/**
 * #1206: a pair whose arXiv page is read beside the walk keeps the two paper
 * records as they were when it was asked (`bfs.ts::classifyPair`). A later step
 * may change a node in place; the late relation must not show it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import type { DerivedEdge } from "../../../src/lineage/classify/classify.js";
import type { FetchRelatedDeps } from "../../../src/lineage/shared/fetchRelated.js";
import type { ThemeGraphNode } from "../../../src/lineage/shared/node.js";
import { ArxivBackground } from "../../../src/lineage/theme/arxivBackground.js";
import {
  type AddCrossNodeEdgesOptions,
  addCrossNodeEdges,
} from "../../../src/lineage/theme/bfs.js";
import type { ThemeEdge } from "../../../src/lineage/theme/edges.js";
import {
  newS2RelationStats,
  type S2RelationContext,
} from "../../../src/lineage/theme/s2Relations.js";

const cacheDir = mkdtempSync(join(tmpdir(), "late-copy-"));
afterAll(() => rmSync(cacheDir, { recursive: true, force: true }));

it("copy: a record changed after the pair was asked does not show in its late relation", async () => {
  const node = (id: string, title: string, year: number) => ({
    id,
    title,
    year,
    venue: "X",
    authors: [{ name: "Ada Turing" }],
    kinds: [],
    citation_count: 9,
    github_stars: 0,
    tldr: "",
  });
  const older = node("openalex:W1", "Old Gate Title", 2018);
  const newer = node("openalex:W2", "New Gate Title", 2020);
  const nodes = new Map([older, newer].map((n) => [n.id, n as unknown as ThemeGraphNode]));
  const edges: ThemeEdge[] = [];
  let open = () => {};
  const gate = new Promise<void>((r) => {
    open = r;
  });
  const html = {
    stats: { fetches: 0, strongEdges: 0 },
    needsFetch: () => true,
    contexts: async () => {
      await gate;
      return {
        kind: "contexts",
        contexts: ["Our method builds on Turing et al. (2018), which introduced the gate."],
        arxiv: "2001.00002",
        version: "v1",
        bib: "b1",
      };
    },
  };
  const queue = new ArxivBackground<DerivedEdge>({ clock: () => 0 });
  const s2 = {
    source: {
      lookup: async () => ({
        kind: "pair",
        signals: { found: true, intents: [], contexts: [], isInfluential: null },
      }),
      arxivIdOf: async () => "2001.00002",
      referenceListMissing: () => false,
    },
    provider: null,
    stats: newS2RelationStats(),
    arxivHtml: html,
    arxivBackground: queue,
  } as unknown as S2RelationContext;
  await addCrossNodeEdges(
    nodes,
    edges,
    {
      provider: null,
      strictMode: "off",
      s2Relations: s2,
      apiCitations: true,
    } as unknown as AddCrossNodeEdgesOptions,
    {
      primarySource: "openalex",
      fetchImpl: async (u: string) => {
        const w1 = {
          id: "https://openalex.org/W1",
          title: "Old Gate Title",
          display_name: "Old Gate Title",
          publication_year: 2018,
          cited_by_count: 9,
          type: "article",
          ids: { openalex: "https://openalex.org/W1" },
          authorships: [{ author: { display_name: "Ada Turing" } }],
          referenced_works: [],
        };
        return {
          status: 200,
          headers: new Headers(),
          json: async () =>
            /W2/.test(u) && !/filter/.test(u)
              ? {
                  id: "https://openalex.org/W2",
                  title: "New Gate Title",
                  publication_year: 2020,
                  referenced_works: ["https://openalex.org/W1"],
                }
              : /W1/.test(u) && !/filter/.test(u)
                ? w1
                : { meta: { count: 1 }, results: [w1] },
        };
      },
      sleep: async () => {},
      cacheDir,
    } as unknown as FetchRelatedDeps,
  );
  expect(edges).toHaveLength(1);
  expect(edges[0]?.relation).toBe("baseline_only");
  older.title = "CHANGED LATER";
  newer.title = "CHANGED TOO";
  open();
  await queue.settle();
  expect(edges[0]?.relation).not.toBe("baseline_only");
  expect(edges[0]?.rationale).not.toContain("CHANGED");
});
