/**
 * R2-77 (#674, design 41): influential classics the #209 citation ceiling
 * kept out. Fake data replicating "Semantic Segmentation" (run
 * 47628731415): seeds from 2018 on with at most 3,797 citations, so the
 * ceiling (2 x 3,797 = 7,594) removed FCN (45k citations), which 28 of
 * the 34 lineage papers cite.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchInit, HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import type { DerivedEdge } from "../../../src/lineage/classify/classify.js";
import type { ThemeGraphNode } from "../../../src/lineage/shared/node.js";
import { ArxivBackground } from "../../../src/lineage/theme/arxivBackground.js";
import { ArxivHtmlContextSource } from "../../../src/lineage/theme/arxivHtmlSource.js";
import {
  addCrossNodeEdges,
  addInfluentialClassics,
  emptyCrossNodeStats,
  type NodeAdmission,
  tallyWithoutCiters,
} from "../../../src/lineage/theme/bfs.js";
import type { ThemeEdge } from "../../../src/lineage/theme/edges.js";
import type { ClassicCandidate } from "../../../src/lineage/theme/influentialClassics.js";
import {
  CLASSICS_ARXIV_MAX_FETCHES_ENV,
  classicsArxivMaxFetches,
  droppedByCeilingOnly,
  INFLUENTIAL_CLASSICS_ENV,
  influentialClassicsEnabled,
  isDatasetCandidate,
  MIN_LINEAGE_REFS,
  MIN_LINEAGE_SHARE,
  type OutsideReferenceTally,
  recordOutsideReference,
  requiredLineageRefs,
  selectClassicCandidates,
} from "../../../src/lineage/theme/influentialClassics.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import {
  newS2RelationStats,
  type S2RelationContext,
} from "../../../src/lineage/theme/s2Relations.js";
import { type TopicEmbedder, TopicRelevance } from "../../../src/lineage/theme/topicEmbedding.js";
import { TopicScope } from "../../../src/lineage/theme/topicScope.js";

const MAX_SEED_CITE = 3797; // CCNet, the most-cited seed of the real run

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function paper(
  paperId: string,
  title: string,
  citationCount: number,
  year: number,
  abstract = "We study dense prediction of images with convolutional networks for every pixel.",
): ThemePaper {
  return {
    paperId,
    title,
    citationCount,
    year,
    abstract,
    venue: "CVPR",
    authors: [],
    externalIds: {},
  };
}

function node(id: string, year = 2019): ThemeGraphNode {
  return {
    id,
    title: `Lineage paper ${id} for semantic segmentation`,
    year,
    venue: "CVPR",
    venue_tier: "top",
    authors: [],
    kinds: [],
    citation_count: 900,
    github_stars: 0,
    tldr: "",
  } as unknown as ThemeGraphNode;
}

/** A 34-node lineage (n00..n33), like the published theme. */
function lineage(size = 34): Map<string, ThemeGraphNode> {
  const nodes = new Map<string, ThemeGraphNode>();
  for (let i = 0; i < size; i += 1) {
    const id = `n${String(i).padStart(2, "0")}`;
    nodes.set(id, node(id));
  }
  return nodes;
}

function cite(tally: OutsideReferenceTally, p: ThemePaper, citers: number): void {
  for (let i = 0; i < citers; i += 1)
    recordOutsideReference(tally, p, `n${String(i).padStart(2, "0")}`);
}

const FCN = paper("fcn", "Fully Convolutional Networks for Semantic Segmentation", 12_000, 2015);
const FCN_JOURNAL = paper(
  "fcn-tpami",
  "Fully convolutional networks for semantic segmentation",
  12_400,
  2016,
);
const RESNET = paper(
  "resnet",
  "Deep Residual Learning for Image Recognition",
  290_000,
  2016,
  "Deeper neural networks are more difficult to train. We present a residual learning framework.",
);
const DATASET = paper(
  "bench",
  "A Large-Scale Benchmark Dataset for Semantic Segmentation of Urban Scenes",
  15_000,
  2016,
  "We introduce a new dataset of street scenes with pixel-level annotations.",
);
const WIDTH_CUT = paper(
  "ocr",
  "Object-Contextual Representations for Semantic Segmentation",
  1_600,
  2020,
);
const DEEPLAB = paper(
  "deeplab",
  "DeepLab: Atrous Convolution and Fully Connected CRFs",
  25_000,
  2017,
  "We address the task of pixel labelling with deep convolutional nets and atrous convolution.",
);

