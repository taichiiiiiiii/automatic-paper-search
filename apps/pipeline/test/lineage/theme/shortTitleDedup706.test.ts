/**
 * #706: "Deep Mutual Learning" (2017 arXiv / 2018 CVPR proceedings) entered
 * the Knowledge Distillation lineage as TWO nodes. The normalised title is
 * 3 words, so `titleIdentityKey` returns null (the "title" index never sees
 * it), and it has no colon, so `versionedTitleName` returns null (the
 * versioned-title index never sees it either). No stable ID links the two
 * OpenAlex Works. The short-title-anchored-v1 rule folds such pairs using
 * the SAME stable-ID/author anchors as versioned-title-v1: the exact
 * normalised title only selects the candidate pair, the anchors decide
 * (rule 17: never title alone). Synthetic fixtures only — no live
 * data/published dependency (promote re-runs tests on regenerated trees).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FetchInit, HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import type { FetchRelatedDeps } from "../../../src/lineage/shared/fetchRelated.js";
import type { ThemeGraphNode } from "../../../src/lineage/shared/node.js";
import {
  addInfluentialClassics,
  type NodeAdmission,
  runBfsAndDescendants,
} from "../../../src/lineage/theme/bfs.js";
import {
  SHORT_TITLE_RULE,
  TitleIdentity,
  titleIdentityKey,
  type VersionedTitlePaper,
  versionedTitleName,
} from "../../../src/lineage/theme/dedup.js";
import type { ThemeEdge } from "../../../src/lineage/theme/edges.js";
import {
  type OutsideReferenceTally,
  recordOutsideReference,
} from "../../../src/lineage/theme/influentialClassics.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import { TopicScope } from "../../../src/lineage/theme/topicScope.js";

const DML_TITLE = "Deep Mutual Learning";
const dmlTeam = [
  { name: "Ying Zhang" },
  { name: "Tao Xiang" },
  { name: "Timothy M. Hospedales" },
  { name: "Huchuan Lu" },
];
const dmlSurnames = dmlTeam.map((a) => a.name);

/** Candidate (S2/OpenAlex paper) shape: `externalIds.ArXiv`, `{name}` authors. */
const dmlArxiv: ThemePaper = {
  paperId: "W2951168573",
  title: DML_TITLE,
  year: 2017,
  venue: "arXiv",
  citationCount: 900,
  abstract: "We propose a simple mutual learning strategy for training neural networks.",
  authors: dmlTeam,
  externalIds: { ArXiv: "1706.00384", DOI: "10.48550/arXiv.1706.00384" },
};
const dmlCvpr: ThemePaper = {
  paperId: "W2620998106",
  title: DML_TITLE,
  year: 2018,
  venue: "CVPR",
  citationCount: 3000,
  abstract: "We propose a simple mutual learning strategy for training neural networks.",
  authors: dmlTeam,
  externalIds: { DOI: "10.1109/cvpr.2018.00454" },
};

/** Graph-node shape: plain-string authors, top-level `arxiv_id` / `doi`. */
const dmlArxivNode = {
  id: dmlArxiv.paperId,
  title: DML_TITLE,
  year: 2017,
  authors: dmlSurnames,
  arxiv_id: "1706.00384",
  doi: "10.48550/arxiv.1706.00384",
} as unknown as ThemeGraphNode;
const dmlCvprNode = {
  id: dmlCvpr.paperId,
  title: DML_TITLE,
  year: 2018,
  authors: dmlSurnames,
  doi: "10.1109/cvpr.2018.00454",
} as unknown as ThemeGraphNode;

function identityWith(...papers: ({ paperId: string } & VersionedTitlePaper)[]): TitleIdentity {
  const t = new TitleIdentity();
  for (const p of papers) t.register(p.paperId, p);
  return t;
}

describe("short-title-anchored-v1: why the existing indexes miss DML (#706)", () => {
  it("the 3-word title has no identity key and no colon prefix", () => {
    expect(titleIdentityKey(DML_TITLE)).toBeNull();
    expect(versionedTitleName(DML_TITLE)).toBeNull();
  });
});

