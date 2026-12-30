/**
 * #1089 (left from the #1101 review): reading-order swaps for the S2 /
 * Crossref list edges, the classics' second walk and the year guard, and the
 * two limits design 41 records. "current behaviour" tests pin an outcome that
 * still depends on the order (or that is otherwise a known limit), so that a
 * change to it is noticed; they do not say it is wanted.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import type { ThemeGraphNode } from "../../../src/lineage/shared/node.js";
import {
  addCrossNodeEdges,
  addInfluentialClassics,
  dropReversedEdges,
  type NodeAdmission,
} from "../../../src/lineage/theme/bfs.js";
import { CrossrefReferenceSource } from "../../../src/lineage/theme/crossrefReferences.js";
import type { ThemeEdge } from "../../../src/lineage/theme/edges.js";
import {
  type OutsideReferenceTally,
  recordOutsideReference,
} from "../../../src/lineage/theme/influentialClassics.js";
import { pruneLowImpactLeaves } from "../../../src/lineage/theme/lowImpact.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import { S2CitationSource } from "../../../src/lineage/theme/s2Citations.js";
import { newS2RelationStats } from "../../../src/lineage/theme/s2Relations.js";
import { TopicScope } from "../../../src/lineage/theme/topicScope.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function cacheDir(): string {
  const d = mkdtempSync(join(tmpdir(), "order-swaps-"));
  tmpDirs.push(d);
  return d;
}

const resp = (status: number, body: unknown): HttpResponseLike => ({
  status,
  headers: new Headers(),
  json: async () => body,
});

function node(id: string, title: string, year: number, extra = {}): ThemeGraphNode {
  return {
    id,
    title,
    year,
    venue: "CVPR",
    venue_tier: "top",
    authors: [],
    kinds: [],
    citation_count: 10,
    github_stars: 0,
    tldr: "",
    ...extra,
  } as unknown as ThemeGraphNode;
}

/** An S2-format reference record (`citedPaper`, `intents`), as `fetchRelated` reads it. */
const ref = (paperId: string, title: string, year: number, intent = "methodology") => ({
  citedPaper: {
    paperId,
    title,
    year,
    citationCount: 10,
    abstract: "a".repeat(80),
    authors: [],
    externalIds: {},
  },
  isInfluential: true,
  intents: [intent],
});
type Ref = ReturnType<typeof ref>;

const openalex = (lists: Record<string, Ref[]>) => ({
  fetchImpl: async (url: string) => {
    const citing = decodeURIComponent(/\/([^/]+)\/references/.exec(url)?.[1] ?? "");
    return resp(200, { data: lists[citing] ?? [] });
  },
  cacheDir: cacheDir(),
  sleep: async () => {},
  logger: { warn: () => {} },
});

const pairs = (edges: readonly ThemeEdge[]) => edges.map((e) => `${e.src}>${e.dst}`);

// ---------------------------------------------------------------------------
// S2 / Crossref reference-list edges
// ---------------------------------------------------------------------------

/** X is read from its OpenAlex list; Y's OpenAlex list is empty, so Y is
 * read from its S2 (or Crossref) list. */
const X = "openalex:W1";
const Y = "openalex:W2";
const X_TITLE = "Alpha Networks for Dense Image Prediction";
const Y_TITLE = "Beta Networks for Dense Image Prediction";
const X_NODE = node(X, X_TITLE, 2017, { arxiv_id: "1701.00001" });
const Y_NODE = node(Y, Y_TITLE, 2017, { arxiv_id: "1701.00002", doi: "10.1109/beta.2017" });
/** A record of Y the build folded into it, under a title of its own. */
const FOLDED_Y = 9;

const WORKS: Record<number, { title: string; refs: number[] }> = {
  1: { title: X_TITLE, refs: [] },
  2: { title: Y_TITLE, refs: [] },
  [FOLDED_Y]: { title: "An Older Draft Under Another Working Title", refs: [] },
};

/** OpenAlex: W1's `referenced_works` are `xRefs`; W2 lists nothing. */
function openalexWorks(xRefs: number[]) {
  const work = (id: number) => ({
    id: `https://openalex.org/W${id}`,
    title: WORKS[id]?.title,
    publication_year: 2017,
    cited_by_count: 10,
    type: "article",
    authorships: [],
    abstract_inverted_index: { [`${"a".repeat(80)}`]: [0] },
    referenced_works: (id === 1 ? xRefs : []).map((r) => `https://openalex.org/W${r}`),
  });
  return {
    fetchImpl: async (url: string) => {
      const u = new URL(url);
      const single = /^\/works\/W(\d+)$/.exec(u.pathname);
      if (single) return resp(200, work(Number(single[1])));
      const ids = (u.searchParams.get("filter") ?? "").replace("openalex:", "").split("|");
      return resp(200, { results: ids.map((i) => work(Number(i.slice(1)))) });
    },
    cacheDir: cacheDir(),
    sleep: async () => {},
    logger: { warn: () => {} },
  };
}