function opts(
  extra: Partial<Parameters<typeof addInfluentialClassics>[2]> = {},
): Parameters<typeof addInfluentialClassics>[2] {
  return {
    tally: new Map(),
    scope: new TopicScope("Semantic Segmentation", []),
    relevance: null,
    maxSeedCite: MAX_SEED_CITE,
    admissions: new Map<string, NodeAdmission>(),
    currentYear: 2026,
    provider: null,
    strictMode: "off",
    ...extra,
  };
}

describe("#689: PAPERPILOT_CLASSICS_ARXIV_MAX_FETCHES", () => {
  it("defaults to 0, reads an integer, lifts with all/inf, ignores junk", () => {
    expect(classicsArxivMaxFetches({})).toBe(0);
    expect(classicsArxivMaxFetches({ [CLASSICS_ARXIV_MAX_FETCHES_ENV]: "" })).toBe(0);
    expect(classicsArxivMaxFetches({ [CLASSICS_ARXIV_MAX_FETCHES_ENV]: "5" })).toBe(5);
    expect(classicsArxivMaxFetches({ [CLASSICS_ARXIV_MAX_FETCHES_ENV]: " ALL " })).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(classicsArxivMaxFetches({ [CLASSICS_ARXIV_MAX_FETCHES_ENV]: "inf" })).toBe(
      Number.POSITIVE_INFINITY,
    );
    for (const v of ["-1", "x", "1.5"]) {
      expect(classicsArxivMaxFetches({ [CLASSICS_ARXIV_MAX_FETCHES_ENV]: v })).toBe(0);
    }
  });
});

describe("influential classics: criterion (R2-77)", () => {
  it("is on unless PAPERPILOT_INFLUENTIAL_CLASSICS says off", () => {
    expect(influentialClassicsEnabled({})).toBe(true);
    expect(influentialClassicsEnabled({ [INFLUENTIAL_CLASSICS_ENV]: "on" })).toBe(true);
    for (const v of ["off", "OFF", "0", "false", "no"]) {
      expect(influentialClassicsEnabled({ [INFLUENTIAL_CLASSICS_ENV]: v }), v).toBe(false);
    }
    expect(MIN_LINEAGE_REFS).toBe(5);
    expect(MIN_LINEAGE_SHARE).toBe(0.25);
  });

  it("only takes papers the citation ceiling removed", () => {
    expect(droppedByCeilingOnly(FCN, MAX_SEED_CITE)).toBe(true); // 12,000 > 7,594
    expect(droppedByCeilingOnly(WIDTH_CUT, MAX_SEED_CITE)).toBe(false); // below the ceiling
    expect(droppedByCeilingOnly(FCN, 0)).toBe(false); // no ceiling without seed counts
    // A #557 ceiling-exempt core paper is never removed by the ceiling.
    const mamba = paper(
      "mamba",
      "Mamba: Linear-Time Sequence Modeling with Selective State Spaces",
      9e9,
      2023,
    );
    expect(droppedByCeilingOnly(mamba, MAX_SEED_CITE)).toBe(false);
  });

  it("needs >= 5 citing lineage papers that are >= 25% of the lineage", () => {
    const tally: OutsideReferenceTally = new Map();
    cite(tally, FCN, 9); // 9/34 = 0.26
    cite(tally, DEEPLAB, 8); // 8/34 = 0.24: below the share
    cite(tally, RESNET, 1);
    cite(tally, DATASET, 20);
    cite(tally, WIDTH_CUT, 12);
    const got = selectClassicCandidates(tally, { nodeCount: 34, maxSeedCite: MAX_SEED_CITE });
    expect(got.map((c) => [c.paper.paperId, c.citers.length])).toEqual([["fcn", 9]]);
    // Small lineage: the absolute floor decides (4/10 = 40% but < 5).
    const small: OutsideReferenceTally = new Map();
    cite(small, FCN, 4);
    expect(selectClassicCandidates(small, { nodeCount: 10, maxSeedCite: MAX_SEED_CITE })).toEqual(
      [],
    );
  });
});