describe("short-title-anchored-v1: unit rules (#706)", () => {
  it("folds the CVPR record into the registered arXiv record, either way round", () => {
    expect(identityWith(dmlArxiv).resolveWithRule(dmlCvpr)).toEqual({
      id: dmlArxiv.paperId,
      rule: SHORT_TITLE_RULE,
    });
    expect(identityWith(dmlCvpr).resolveWithRule(dmlArxiv)).toEqual({
      id: dmlCvpr.paperId,
      rule: SHORT_TITLE_RULE,
    });
  });

  it("works across record shapes: graph node registered, candidate resolved (and reverse)", () => {
    const t = new TitleIdentity();
    t.register(dmlArxivNode.id, dmlArxivNode as unknown as Record<string, unknown>);
    expect(t.resolveWithRule(dmlCvpr)).toEqual({ id: dmlArxiv.paperId, rule: SHORT_TITLE_RULE });
    const u = new TitleIdentity();
    u.register(dmlCvprNode.id, dmlCvprNode as unknown as Record<string, unknown>);
    expect(u.resolveWithRule(dmlArxiv)).toEqual({ id: dmlCvpr.paperId, rule: SHORT_TITLE_RULE });
  });

  it("resolve() (title-only, unrecorded) still returns null for the short title", () => {
    expect(identityWith(dmlArxiv).resolve(dmlCvpr)).toBeNull();
    expect(identityWith(dmlCvpr).resolve(dmlArxiv)).toBeNull();
  });

  it("rejects a different first author", () => {
    const reordered = {
      ...dmlCvpr,
      authors: [dmlTeam[1]!, dmlTeam[0]!, dmlTeam[2]!, dmlTeam[3]!],
    };
    expect(identityWith(dmlArxiv).resolveWithRule(reordered)).toBeNull();
  });

  it("rejects when both records carry an arXiv id", () => {
    const both = {
      ...dmlCvpr,
      externalIds: { ArXiv: "1706.00384", DOI: "10.1109/cvpr.2018.00454" },
    };
    expect(identityWith(dmlArxiv).resolveWithRule(both)).toBeNull();
  });

  it("rejects when neither record carries an arXiv id", () => {
    const noArxiv = { ...dmlArxiv, externalIds: { DOI: "10.48550/arXiv.1706.00384" } };
    expect(identityWith(noArxiv).resolveWithRule(dmlCvpr)).toBeNull();
  });

  it("rejects a year gap of 2", () => {
    expect(identityWith(dmlArxiv).resolveWithRule({ ...dmlCvpr, year: 2019 })).toBeNull();
  });

  it("rejects an unknown year on either record", () => {
    expect(identityWith(dmlArxiv).resolveWithRule({ ...dmlCvpr, year: null })).toBeNull();
    expect(identityWith({ ...dmlArxiv, year: null }).resolveWithRule(dmlCvpr)).toBeNull();
  });

  it("rejects when the surname sets are not contained, even with the same first author", () => {
    // Same first author (Zhang) and 4 authors, but Xiang is missing from
    // the candidate's team: the smaller set is not contained in the larger.
    const swapped = {
      ...dmlCvpr,
      authors: [dmlTeam[0]!, { name: "Someone Else" }, dmlTeam[2]!, dmlTeam[3]!],
    };
    expect(identityWith(dmlArxiv).resolveWithRule(swapped)).toBeNull();
  });

  it("an ambiguous versioned group is not bypassed by the short-title rule (#637)", () => {
    // A colon title short enough for the short index ("abc def": 2 words,
    // 7 chars). With both the plain preprint and the v2 preprint registered,
    // a venue version hits BOTH under versioned-title-v1 (ambiguous, #637)
    // and must stay its own node — the short rule must not pick the plain
    // one by exact title and misattribute the v2 venue version to it.
    const team = [{ name: "Ann Lee" }, { name: "Bob Chen" }];
    const plain = {
      paperId: "plainArxiv",
      title: "ABC: Def",
      year: 2017,
      authors: team,
      externalIds: { ArXiv: "1701.00001", DOI: "10.48550/arXiv.1701.00001" },
    };
    const v2 = {
      paperId: "v2Arxiv",
      title: "ABC v2: Def",
      year: 2018,
      authors: team,
      externalIds: { ArXiv: "1801.00002", DOI: "10.48550/arXiv.1801.00002" },
    };
    const venue = {
      paperId: "venueDoi",
      title: "ABC: Def",
      year: 2018,
      authors: team,
      externalIds: { DOI: "10.1109/xyz.2018.00001" },
    };
    expect(identityWith(plain, v2).resolveWithRule(venue)).toBeNull();
    // Without the v2 record the versioned rule answers uniquely (unchanged).
    expect(identityWith(plain).resolveWithRule(venue)).toEqual({
      id: "plainArxiv",
      rule: "versioned-title-v1",
    });
  });

  it("rejects two different venue DOIs (conference vs journal extension)", () => {
    const conf = {
      ...dmlArxiv,
      externalIds: { ArXiv: "1706.00384", DOI: "10.1109/cvpr.2018.00454" },
    };
    const journal = { ...dmlCvpr, externalIds: { DOI: "10.1109/tpami.2019.00001" } };
    expect(identityWith(conf).resolveWithRule(journal)).toBeNull();
  });

  it("rejects a single-author record (one shared surname is a coincidence)", () => {
    const soloA = { ...dmlArxiv, authors: [dmlTeam[0]!] };
    // Same surname, another person (#1081: the same FULL name folds under
    // its own rule, soloAuthorDedup1081.test.ts).
    const soloB = { ...dmlCvpr, authors: [{ name: "Yan Zhang" }] };
    expect(identityWith(soloA).resolveWithRule(soloB)).toBeNull();
  });

  it("merges nothing when two registered records both qualify (ambiguous)", () => {
    const twinA = { ...dmlArxiv, paperId: "dmlTwinA" };
    const twinB = {
      ...dmlArxiv,
      paperId: "dmlTwinB",
      externalIds: { ArXiv: "1706.99999", DOI: "10.48550/arXiv.1706.99999" },
    };
    expect(identityWith(twinA, twinB).resolveWithRule(dmlCvpr)).toBeNull();
  });

  it("never indexes a one-word title, even with matching anchors", () => {
    const a = { ...dmlArxiv, title: "Introduction" };
    const b = { ...dmlCvpr, title: "Introduction" };
    expect(identityWith(a).resolveWithRule(b)).toBeNull();
  });

  it("keeps 'Cats and dogs' by different teams apart (anchors, not the title)", () => {
    const a = {
      ...dmlArxiv,
      title: "Cats and dogs",
      authors: [{ name: "Ann Lee" }, { name: "Bob Chen" }],
    };
    const b = {
      ...dmlCvpr,
      title: "Cats and dogs",
      authors: [{ name: "Cara Diaz" }, { name: "Dan Evans" }],
    };
    expect(identityWith(a).resolveWithRule(b)).toBeNull();
  });
});

