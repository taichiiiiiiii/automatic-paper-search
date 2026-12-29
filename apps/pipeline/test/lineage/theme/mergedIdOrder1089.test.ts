/**
 * #1089: a citation of a folded record's id is rewired to the surviving node
 * (#1085). Which edges that gives must not depend on the order the citing
 * papers (or their references) are read in: two papers of the same year can
 * cite each other, one directly and one through the folded id.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import { addCrossNodeEdges, dropReversedEdges } from "../../../src/lineage/theme/bfs.js";
import type { ThemeEdge } from "../../../src/lineage/theme/edges.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TITLES: Record<string, string> = { a: "Alpha Net", b: "Beta Net" };
const MERGES = [
  { merged: "a-arxiv", survivor: "a" },
  { merged: "b-arxiv", survivor: "b" },
  { merged: "b-workshop", survivor: "b" },
];

interface Ref {
  id: string;
  /** S2's intent for this record of the citation; the edge says which one
   * spoke. Default: methodology. */
  intent?: "methodology" | "result";
}

const node = (id: string) => ({
  id,
  title: TITLES[id] as string,
  year: 2017,
  venue: "CVPR",
  venue_tier: "top",
  authors: [],
  kinds: [],
  citation_count: 10,
  github_stars: 0,
  tldr: "",
});

/** The cross-node pass over nodes read in `order`; `lists` = who cites what. */
async function run(order: string[], lists: Record<string, Ref[]>): Promise<ThemeEdge[]> {
  const cacheDir = mkdtempSync(join(tmpdir(), "merged-order-"));
  tmpDirs.push(cacheDir);
  const nodes = new Map(order.map((id) => [id, node(id)]));
  const edges: ThemeEdge[] = [];
  await addCrossNodeEdges(
    nodes as unknown as Parameters<typeof addCrossNodeEdges>[0],
    edges,
    { provider: null, strictMode: "off", versionMerges: MERGES },
    {
      fetchImpl: async (url: string): Promise<HttpResponseLike> => {
        const citing = /\/([^/]+)\/references/.exec(url)?.[1] ?? "";
        const data = (lists[citing] ?? []).map((r) => ({
          citedPaper: {
            paperId: r.id,
            title: TITLES[r.id.split("-")[0] as string],
            year: 2017,
            citationCount: 10,
            abstract: "a".repeat(80),
            authors: [],
            externalIds: {},
          },
          isInfluential: true,
          intents: [r.intent ?? "methodology"],
        }));
        return { status: 200, headers: new Headers(), json: async () => ({ data }) };
      },
      cacheDir,
      sleep: async () => {},
      logger: { warn: () => {} },
    },
  );
  // As the build does before it writes the lineage.
  return dropReversedEdges(nodes, edges).edges;
}

const pairs = (edges: ThemeEdge[]) => edges.map((e) => `${e.src}>${e.dst}`);

describe("rewired citations do not depend on the reading order (#1089)", () => {
  // The 2-cycle rule alone also gives this answer; the next case is the one
  // that depended on the order.
  it("a direct citation wins over a rewired one in the other direction", async () => {
    // b cites a directly; a cites b only through the folded id.
    const lists = { a: [{ id: "b-arxiv" }], b: [{ id: "a" }] };
    expect(pairs(await run(["b", "a"], lists))).toEqual(["a>b"]);
    expect(pairs(await run(["a", "b"], lists))).toEqual(["a>b"]);
  });

  it("...also when the direct one would lose the tie-break of a 2-cycle", async () => {
    // a cites b directly: b>a sorts after the rewired a>b.
    const lists = { a: [{ id: "b" }], b: [{ id: "a-arxiv" }] };
    expect(pairs(await run(["a", "b"], lists))).toEqual(["b>a"]);
    expect(pairs(await run(["b", "a"], lists))).toEqual(["b>a"]);
  });

  it("two rewired citations in opposite directions give one edge, the same one", async () => {
    const lists = { a: [{ id: "b-arxiv" }], b: [{ id: "a-arxiv" }] };
    const first = await run(["a", "b"], lists);
    expect(first).toHaveLength(1);
    expect(await run(["b", "a"], lists)).toEqual(first);
  });

  it("one paper citing several ids of a work gives the same edge in any list order", async () => {
    const refs: Ref[] = [{ id: "b-workshop" }, { id: "b-arxiv", intent: "result" }];
    const first = await run(["a", "b"], { a: refs });
    expect(pairs(first)).toEqual(["b>a"]);
    expect(await run(["a", "b"], { a: [...refs].reverse() })).toEqual(first);
    // The direct citation speaks for the pair, wherever it is listed.
    const direct = await run(["a", "b"], { a: [{ id: "b", intent: "result" }] });
    const withFolded: Ref[] = [{ id: "b-arxiv" }, { id: "b", intent: "result" }];
    expect(await run(["a", "b"], { a: withFolded })).toEqual(direct);
    expect(await run(["a", "b"], { a: [...withFolded].reverse() })).toEqual(direct);
  });
});