/** Y's list says it cites X, from S2 or (S2 list withheld) from Crossref. */
function listSources(via: "s2" | "crossref") {
  const s2 = new S2CitationSource(null, {
    fetchImpl: async (url: string) => {
      if (!/ARXIV:1701\.00002\/references/.test(url)) return resp(404, null);
      if (via === "crossref") return resp(200, { data: null });
      return resp(200, {
        data: [
          {
            contexts: [],
            intents: [],
            isInfluential: false,
            citedPaper: { paperId: null, title: X_TITLE, externalIds: { ArXiv: "1701.00001" } },
          },
        ],
      });
    },
    sleep: async () => {},
  });
  const crossref =
    via === "crossref"
      ? new CrossrefReferenceSource(null, {
          fetchImpl: async () =>
            resp(200, {
              message: { reference: [{ unstructured: `A. Author. ${X_TITLE}. 2017` }] },
            }),
          sleep: async () => {},
          mailto: null,
        })
      : null;
  return { s2, crossref };
}

async function runWithList(
  via: "s2" | "crossref",
  order: ThemeGraphNode[],
  xRefs: number[],
): Promise<{ raw: string[]; kept: string[] }> {
  const nodes = new Map(order.map((n) => [n.id, n]));
  const edges: ThemeEdge[] = [];
  const { s2, crossref } = listSources(via);
  await addCrossNodeEdges(
    nodes,
    edges,
    {
      provider: null,
      strictMode: "off",
      versionMerges: [{ merged: `openalex:W${FOLDED_Y}`, survivor: Y }],
      apiCitations: true,
      s2Relations: { source: s2, provider: null, stats: newS2RelationStats() },
      crossref,
    },
    openalexWorks(xRefs),
  );
  return { raw: pairs(edges), kept: pairs(dropReversedEdges(nodes, edges).edges) };
}

describe.each(["s2", "crossref"] as const)("%s list edges and the reading order (#1089)", (via) => {
  const xFirst = [X_NODE, Y_NODE];
  const yFirst = [Y_NODE, X_NODE];

  it("the folded citation alone does give an edge (so the next case is a real contest)", async () => {
    // Y's list is not available: only X's citation of the folded record.
    const nodes = new Map(xFirst.map((n) => [n.id, n]));
    const edges: ThemeEdge[] = [];
    await addCrossNodeEdges(
      nodes,
      edges,
      {
        provider: null,
        strictMode: "off",
        versionMerges: [{ merged: `openalex:W${FOLDED_Y}`, survivor: Y }],
        apiCitations: true,
        // Neither S2 nor anyone else has a list for Y.
        s2Relations: {
          source: new S2CitationSource(null, {
            fetchImpl: async () => resp(404, null),
            sleep: async () => {},
          }),
          provider: null,
          stats: newS2RelationStats(),
        },
      },
      openalexWorks([FOLDED_Y]),
    );
    expect(pairs(edges)).toEqual([`${Y}>${X}`]);
  });

  it("a list edge wins over a rewired citation in the other direction, in both orders", async () => {
    for (const order of [xFirst, yFirst]) {
      expect((await runWithList(via, order, [FOLDED_Y])).raw).toEqual([`${X}>${Y}`]);
    }
  });

  it("current behaviour: list edge vs direct OpenAlex citation, same year, X read first -> the list pair is skipped", async () => {
    const got = await runWithList(via, xFirst, [2]);
    expect(got.raw).toEqual([`${Y}>${X}`]);
    expect(got.kept).toEqual([`${Y}>${X}`]);
  });

  it("current behaviour: ... list read first -> both edges, and the other direction is kept", async () => {
    const got = await runWithList(via, yFirst, [2]);
    expect(got.raw).toEqual([`${X}>${Y}`, `${Y}>${X}`]);
    expect(got.kept).toEqual([`${X}>${Y}`]);
  });
});

// ---------------------------------------------------------------------------
// The classics' second walk
// ---------------------------------------------------------------------------

const C1 = "c1";
const C2 = "c2";
const classic = (paperId: string, title: string): ThemePaper => ({
  paperId,
  title,
  citationCount: 12_000,
  year: 2015,
  abstract: "We study dense prediction of images with convolutional networks for every pixel.",
  venue: "CVPR",
  authors: [],
  externalIds: {},
});
const CLASSICS = [
  classic(C1, "Fully Convolutional Networks for Semantic Segmentation"),
  classic(C2, "Deep Convolutional Nets for Semantic Segmentation"),
];

/** `refs[i]` lineage nodes cite CLASSICS[i]: more refs = admitted (and
 * walked) first. */