// ---- BFS integration: the fold happens before edges are created ----

function paper(
  pid: string,
  title: string,
  year: number,
  extra: Partial<ThemePaper> = {},
): ThemePaper {
  return {
    paperId: pid,
    title,
    year,
    venue: "NeurIPS",
    citationCount: 100,
    abstract: `${"Unrelated filler text. ".repeat(4)}`,
    authors: [],
    externalIds: {},
    ...extra,
  };
}

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "bfs-short-title-"));
});
afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

function jsonResp(status: number, body: unknown): HttpResponseLike {
  return { status, json: async () => body };
}

function bfsDeps(refs: Record<string, ThemePaper[]>): FetchRelatedDeps {
  const fetchImpl = async (url: string, _init: FetchInit): Promise<HttpResponseLike> => {
    for (const [id, list] of Object.entries(refs)) {
      if (url.includes(`/paper/${id}/references`)) {
        return jsonResp(200, {
          data: list.map((p) => ({ citedPaper: p, isInfluential: true, intents: ["methodology"] })),
        });
      }
    }
    if (url.includes("/references") || url.includes("/citations"))
      return jsonResp(200, { data: [] });
    throw new Error(`unexpected ${url}`);
  };
  return { fetchImpl, cacheDir, sleep: async () => {}, logger: { warn: () => {} } };
}

