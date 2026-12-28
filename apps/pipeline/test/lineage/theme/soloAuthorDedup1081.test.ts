/**
 * #1081: "Fast R-CNN" entered a new Object Detection lineage as TWO nodes,
 * the ICCV record and the arXiv record of one paper. The title is 3 words,
 * so only the short-title rule (#706) compares the pair, and that rule asks
 * for two shared surnames: a single-author paper could never pass it. The
 * records below carry the values OpenAlex returned (W1536680647 and
 * W2951548327).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FetchInit, HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import type { FetchRelatedDeps } from "../../../src/lineage/shared/fetchRelated.js";
import { runBfsAndDescendants } from "../../../src/lineage/theme/bfs.js";
import {
  findSamePaperPairs,
  SHORT_TITLE_RULE,
  TitleIdentity,
  type VersionedTitlePaper,
} from "../../../src/lineage/theme/dedup.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";

const SOLO_RULE = "short-title-solo-author-v1";

const iccv: ThemePaper = {
  paperId: "W1536680647",
  title: "Fast R-CNN",
  year: 2015,
  venue: "IEEE/CVF International Conference on Computer Vision (ICCV)",
  citationCount: 35221,
  abstract: "This paper proposes a Fast Region-based Convolutional Network method.",
  authors: [{ name: "Ross B. Girshick" }],
  externalIds: { DOI: "10.1109/iccv.2015.169" },
};
const arxiv: ThemePaper = {
  ...iccv,
  paperId: "W2951548327",
  venue: "arXiv",
  citationCount: 6544,
  externalIds: { ArXiv: "1504.08083", DOI: "10.48550/arxiv.1504.08083" },
};

type P = { paperId: string } & VersionedTitlePaper;

/** The rule that folds `b` into a registered `a`, checked in both orders. */
function foldRule(a: P, b: P): string | null {
  const one = (x: P, y: P) => {
    const t = new TitleIdentity();
    t.register(x.paperId, x);
    const hit = t.resolveWithRule(y);
    if (hit !== null) expect(hit.id).toBe(x.paperId);
    return hit?.rule ?? null;
  };
  const rule = one(a, b);
  expect(one(b, a)).toBe(rule);
  return rule;
}

const asNode = (p: P) => ({
  id: p.paperId,
  title: p.title,
  year: p.year,
  authors: (p.authors as { name: string }[]).map((x) => x.name),
  arxiv_id: (p.externalIds as Record<string, string>).ArXiv,
  doi: (p.externalIds as Record<string, string>).DOI,
});

describe("single-author short title: what folds (#1081)", () => {
  it("folds the real Fast R-CNN pair, as candidates and as graph nodes", () => {
    expect(foldRule(iccv, arxiv)).toBe(SOLO_RULE);
    const t = new TitleIdentity();
    t.register(iccv.paperId, asNode(iccv));
    expect(t.resolveWithRule(arxiv)).toEqual({ id: iccv.paperId, rule: SOLO_RULE });
  });

  it("reads the inverted form and a missing middle initial as the same person", () => {
    expect(foldRule(iccv, { ...arxiv, authors: [{ name: "Girshick, Ross" }] })).toBe(SOLO_RULE);
  });

  it("keeps the two-author rule and its name", () => {
    const team = [{ name: "Ross B. Girshick" }, { name: "Jeff Donahue" }];
    expect(foldRule({ ...iccv, authors: team }, { ...arxiv, authors: team })).toBe(
      SHORT_TITLE_RULE,
    );
  });
});