describe("influential classics: dataset papers and the bar (R2-77 review)", () => {
  it("treats the canonical dataset papers without a dataset word as datasets", () => {
    for (const title of [
      "Microsoft COCO: Common Objects in Context",
      "The Pascal Visual Object Classes (VOC) Challenge",
      "The PASCAL Visual Object Classes Challenge: A Retrospective",
      "ImageNet Large Scale Visual Recognition Challenge",
      "ImageNet: A Large-Scale Hierarchical Image Database",
    ]) {
      expect(isDatasetCandidate(paper("d", title, 50_000, 2014, "")), title).toBe(true);
    }
    expect(isDatasetCandidate(DATASET)).toBe(true); // looksLikeDataset
    expect(isDatasetCandidate({ ...FCN, publicationType: "dataset" })).toBe(true);
    for (const p of [
      FCN,
      DEEPLAB,
      paper(
        "alexnet",
        "ImageNet Classification with Deep Convolutional Neural Networks",
        9e4,
        2012,
      ),
    ]) {
      expect(isDatasetCandidate(p), String(p.title)).toBe(false);
    }
  });

  it("keeps COCO out even when the lineage cites it as often as FCN", () => {
    const coco = paper("coco", "Microsoft COCO: Common Objects in Context", 40_000, 2014, "");
    const tally: OutsideReferenceTally = new Map();
    cite(tally, FCN, 20);
    cite(tally, coco, 20);
    const got = selectClassicCandidates(tally, { nodeCount: 34, maxSeedCite: MAX_SEED_CITE });
    expect(got.map((c) => c.paper.paperId)).toEqual(["fcn"]);
  });

  it("computes the bar as max(5, 25% of the lineage) and reports papers one short", () => {
    expect(requiredLineageRefs(34)).toBe(9);
    expect(requiredLineageRefs(36)).toBe(9); // 9/36 = 0.25 exactly
    expect(requiredLineageRefs(7)).toBe(5);
    expect(requiredLineageRefs(83)).toBe(21);
    const tally: OutsideReferenceTally = new Map();
    cite(tally, FCN, 9);
    cite(tally, DEEPLAB, 8); // one short of 9
    cite(tally, WIDTH_CUT, 8); // one short, but below the ceiling: not a candidate at all
    cite(tally, DATASET, 8); // one short, but a dataset
    const nearMiss: ClassicCandidate[] = [];
    const got = selectClassicCandidates(tally, {
      nodeCount: 34,
      maxSeedCite: MAX_SEED_CITE,
      nearMiss,
    });
    expect(got.map((c) => c.paper.paperId)).toEqual(["fcn"]);
    expect(nearMiss.map((c) => [c.paper.paperId, c.citers.length])).toEqual([["deeplab", 8]]);
  });

  it("logs near-threshold candidates and an incomplete count, without changing admission", async () => {
    const tally: OutsideReferenceTally = new Map();
    cite(tally, DEEPLAB, 8);
    const info: string[] = [];
    const warn: string[] = [];
    const nodes = lineage();
    const res = await addInfluentialClassics(
      nodes,
      [],
      opts({
        tally,
        tallyFailures: 3,
        logger: { warn: (m) => warn.push(m), info: (m) => info.push(m) },
      }),
    );
    expect(res.admitted).toEqual([]);
    expect(nodes.size).toBe(34);
    expect(info).toEqual([
      'influential classics: near-threshold candidate deeplab (refs from lineage=8, need 9 of 34) "DeepLab: Atrous Convolution and Fully Connected CRFs"',
    ]);
    expect(warn).toEqual([
      "influential classics: reference counts incomplete: 3 graph node(s) whose reference list failed in the cross-node pass are not counted (admission unchanged)",
    ]);
  });
});