const OPTS = {
  depth: 1,
  width: 8,
  maxSeedCite: 10 ** 9,
  provider: null,
  llmStrict: "off",
  currentYear: 2026,
};

const seed1 = paper("kdseed1", "Distilling the Knowledge in a Neural Network", 2015);
const seed2 = paper("kdseed2", "Knowledge Distillation for Model Compression", 2019);
const other1 = paper("p1", "A Survey of Knowledge Distillation Methods", 2020);
const other2 = paper("p2", "Compressing Neural Networks with Knowledge Transfer", 2021);

describe("BFS folds the short-title pair and consolidates its edges (#706)", () => {
  it("two seeds' reference lists: one node, both records' edges on the survivor", async () => {
    const result = await runBfsAndDescendants(
      [seed1, seed2],
      OPTS,
      bfsDeps({ kdseed1: [dmlArxiv, other1], kdseed2: [dmlCvpr, other2] }),
    );
    expect([...result.nodes.keys()].sort()).toEqual([
      "W2951168573",
      "kdseed1",
      "kdseed2",
      "p1",
      "p2",
    ]);
    expect(result.titleMerged).toBe(1);
    expect(result.versionMerges).toEqual([
      {
        rule: SHORT_TITLE_RULE,
        survivor: "W2951168573",
        merged: "W2620998106",
        survivor_title: DML_TITLE,
        merged_title: DML_TITLE,
      },
    ]);
    // No edge references the merged-away ID; the survivor's adjacency is
    // the UNION of both records' adjacencies (arXiv record: seed1; CVPR
    // record: seed2). Reference info: in the real KD pair the two records
    // carry degree 6 and 26 — none of those edges may be lost by the fold.
    const mergedId = "W2620998106";
    expect(result.edges.some((e) => e.src === mergedId || e.dst === mergedId)).toBe(false);
    const keys = result.edges.map((e) => `${e.src}\u0000${e.dst}\u0000${e.relation}`);
    expect(new Set(keys).size).toBe(keys.length);
    const survivor = "W2951168573";
    const neighbors = new Set(
      result.edges
        .filter((e) => e.src === survivor || e.dst === survivor)
        .map((e) => (e.src === survivor ? e.dst : e.src)),
    );
    expect([...neighbors].sort()).toEqual(["kdseed1", "kdseed2"]);
    expect(result.edges.map((e) => `${e.src}>${e.dst}`).sort()).toEqual([
      "W2951168573>kdseed1",
      "W2951168573>kdseed2",
      "p1>kdseed1",
      "p2>kdseed2",
    ]);
  });

  it("both records in ONE reference list: one node, one edge, one recorded merge", async () => {
    const result = await runBfsAndDescendants(
      [seed1],
      OPTS,
      bfsDeps({ kdseed1: [dmlArxiv, dmlCvpr] }),
    );
    expect([...result.nodes.keys()].sort()).toEqual(["W2951168573", "kdseed1"]);
    expect(result.titleMerged).toBe(1);
    expect(result.versionMerges).toEqual([
      {
        rule: SHORT_TITLE_RULE,
        survivor: "W2951168573",
        merged: "W2620998106",
        survivor_title: DML_TITLE,
        merged_title: DML_TITLE,
      },
    ]);
    expect(result.edges.map((e) => `${e.src}>${e.dst}`)).toEqual(["W2951168573>kdseed1"]);
    const keys = result.edges.map((e) => `${e.src}\u0000${e.dst}\u0000${e.relation}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

// ---- Influential-classics path: a twin candidate never becomes a node ----

function lineageNode(id: string): ThemeGraphNode {
  return {
    id,
    title: `Lineage paper ${id} for deep mutual learning`,
    year: 2019,
    venue: "CVPR",
    venue_tier: "top",
    authors: [],
    kinds: [],
    citation_count: 900,
    github_stars: 0,
    tldr: "",
  } as unknown as ThemeGraphNode;
}

function lineageWith(extra: ThemeGraphNode[]): Map<string, ThemeGraphNode> {
  const nodes = new Map<string, ThemeGraphNode>();
  for (let i = 0; i < 34; i += 1) {
    const id = `n${String(i).padStart(2, "0")}`;
    nodes.set(id, lineageNode(id));
  }
  for (const n of extra) nodes.set(n.id, n);
  return nodes;
}

function cite(tally: OutsideReferenceTally, p: ThemePaper, citers: number): void {
  for (let i = 0; i < citers; i += 1)
    recordOutsideReference(tally, p, `n${String(i).padStart(2, "0")}`);
}

function classicOpts(
  tally: OutsideReferenceTally,
  theme: string,
  logs: string[],
): Parameters<typeof addInfluentialClassics>[2] {
  return {
    tally,
    scope: new TopicScope(theme, []),
    relevance: null,
    maxSeedCite: 3797,
    admissions: new Map<string, NodeAdmission>(),
    currentYear: 2026,
    provider: null,
    strictMode: "off",
    logger: { warn: () => {}, info: (msg: string) => logs.push(msg) },
  };
}

describe("influential classics: a twin record is skipped with the rule logged (#706)", () => {
  it("short-title twin: no second node, rule name in the log", async () => {
    const nodes = lineageWith([dmlArxivNode]);
    const edges: ThemeEdge[] = [];
    const tally: OutsideReferenceTally = new Map();
    // 9/35 citers (>= 5 and >= 25%), citation count above the 2x ceiling.
    cite(tally, { ...dmlCvpr, citationCount: 12_000 }, 9);
    const logs: string[] = [];
    const result = await addInfluentialClassics(
      nodes,
      edges,
      classicOpts(tally, "Deep Mutual Learning", logs),
    );
    expect(nodes.has(dmlCvpr.paperId)).toBe(false);
    expect(nodes.size).toBe(35);
    expect(result.admitted).toEqual([]);
    expect(edges).toEqual([]);
    expect(
      logs.some(
        (l) =>
          l.includes(`is another record of ${dmlArxiv.paperId}`) && l.includes(SHORT_TITLE_RULE),
      ),
    ).toBe(true);
  });

  it("versioned-title twin: also skipped now (resolveWithRule on this path)", async () => {
    const gnnTeam = ["Costas Mavromatis", "George Karypis"];
    const gnnArxivNode = {
      id: "gnnArxiv",
      title: "GNN-RAG: Graph Neural Retrieval for Large Language Model Reasoning",
      year: 2024,
      authors: gnnTeam,
      arxiv_id: "2405.20139",
    } as unknown as ThemeGraphNode;
    const gnnAcl = paper(
      "gnnAcl",
      "GNN-RAG: Graph Neural Retrieval for Efficient Large Language Model Reasoning on Knowledge Graphs",
      2025,
      {
        citationCount: 12_000,
        authors: gnnTeam.map((name) => ({ name })),
        externalIds: { DOI: "10.18653/v1/2025.findings-acl.856" },
      },
    );
    const nodes = lineageWith([gnnArxivNode]);
    const edges: ThemeEdge[] = [];
    const tally: OutsideReferenceTally = new Map();
    cite(tally, gnnAcl, 9);
    const logs: string[] = [];
    const result = await addInfluentialClassics(nodes, edges, classicOpts(tally, "GNN-RAG", logs));
    expect(nodes.has("gnnAcl")).toBe(false);
    expect(nodes.size).toBe(35);
    expect(result.admitted).toEqual([]);
    expect(edges).toEqual([]);
    expect(
      logs.some(
        (l) => l.includes("is another record of gnnArxiv") && l.includes("versioned-title-v1"),
      ),
    ).toBe(true);
  });
});