describe("single-author short title: what stays apart (#1081)", () => {
  const cases: [string, P, P][] = [
    ["a sequel (Faster R-CNN)", iccv, { ...arxiv, title: "Faster R-CNN" }],
    ["another title by the same author", iccv, { ...arxiv, title: "Fast R-CNN Revisited" }],
    ["same surname, other person", iccv, { ...arxiv, authors: [{ name: "Rita Girshick" }] }],
    ["an initial only", iccv, { ...arxiv, authors: [{ name: "R. Girshick" }] }],
    ["another middle initial", iccv, { ...arxiv, authors: [{ name: "Ross C. Girshick" }] }],
    ["same given name, other surname", iccv, { ...arxiv, authors: [{ name: "Ross Gir" }] }],
    ["no authors", { ...iccv, authors: [] }, { ...arxiv, authors: [] }],
    [
      "one author against a team that contains them",
      iccv,
      { ...arxiv, authors: [{ name: "Ross B. Girshick" }, { name: "Kaiming He" }] },
    ],
    ["a year gap of 2", iccv, { ...arxiv, year: 2013 }],
    ["an unknown year", iccv, { ...arxiv, year: null }],
    ["no publisher DOI on the other record", { ...iccv, externalIds: {} }, arxiv],
    [
      "two arXiv ids",
      { ...iccv, externalIds: { ArXiv: "1504.00001", DOI: "10.1109/iccv.2015.169" } },
      arxiv,
    ],
    [
      "two publisher DOIs",
      iccv,
      { ...arxiv, externalIds: { ArXiv: "1504.08083", DOI: "10.1007/s11263-015-0001-1" } },
    ],
    [
      "textbook chapters by different authors",
      { ...iccv, title: "Stochastic Processes", authors: [{ name: "Amir Dembo" }] },
      { ...arxiv, title: "Stochastic Processes", authors: [{ name: "Michael Baron" }] },
    ],
    ["a one-word title", { ...iccv, title: "Attention" }, { ...arxiv, title: "Attention" }],
  ];
  it.each(cases)("%s", (_name, a, b) => {
    expect(foldRule(a, b)).toBeNull();
  });

  it("two preprints that both match: merges nothing", () => {
    const t = new TitleIdentity();
    t.register(arxiv.paperId, arxiv);
    t.register("other", { ...arxiv, externalIds: { ArXiv: "1504.99999" } });
    expect(t.resolveWithRule(iccv)).toBeNull();
  });

  it("a renamed single-author version is still not folded (R2-70 wants two authors)", () => {
    const pre = { ...arxiv, title: "ABC: Learning Things" };
    const venue = { ...iccv, title: "ABC: Learning Many Things" };
    expect(foldRule(pre, venue)).toBeNull();
  });
});

describe("the BFS keeps one node (#1081, #706 convention)", () => {
  let cacheDir: string;
  beforeEach(() => {
    cacheDir = mkdtempSync(join(tmpdir(), "solo-1081-"));
  });
  afterEach(() => {
    rmSync(cacheDir, { recursive: true, force: true });
  });

  const base = (paperId: string, title: string, year: number): ThemePaper => ({
    paperId,
    title,
    year,
    venue: "CVPR",
    citationCount: 100,
    abstract: "An object detection paper.",
    authors: [{ name: "Ann Lee" }, { name: "Bob Chen" }],
    externalIds: {},
  });
  const seed1 = base("s1", "Rich Feature Hierarchies for Object Detection", 2016);
  const seed2 = base("s2", "Focal Loss for Dense Object Detection", 2017);

  function run(seeds: ThemePaper[], refs: Record<string, ThemePaper[]>) {
    const ok = (body: unknown): HttpResponseLike =>
      ({
        status: 200,
        ok: true,
        headers: { get: () => null },
        json: async () => body,
        text: async () => JSON.stringify(body),
      }) as unknown as HttpResponseLike;
    const deps: FetchRelatedDeps = {
      fetchImpl: async (url: string, _init?: FetchInit) => {
        for (const [id, list] of Object.entries(refs)) {
          if (url.includes(`/${id}/references`)) {
            return ok({
              data: list.map((p) => ({
                citedPaper: p,
                isInfluential: true,
                intents: ["methodology"],
              })),
            });
          }
        }
        return ok({ data: [] });
      },
      cacheDir,
      sleep: async () => {},
      logger: { warn: () => {} },
    };
    return runBfsAndDescendants(
      seeds,
      {
        depth: 1,
        width: 8,
        maxSeedCite: 10 ** 9,
        provider: null,
        llmStrict: "off",
        currentYear: 2026,
      },
      deps,
    );
  }

  it("two lists: the first record survives with its own year and count, and gets both edges", async () => {
    const r = await run([seed1, seed2], { s1: [iccv], s2: [{ ...arxiv, year: 2014 }] });
    expect([...r.nodes.keys()].sort()).toEqual([iccv.paperId, "s1", "s2"].sort());
    expect(r.nodes.get(iccv.paperId)).toMatchObject({ year: 2015, citation_count: 35221 });
    expect(r.edges.map((e) => `${e.src}>${e.dst}`).sort()).toEqual([
      `${iccv.paperId}>s1`,
      `${iccv.paperId}>s2`,
    ]);
    expect(r.versionMerges).toEqual([
      {
        rule: SOLO_RULE,
        survivor: iccv.paperId,
        merged: arxiv.paperId,
        survivor_title: "Fast R-CNN",
        merged_title: "Fast R-CNN",
      },
    ]);
  });

  it("one list with both records: one node, one edge", async () => {
    const r = await run([seed1], { s1: [arxiv, iccv] });
    expect([...r.nodes.keys()].sort()).toEqual([arxiv.paperId, "s1"].sort());
    expect(r.edges).toHaveLength(1);
  });

  it("a seed keeps its id and focus when the other record is cited", async () => {
    const r = await run([arxiv, seed2], { s2: [iccv] });
    expect([...r.nodes.keys()].sort()).toEqual([arxiv.paperId, "s2"].sort());
    expect(r.nodes.get(arxiv.paperId)?.is_focus).toBe(true);
    expect(r.edges.map((e) => `${e.src}>${e.dst}`)).toEqual([`${arxiv.paperId}>s2`]);
  });
});

