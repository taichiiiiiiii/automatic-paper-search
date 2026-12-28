/**
 * #1085: a paper that cites only the id a record was folded away from still
 * cites the surviving node. In the Object Detection drill YOLO9000 cites the
 * arXiv record of Fast R-CNN (W2951548327), which the build had folded into
 * the ICCV record (W1536680647); the cross-node pass looks references up by
 * id or by a title of 4+ words, so the citation was lost.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import { addCrossNodeEdges } from "../../../src/lineage/theme/bfs.js";
import { buildThemeLineage } from "../../../src/lineage/theme/build.js";
import type { ThemeEdge } from "../../../src/lineage/theme/edges.js";
import type { OutsideReferenceTally } from "../../../src/lineage/theme/influentialClassics.js";

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const resp = (status: number, body: unknown): HttpResponseLike => ({
  status,
  headers: new Headers(),
  json: async () => structuredClone(body),
});

describe("addCrossNodeEdges: references to a folded record (#1085)", () => {
  const node = (id: string, title: string, year: number | null) => ({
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
  });
  const MERGES = [{ merged: "frcnn-arxiv", survivor: "frcnn" }];

  /** YOLO9000 (`citing`) lists one reference, `cited`. */
  async function run(
    opts: {
      merges?: typeof MERGES | null;
      cited?: string;
      survivorYear?: number | null;
      withSurvivor?: boolean;
      edges?: ThemeEdge[];
      outsideReferences?: OutsideReferenceTally;
    } = {},
  ) {
    const nodes = new Map([["yolo9000", node("yolo9000", "YOLO9000", 2017)]]);
    if (opts.withSurvivor !== false)
      nodes.set("frcnn", node("frcnn", "Fast R-CNN", opts.survivorYear ?? 2015));
    const edges: ThemeEdge[] = opts.edges ?? [];
    const before = edges.length;
    await addCrossNodeEdges(
      nodes as unknown as Parameters<typeof addCrossNodeEdges>[0],
      edges,
      {
        provider: null,
        strictMode: "off",
        outsideReferences: opts.outsideReferences ?? null,
        ...(opts.merges === null ? {} : { versionMerges: opts.merges ?? MERGES }),
      },
      {
        fetchImpl: async (url: string) =>
          resp(200, {
            data: url.includes("/yolo9000/references")
              ? [
                  {
                    citedPaper: {
                      paperId: opts.cited ?? "frcnn-arxiv",
                      title: "Fast R-CNN",
                      year: 2015,
                      citationCount: 10,
                      abstract: "a".repeat(80),
                      authors: [],
                      externalIds: {},
                    },
                    isInfluential: true,
                    intents: ["methodology"],
                  },
                ]
              : [],
          }),
        cacheDir: tmp("merged-id-cache-"),
        sleep: async () => {},
        logger: { warn: () => {} },
      },
    );
    return edges.slice(before).map((e) => `${e.src}>${e.dst}`);
  }

  it("becomes a citation of the node the record was folded into", async () => {
    expect(await run()).toEqual(["frcnn>yolo9000"]);
  });

  it("is not guessed: no recorded fold, or another id with the same short title", async () => {
    expect(await run({ merges: null })).toEqual([]);
    expect(await run({ cited: "frcnn-other" })).toEqual([]);
  });

  it("adds nothing when the surviving node is not in the graph", async () => {
    const outsideReferences: OutsideReferenceTally = new Map();
    expect(await run({ withSurvivor: false, outsideReferences })).toEqual([]);
    // ...and the reference is still counted under its own id.
    expect([...outsideReferences.keys()]).toEqual(["frcnn-arxiv"]);
  });

  it("never cites a node newer than the citing paper", async () => {
    expect(await run({ survivorYear: 2018 })).toEqual([]);
    expect(await run({ survivorYear: 2017 })).toEqual(["frcnn>yolo9000"]);
  });

  it("never adds the opposite of an edge the graph has", async () => {
    const edge = { src: "yolo9000", dst: "frcnn" } as ThemeEdge;
    expect(await run({ edges: [edge] })).toEqual([]);
  });
});