describe("addInfluentialClassics (R2-77)", () => {
  it("admits a 12k-citation classic cited by 9 lineage nodes, with an edge from each", async () => {
    const nodes = lineage();
    const edges: ThemeEdge[] = [];
    const tally: OutsideReferenceTally = new Map();
    cite(tally, FCN, 9);
    const warn: string[] = [];
    const o = opts({ tally, logger: { warn: (m) => warn.push(m) } });
    const res = await addInfluentialClassics(nodes, edges, o);
    expect(res.admitted).toEqual([{ id: "fcn", refs: 9 }]);
    expect(nodes.has("fcn")).toBe(true);
    expect(o.admissions.get("fcn")).toMatchObject({ path: "classic", why: "topic", anchor: "n00" });
    expect(res.edgesAdded).toBe(9);
    expect(edges.filter((e) => e.src === "fcn").map((e) => e.dst)).toEqual(
      [...Array(9).keys()].map((i) => `n0${i}`),
    );
    expect(warn).toEqual([
      'topic gate: admitted influential classic fcn (refs from lineage=9, z=-, topic) "Fully Convolutional Networks for Semantic Segmentation"',
    ]);
  });

  it("keeps a generic mega-cited paper cited by 1 node and a dataset paper out", async () => {
    const nodes = lineage();
    const edges: ThemeEdge[] = [];
    const tally: OutsideReferenceTally = new Map();
    cite(tally, RESNET, 1);
    cite(tally, DATASET, 20);
    const res = await addInfluentialClassics(nodes, edges, opts({ tally }));
    expect(res).toEqual({
      admitted: [],
      edgesAdded: 0,
      walkEdges: 0,
      walk: null,
      arxivFetches: 0,
      arxivCapSkips: 0,
    });
    expect(nodes.size).toBe(34);
    expect(edges).toEqual([]);
  });

  it("keeps a generic paper cited by many nodes out when the gate rejects it", async () => {
    // ResNet/VGG in the real theme: cited by 19 of 34 nodes, no theme term, z 0.25.
    const nodes = lineage();
    const tally: OutsideReferenceTally = new Map();
    cite(tally, RESNET, 19);
    const info: string[] = [];
    const res = await addInfluentialClassics(
      nodes,
      [],
      opts({ tally, logger: { warn: () => {}, info: (m) => info.push(m) } }),
    );
    expect(res.admitted).toEqual([]);
    expect(info).toEqual([
      "topic gate: influential classic candidate resnet kept out by the gate (refs from lineage=19, z=-)",
    ]);
  });

  it("uses the embedding score: a classic without the theme term enters at z >= zHi", async () => {
    const embedder: TopicEmbedder = {
      model: "fake",
      revision: "0",
      queryPrefix: "",
      embed: async (texts) => texts.map((t) => [t.includes("DeepLab") ? 1.6 : 0.25, 0]),
    };
    const relevance = new TopicRelevance(embedder, [1, 0], 0, 1, 100);
    const nodes = lineage();
    const tally: OutsideReferenceTally = new Map();
    cite(tally, DEEPLAB, 24);
    cite(tally, RESNET, 19);
    const o = opts({ tally, relevance });
    const res = await addInfluentialClassics(nodes, [], o);
    expect(res.admitted).toEqual([{ id: "deeplab", refs: 24 }]);
    expect(o.admissions.get("deeplab")).toMatchObject({
      path: "classic",
      why: "embedding",
      z: 1.6,
    });
    expect(nodes.has("resnet")).toBe(false);
  });

  it("admits one record of a work: a second record with the same title folds", async () => {
    const nodes = lineage();
    const tally: OutsideReferenceTally = new Map();
    cite(tally, FCN, 28);
    cite(tally, FCN_JOURNAL, 10);
    const res = await addInfluentialClassics(nodes, [], opts({ tally }));
    expect(res.admitted.map((a) => a.id)).toEqual(["fcn"]);
    expect(nodes.has("fcn-tpami")).toBe(false);
  });

  it("admits nothing without an active topic gate", async () => {
    const nodes = lineage();
    const tally: OutsideReferenceTally = new Map();
    cite(tally, FCN, 28);
    const scope = new TopicScope("Semantic Segmentation", [], { gate: false });
    const res = await addInfluentialClassics(nodes, [], opts({ tally, scope }));
    expect(res.admitted).toEqual([]);
  });
});