describe("findSamePaperPairs: certain or only possible (#1081)", () => {
  const kinds = (...ps: P[]) => {
    const r = findSamePaperPairs(ps.map(asNode));
    return [r.certain.map((p) => p.evidence), r.possible.map((p) => p.evidence)];
  };
  const team = [{ name: "Ann Lee" }, { name: "Bob Chen" }];
  const long = "Rich Feature Hierarchies for Accurate Object Detection";

  it("certain: the anchors the build merges on, for a title of any length", () => {
    expect(kinds(iccv, arxiv)).toEqual([["title-and-authors"], []]);
    expect(
      kinds({ ...iccv, title: long, authors: team }, { ...arxiv, title: long, authors: team }),
    ).toEqual([["title-and-authors"], []]);
  });

  it("certain: a shared arXiv id (any version) or DOI", () => {
    const other = { ...iccv, title: "Fast RCNN detector", externalIds: { ArXiv: "1504.08083v2" } };
    expect(kinds(arxiv, other)).toEqual([["shared-id"], []]);
    expect(kinds(iccv, { ...iccv, paperId: "copy", title: "Another title" })).toEqual([
      ["shared-id"],
      [],
    ]);
  });

  it("possible: the same title by other authors, or two publisher DOIs", () => {
    expect(kinds(iccv, { ...arxiv, authors: [{ name: "Michael Baron" }] })).toEqual([
      [],
      ["title-only"],
    ]);
    expect(
      kinds(iccv, { ...arxiv, externalIds: { ArXiv: "1504.08083", DOI: "10.1109/tpami.1.1" } }),
    ).toEqual([[], ["title-only"]]);
  });

  it("possible: a renamed version (GNN-RAG in a published theme)", () => {
    const pre = {
      ...arxiv,
      title: "GNN-RAG: Graph Neural Retrieval for Large Language Model Reasoning",
      authors: team,
    };
    const acl = {
      ...iccv,
      title:
        "GNN-RAG: Graph Neural Retrieval for Efficient Large Language Model Reasoning on Knowledge Graphs",
      authors: team,
    };
    expect(kinds(pre, acl)).toEqual([[], ["renamed-version"]]);
  });

  it("nothing: sequels, far years, one-word titles, untitled nodes", () => {
    expect(kinds(iccv, { ...arxiv, title: "Faster R-CNN" })).toEqual([[], []]);
    expect(kinds(iccv, { ...arxiv, year: 2020 })).toEqual([[], []]);
    expect(kinds({ ...iccv, title: "Attention" }, { ...arxiv, title: "Attention" })).toEqual([
      [],
      [],
    ]);
    expect(kinds({ ...iccv, title: "" }, { ...arxiv, title: null })).toEqual([[], []]);
  });
});