describe("buildThemeLineage: references to a folded record (#1085)", () => {
  interface W {
    id: number;
    title: string;
    year: number;
    cites: number;
    refs: number[];
    author?: string;
    doi?: string;
    arxiv?: string;
  }
  const twin = { title: "Fast SegNet", year: 2014, cites: 900, refs: [], author: "Ann Lee" };
  // The seed cites both records of one paper; W11 and the classic W100 cite
  // only the second one.
  const WORKS: W[] = [
    {
      id: 1,
      title: "Context Networks for Semantic Segmentation",
      year: 2019,
      cites: 1000,
      refs: [20, 21, 11, 12, 13, 14, 15, 100],
    },
    ...[11, 12, 13, 14, 15].map((id) => ({
      id,
      title: `Lineage Method ${id} for Semantic Segmentation`,
      year: 2018,
      cites: 400 + id,
      refs: id === 11 ? [100, 21] : [100],
    })),
    { id: 20, ...twin, cites: 901, doi: "10.1109/iccv.2014.1" },
    { id: 21, ...twin, arxiv: "1401.0021" },
    {
      id: 100,
      title: "Fully Convolutional Networks for Semantic Segmentation",
      year: 2015,
      cites: 45_000,
      refs: [21],
    },
  ];
  const work = (w: W) => {
    const inverted: Record<string, number[]> = {};
    `${w.title}. We label every pixel for semantic segmentation of scenes.`
      .split(" ")
      .forEach((t, i) => {
        inverted[t] = [...(inverted[t] ?? []), i];
      });
    return {
      id: `https://openalex.org/W${w.id}`,
      title: w.title,
      display_name: w.title,
      publication_year: w.year,
      cited_by_count: w.cites,
      type: "article",
      doi: w.doi ? `https://doi.org/${w.doi}` : null,
      authorships: [{ author: { display_name: w.author ?? `Author ${w.id}` } }],
      abstract_inverted_index: inverted,
      primary_location: { source: { display_name: "CVPR" } },
      referenced_works: w.refs.map((r) => `https://openalex.org/W${r}`),
      ids: w.doi
        ? {}
        : { arxiv_id: w.arxiv ?? `${w.year - 2000}01.${String(w.id).padStart(5, "0")}` },
    };
  };
  const answer = (url: string): HttpResponseLike => {
    const u = new URL(url);
    if (u.hostname !== "api.openalex.org") return resp(404, {});
    const byId = new Map(WORKS.map((w) => [w.id, w]));
    const single = /^\/works\/W(\d+)$/.exec(u.pathname);
    if (single) return resp(200, work(byId.get(Number(single[1])) as W));
    if (u.searchParams.has("search"))
      return resp(200, { results: [{ ...work(WORKS[0] as W), relevance_score: 100 }] });
    const filter = u.searchParams.get("filter") ?? "";
    if (!filter.startsWith("openalex:")) return resp(200, { results: [] });
    const ids = filter.slice("openalex:".length).split("|");
    return resp(200, { results: ids.map((s) => work(byId.get(Number(s.slice(1))) as W)) });
  };

  it("links the survivor to a lineage node and to a classic that cite only the folded id", async () => {
    const docsRoot = tmp("merged-id-docs-");
    const cacheDir = tmp("merged-id-build-");
    const out = await buildThemeLineage(
      {
        theme: "Semantic Segmentation",
        depth: 1,
        seedsCount: 1,
        width: 12,
        sinceYear: null,
        primarySource: "openalex",
        lineageLlm: "off",
      },
      {
        fetchImpl: async (url: string) => answer(url),
        cacheDir,
        sleep: async () => {},
        docsRoot,
        identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
        githubCachePath: join(cacheDir, "github_stars.json"),
        logger: { info: () => {}, warn: () => {} },
        buildProvider: () => {
          throw new Error("no LLM in this test");
        },
        wallClockNow: () => new Date("2026-12-28T00:00:00Z"),
        influentialClassics: true,
      },
    );
    const art = JSON.parse(readFileSync(out, "utf-8")) as {
      nodes: { id: string }[];
      edges: { src: string; dst: string }[];
      meta: { version_merges?: { merged: string; survivor: string }[] };
    };
    expect(art.meta.version_merges).toMatchObject([
      { merged: "openalex:W21", survivor: "openalex:W20" },
    ]);
    expect(art.nodes.map((n) => n.id)).toContain("openalex:W100");
    expect(art.nodes.map((n) => n.id)).not.toContain("openalex:W21");
    expect(
      art.edges
        .filter((e) => e.src === "openalex:W20")
        .map((e) => e.dst)
        .sort(),
    ).toEqual(["openalex:W1", "openalex:W100", "openalex:W11"]);
  });
});