async function walkClassics(refs: [number, number], lists: Record<string, Ref[]>) {
  const nodes = new Map<string, ThemeGraphNode>();
  for (let i = 0; i < 34; i += 1) {
    const id = `n${String(i).padStart(2, "0")}`;
    nodes.set(id, node(id, `Lineage paper ${id} for semantic segmentation`, 2019));
  }
  const tally: OutsideReferenceTally = new Map();
  CLASSICS.forEach((p, i) => {
    for (let n = 0; n < (refs[i] as number); n += 1) {
      recordOutsideReference(tally, p, `n${String(n).padStart(2, "0")}`);
    }
  });
  const edges: ThemeEdge[] = [];
  const res = await addInfluentialClassics(nodes, edges, {
    tally,
    scope: new TopicScope("Semantic Segmentation", []),
    relevance: null,
    maxSeedCite: 3797,
    admissions: new Map<string, NodeAdmission>(),
    currentYear: 2026,
    provider: null,
    strictMode: "off",
    versionMerges: [{ merged: "c1-arxiv", survivor: C1 }],
    crossNode: { deps: openalex(lists) },
  });
  return {
    order: res.admitted.map((a) => a.id),
    between: pairs(edges.filter((e) => e.src.startsWith("c") && e.dst.startsWith("c"))),
    walkEdges: res.walkEdges,
  };
}

describe("the classics' walk and the reading order (#1089)", () => {
  const rewired = ref("c1-arxiv", "An older draft", 2015);
  const direct = ref(C2, CLASSICS[1]?.title as string, 2015);

  it("the folded citation alone does give an edge (so the next case is a real contest)", async () => {
    const got = await walkClassics([10, 9], { [C2]: [rewired] });
    expect(got.between).toEqual([`${C1}>${C2}`]);
  });

  it("a direct citation wins over a rewired one, whichever classic is walked first", async () => {
    const lists = { [C1]: [direct], [C2]: [rewired] };
    const c1First = await walkClassics([10, 9], lists);
    const c2First = await walkClassics([9, 10], lists);
    expect(c1First.order).toEqual([C1, C2]);
    expect(c2First.order).toEqual([C2, C1]);
    for (const got of [c1First, c2First]) {
      expect(got.between).toEqual([`${C2}>${C1}`]);
      expect(got.walkEdges).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------
// The year guard, and what the low-impact pruning sees
// ---------------------------------------------------------------------------

const A = node("a", "Alpha Net", 2017);
const B_LATER = node("b", "Beta Net", 2018);
const B_SAME = node("b", "Beta Net", 2017);
const BOTH_FOLDED = [
  { merged: "a-arxiv", survivor: "a" },
  { merged: "b-arxiv", survivor: "b" },
];

async function crossNode(order: ThemeGraphNode[], lists: Record<string, Ref[]>) {
  const nodes = new Map(order.map((n) => [n.id, n]));
  const edges: ThemeEdge[] = [];
  await addCrossNodeEdges(
    nodes,
    edges,
    { provider: null, strictMode: "off", versionMerges: BOTH_FOLDED },
    openalex(lists),
  );
  return { nodes, edges };
}

describe("the year guard of rewired citations and the reading order (#1089)", () => {
  it("drops the citation of a newer node in both orders, before any 2-cycle rule", async () => {
    const lists = {
      a: [ref("b-arxiv", "An older draft", 2018, "result")],
      b: [ref("a-arxiv", "Another draft", 2017, "result")],
    };
    for (const order of [
      [A, B_LATER],
      [B_LATER, A],
    ]) {
      expect(pairs((await crossNode(order, lists)).edges)).toEqual(["a>b"]);
    }
  });
});

describe("low-impact pruning runs before the 2-cycle rule (#1089)", () => {
  /** The build's order: prune the leaves, then drop the reversed edge. */
  async function published(lists: Record<string, Ref[]>) {
    const { nodes, edges } = await crossNode([A, B_SAME], lists);
    // No lineage relation, or the relation alone would keep both nodes.
    for (const e of edges) expect(e.relation).toBe("baseline_only");
    const beforePruning = pairs(edges);
    const low = pruneLowImpactLeaves(nodes, edges, {
      seedIds: new Set(["a"]),
      currentYear: 2026,
    });
    return {
      beforePruning,
      nodes: [...nodes.keys()],
      edges: pairs(dropReversedEdges(nodes, low.edges).edges),
    };
  }

  it("a one-way citation: a cited node is kept, an uncited leaf is pruned (control)", async () => {
    expect(await published({ a: [ref("b-arxiv", "An older draft", 2017, "result")] })).toEqual({
      beforePruning: ["b>a"],
      nodes: ["a", "b"],
      edges: ["b>a"],
    });
    // Here `b` cites seed `a`; nobody cites `b`, the leaf.
    expect(await published({ b: [ref("a-arxiv", "An older draft", 2017, "result")] })).toEqual({
      beforePruning: ["a>b"],
      nodes: ["a"],
      edges: [],
    });
  });

  it("current behaviour: two rewired citations keep the leaf, although one edge is dropped afterwards", async () => {
    const got = await published({
      a: [ref("b-arxiv", "An older draft", 2017, "result")],
      b: [ref("a-arxiv", "Another draft", 2017, "result")],
    });
    expect([...got.beforePruning].sort()).toEqual(["a>b", "b>a"]);
    expect(got.nodes).toEqual(["a", "b"]);
    expect(got.edges).toHaveLength(1);
  });
});