describe("addCrossNodeEdges outside-reference tally (R2-77)", () => {
  function jsonResp(status: number, body: unknown): HttpResponseLike {
    return { status, json: async () => body };
  }
  const ref = (paperId: string, title: string, citationCount: number) => ({
    citedPaper: {
      paperId,
      title,
      year: 2015,
      citationCount,
      abstract: "a".repeat(80),
      externalIds: {},
    },
    isInfluential: false,
    intents: [],
  });

  it("tallies out-of-graph references per citing node and adds the same edges", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "classics-"));
    dirs.push(cacheDir);
    const nodes = new Map([
      ["a", node("a", 2018)],
      ["b", node("b", 2020)],
      ["c", node("c", 2021)],
    ]);
    const fetchImpl = async (url: string, _init: FetchInit) => {
      if (url.includes("/b/references")) {
        return jsonResp(200, {
          data: [
            ref("a", "Lineage paper a for semantic segmentation", 900),
            ref("fcn", FCN.title as string, 45_000),
          ],
        });
      }
      if (url.includes("/c/references")) {
        return jsonResp(200, { data: [ref("fcn", FCN.title as string, 45_000)] });
      }
      return jsonResp(200, { data: [] });
    };
    const deps = { fetchImpl, cacheDir, sleep: async () => {}, logger: { warn: () => {} } };
    const plainEdges: ThemeEdge[] = [];
    const plain = await addCrossNodeEdges(
      nodes,
      plainEdges,
      { provider: null, strictMode: "off" },
      deps,
    );
    const tally: OutsideReferenceTally = new Map();
    const tallied: ThemeEdge[] = [];
    const added = await addCrossNodeEdges(
      nodes,
      tallied,
      { provider: null, strictMode: "off", outsideReferences: tally },
      deps,
    );
    expect(added).toBe(plain);
    expect(tallied).toEqual(plainEdges);
    expect([...tally.keys()]).toEqual(["fcn"]);
    expect([...tally.get("fcn")!.citers].sort()).toEqual(["b", "c"]);
  });

  it("counts lists, requests, failures and pairs without changing the edges", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "classics-"));
    dirs.push(cacheDir);
    const nodes = new Map([
      ["a", node("a", 2018)],
      ["b", node("b", 2020)],
      ["c", node("c", 2021)],
    ]);
    const fetchImpl = async (url: string, _init: FetchInit) => {
      if (url.includes("/b/references")) {
        return jsonResp(200, {
          data: [
            ref("a", "Lineage paper a for semantic segmentation", 900),
            ref("fcn", FCN.title as string, 45_000),
          ],
        });
      }
      if (url.includes("/c/references")) throw new Error("socket hang up");
      return jsonResp(200, { data: [] });
    };
    const deps = { fetchImpl, cacheDir, sleep: async () => {}, logger: { warn: () => {} } };
    const stats = emptyCrossNodeStats();
    const withStats: ThemeEdge[] = [];
    await addCrossNodeEdges(nodes, withStats, { provider: null, strictMode: "off", stats }, deps);
    expect(stats).toEqual({ lists: 3, uncached: 3, failed: 1, pairs: 1 });
    const plain: ThemeEdge[] = [];
    await addCrossNodeEdges(nodes, plain, { provider: null, strictMode: "off" }, deps);
    expect(plain).toEqual(withStats);
  });
});

describe("#677 review: R2-76 dataset rule, arXiv HTML in the classics' walk, tally after exclusion", () => {
  it("isDatasetCandidate covers every title of the former local list through datasetPaperReason", () => {
    for (const title of [
      "Microsoft COCO: Common Objects in Context",
      "COCO-Stuff: Thing and Stuff Classes in Context",
      "The Pascal Visual Object Classes (VOC) Challenge",
      "The Pascal Visual Object Classes Challenge: A Retrospective",
      "ImageNet Large Scale Visual Recognition Challenge",
      "ImageNet: A large-scale hierarchical image database",
      "Playing for Data: Ground Truth from Computer Games",
      "The Role of Context for Object Detection and Semantic Segmentation in the Wild",
      "Learning Multiple Layers of Features from Tiny Images",
      // Caught by looksLikeDataset only (R2-76 keeps it): why both are asked.
      "Scene Parsing through ADE20K Dataset",
    ]) {
      expect(isDatasetCandidate(paper("d", title, 50_000, 2014, "")), title).toBe(true);
    }
    for (const title of [
      "Fully Convolutional Networks for Semantic Segmentation",
      "Rethinking Atrous Convolution for Semantic Image Segmentation",
      "ImageNet Classification with Deep Convolutional Neural Networks",
    ]) {
      expect(isDatasetCandidate(paper("m", title, 50_000, 2015)), title).toBe(false);
    }
  });

  /** The #677-review fixture: two classics (FCN cited by 9, DeepLab by 10
   * lineage nodes) and an arXiv HTML source that records every page asked
   * for; `arxivMaxFetches` as given (absent = the default). */
  async function withHtml(arxivMaxFetches?: number, queue?: ArxivBackground<DerivedEdge>) {
    const asked: string[] = [];
    const stats = { fetches: 0 } as { fetches: number };
    const html = {
      stats,
      needsFetch: () => true,
      contexts: async (arxiv: string) => {
        asked.push(arxiv);
        stats.fetches += 1;
        return { kind: "none", reason: "no-html" } as const;
      },
    };
    const s2 = {
      source: {
        lookup: async () => ({
          kind: "pair",
          signals: { found: true, intents: [], contexts: [], isInfluential: false },
        }),
        arxivIdOf: async (p: { paperId?: unknown; id?: unknown }) =>
          `arxiv-${String(p.paperId ?? p.id)}`,
      },
      provider: null,
      stats: newS2RelationStats(),
      arxivHtml: html,
      arxivBackground: queue ?? null,
    } as unknown as S2RelationContext;
    // #1206: a page of the walk that is still on its way when the pass starts.
    queue?.add(async () => {
      await new Promise((r) => setTimeout(r, 20));
      asked.push("the walk's");
      stats.fetches += 1;
      return null;
    });
    const nodes = lineage();
    const edges: ThemeEdge[] = [];
    const tally: OutsideReferenceTally = new Map();
    const deeplab = paper(
      "deeplab",
      "DeepLab: Semantic Segmentation with Atrous Convolution",
      25_000,
      2017,
    );
    cite(tally, FCN, 9);
    cite(tally, deeplab, 10);
    const res = await addInfluentialClassics(
      nodes,
      edges,
      opts({
        tally,
        s2Relations: s2,
        ...(arxivMaxFetches === undefined ? {} : { arxivMaxFetches }),
        crossNode: {
          deps: {
            fetchImpl: async () => {
              throw new Error("no OpenAlex request expected");
            },
            sleep: async () => {},
          } as never,
        },
      }),
    );
    return { asked, res, edges, s2, html };
  }

  it("with the cap lifted, asks arXiv HTML for the citing-node pairs but not for pairs a classic cites", async () => {
    const { asked, res, edges, s2, html } = await withHtml(Number.POSITIVE_INFINITY);
    expect(res.admitted.map((a) => a.id)).toEqual(["deeplab", "fcn"]);
    // The walk ran and classified the classic -> classic pair...
    expect(edges.some((e) => e.src === "fcn" && e.dst === "deeplab")).toBe(true);
    // ...without arXiv HTML: only the 19 citing-node -> classic pairs asked.
    expect(asked).toHaveLength(19);
    expect(asked.filter((a) => !/^arxiv-n\d\d$/.test(a))).toEqual([]);
    expect(res.arxivFetches).toBe(19);
    expect(res.arxivCapSkips).toBe(0);
    // The build's context keeps its source.
    expect(s2.arxivHtml).toBe(html);
  });

  it("#689: by default asks arXiv HTML for no classic pair; same admissions, edges and relations as with HTML that finds nothing", async () => {
    const lifted = await withHtml(Number.POSITIVE_INFINITY);
    const def = await withHtml();
    expect(def.asked).toEqual([]);
    expect(def.res.arxivFetches).toBe(0);
    expect(def.res.arxivCapSkips).toBe(0);
    expect(def.res.admitted).toEqual(lifted.res.admitted);
    expect(def.res.edgesAdded).toBe(19);
    expect(def.res.walkEdges).toBe(lifted.res.walkEdges);
    // HTML that has nothing (`no-html`) changes no edge: the S2-only path
    // gives byte-identical edges.
    expect(JSON.stringify(def.edges)).toBe(JSON.stringify(lifted.edges));
    expect(def.s2.arxivHtml).toBe(def.html);
    // 0 = the same as the default.
    const zero = await withHtml(0);
    expect(zero.asked).toEqual([]);
    expect(JSON.stringify(zero.edges)).toBe(JSON.stringify(def.edges));
  });

  it("#1206: a cap of its own counts only its own pages, after the walk's", async () => {
    const before = await withHtml(5);
    const beside = await withHtml(5, new ArxivBackground<DerivedEdge>({ clock: () => 0 }));
    expect(before.asked).toHaveLength(5);
    expect(beside.asked).toEqual(["the walk's", ...before.asked]);
    expect(beside.res.arxivFetches).toBe(before.res.arxivFetches);
    expect(beside.res.arxivCapSkips).toBe(before.res.arxivCapSkips);
    expect(JSON.stringify(beside.edges)).toBe(JSON.stringify(before.edges));
  });

  it("#689: ArxivHtmlContextSource.needsFetch is true only for a page neither parsed this run nor cached", async () => {
    let gets = 0;
    const src = new ArxivHtmlContextSource(null, {
      fetchText: async () => {
        gets += 1;
        return { status: 404, text: async () => "" };
      },
      sleep: async () => {},
    });
    const fcn = { paperId: "openalex:W1", title: "Fully Convolutional Networks" };
    expect(src.needsFetch("not-an-arxiv-id", fcn)).toBe(false);
    expect(src.needsFetch("2301.00001", fcn)).toBe(true);
    expect(gets).toBe(0);
    await src.contexts("2301.00001", fcn);
    expect(gets).toBe(1);
    expect(src.needsFetch("2301.00001", fcn)).toBe(false);
    expect(src.needsFetch("2301.00001v2", { paperId: "openalex:W2", title: "DeepLab" })).toBe(
      false,
    );
  });

  it("#689: a finite cap fetches at most that many pages; the rest answer `budget`", async () => {
    const { asked, res, edges } = await withHtml(5);
    expect(asked).toHaveLength(5);
    expect(res.arxivFetches).toBe(5);
    expect(res.arxivCapSkips).toBe(14);
    expect(res.edgesAdded).toBe(19);
    expect(edges.some((e) => e.src === "fcn" && e.dst === "deeplab")).toBe(true);
  });

  it("applies the bar to the graph without the dataset papers the build removes", async () => {
    const tally: OutsideReferenceTally = new Map();
    cite(tally, FCN, 9); // 9 of 34 passes
    const on = await addInfluentialClassics(lineage(), [], opts({ tally }));
    expect(on.admitted.map((a) => a.id)).toEqual(["fcn"]);
    // n00 is a dataset paper: 8 citers of 33 nodes (0.24) no longer pass.
    const info: string[] = [];
    const nodes = lineage();
    const off = await addInfluentialClassics(
      nodes,
      [],
      opts({
        tally,
        datasetNodeIds: new Set(["n00"]),
        logger: { warn: () => {}, info: (m) => info.push(m) },
      }),
    );
    expect(off.admitted).toEqual([]);
    expect(info).toEqual([
      'influential classics: near-threshold candidate fcn (refs from lineage=8, need 9 of 33) "Fully Convolutional Networks for Semantic Segmentation"',
    ]);
    // The tally itself is untouched; an empty exclusion is the same map.
    expect(tally.get("fcn")?.citers.size).toBe(9);
    expect(tallyWithoutCiters(tally, new Set())).toBe(tally);
    expect(tallyWithoutCiters(tally, null)).toBe(tally);
  });
});
