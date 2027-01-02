/**
 * #1081: the published Generative Adversarial Networks lineage held one paper
 * twice: the NeurIPS / arXiv record (2014) and its republication in
 * Communications of the ACM (2020). The short-title rule takes versions at
 * most one year apart. The records below carry the values OpenAlex returned
 * on 2027-01-01 (W4298289240, W3096831136, W4388937529, W1710476689).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import {
  addInfluentialClassics,
  type NodeAdmission,
  runBfsAndDescendants,
} from "../../../src/lineage/theme/bfs.js";
import { buildThemeLineage } from "../../../src/lineage/theme/build.js";
import {
  findReprintFolds,
  findSamePaperPairs,
  isReprintPair,
  TitleIdentity,
  type VersionedTitlePaper,
} from "../../../src/lineage/theme/dedup.js";
import type { ThemeEdge } from "../../../src/lineage/theme/edges.js";
import {
  type OutsideReferenceTally,
  recordOutsideReference,
} from "../../../src/lineage/theme/influentialClassics.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import { TopicScope } from "../../../src/lineage/theme/topicScope.js";

const RULE = "reprint-all-authors-v1";
const names = (...xs: string[]) => xs.map((name) => ({ name }));
const TEAM = names(
  "Ian J. Goodfellow",
  "Jean Pouget-Abadie",
  "Mehdi Mirza",
  "Bing Xu",
  "David Warde-Farley",
  "Sherjil Ozair",
  "Aaron C. Courville",
  "Yoshua Bengio",
);

const neurips: ThemePaper = {
  paperId: "openalex:W4298289240",
  title: "Generative Adversarial Networks",
  year: 2014,
  venue: "neural information processing systems",
  citationCount: 10403,
  abstract: "We propose a new framework for estimating generative models.",
  authors: TEAM,
  externalIds: { ArXiv: "1406.2661", DOI: "10.48550/arxiv.1406.2661" },
};
const cacm: ThemePaper = {
  paperId: "openalex:W3096831136",
  title: "Generative adversarial networks",
  year: 2020,
  venue: "Communications of the ACM",
  citationCount: 23419,
  abstract: "Generative adversarial networks are a kind of artificial intelligence algorithm.",
  authors: TEAM,
  externalIds: { DOI: "10.1145/3422622" },
};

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

/** Checked in both directions: the rule must not depend on the order. */
function pair(a: VersionedTitlePaper, b: VersionedTitlePaper): boolean {
  const r = isReprintPair(a, b);
  expect(isReprintPair(b, a)).toBe(r);
  return r;
}

describe("republication rule: what is one paper (#1081)", () => {
  it("the real pair, which no earlier rule answers because of the years", () => {
    expect(pair(neurips, cacm)).toBe(true);
    const t = new TitleIdentity();
    t.register(neurips.paperId, neurips);
    expect(t.resolveWithRule(cacm)).toBeNull();
    // The year alone kept it out.
    expect(t.resolveWithRule({ ...cacm, year: 2015 })?.id).toBe(neurips.paperId);
  });

  const different: [string, Partial<ThemePaper>][] = [
    [
      "the same title by another author (W4388937529)",
      {
        year: 2023,
        authors: names("Moez Krichen"),
        externalIds: { DOI: "10.1109/icccnt56998.2023.10306417" },
      },
    ],
    [
      "a book chapter with the same title (W1710476689)",
      {
        year: 2022,
        authors: names("Iddo Drori"),
        externalIds: { DOI: "10.1017/9781108891530.013" },
      },
    ],
    ["a sequel", { title: "Generative Adversarial Networks v2" }],
    ["a longer title", { title: "Generative Adversarial Networks: An Overview" }],
    ["a title that differs by +", { title: "Generative Adversarial Networks++" }],
    ["one author missing", { authors: TEAM.slice(0, 7) }],
    ["one author replaced", { authors: [...TEAM.slice(0, 7), { name: "Samy Bengio" }] }],
    [
      "another person of the same surname first",
      { authors: [{ name: "Ivan Goodfellow" }, ...TEAM.slice(1)] },
    ],
    ["authors as initials", { authors: [{ name: "I. J. Goodfellow" }, ...TEAM.slice(1)] }],
    ["no authors", { authors: [] }],
    ["an unknown year", { year: null }],
    ["an arXiv id of its own", { externalIds: { ArXiv: "2001.00001", DOI: "10.1145/3422622" } }],
  ];
  it.each(different)("not one paper: %s", (_name, change) => {
    expect(pair(neurips, { ...cacm, ...change } as ThemePaper)).toBe(false);
  });

  it("not one paper: no arXiv id on either record", () => {
    expect(pair({ ...neurips, externalIds: {} }, cacm)).toBe(false);
  });

  it("not one paper: two publisher DOIs (Learning without Forgetting, left as it is)", () => {
    const team = names("Zhizhong Li", "Derek Hoiem");
    const title = "Learning without Forgetting";
    const tpami = {
      title,
      authors: team,
      year: 2017,
      externalIds: { ArXiv: "1606.09282", DOI: "10.1109/tpami.2017.2773081" },
    };
    const eccv = { title, authors: team, externalIds: { DOI: "10.1007/978-3-319-46493-0_37" } };
    expect(pair(tpami, { ...eccv, year: 2016 })).toBe(false);
    // Not because of the year: the same pair four years apart.
    expect(pair(tpami, { ...eccv, year: 2013 })).toBe(false);
    expect(pair(tpami, { ...eccv, year: 2013, externalIds: {} })).toBe(true);
  });

  it("not one paper: a short title or a single author", () => {
    const short = { title: "Deep Learning" };
    expect(pair({ ...neurips, ...short }, { ...cacm, ...short })).toBe(false);
    const solo = { authors: TEAM.slice(0, 1) };
    expect(pair({ ...neurips, ...solo }, { ...cacm, ...solo })).toBe(false);
  });
});

describe("findReprintFolds / findSamePaperPairs (#1081)", () => {
  const graph = (...ps: ThemePaper[]) => new Map(ps.map((p) => [p.paperId, p]));
  const fold = { survivor: neurips.paperId, merged: cacm.paperId };

  it("the earlier record survives, whichever came first", () => {
    for (const g of [graph(neurips, cacm), graph(cacm, neurips)]) {
      expect(findReprintFolds(g, new Set())).toEqual({ folds: [fold], kept: [] });
      expect(findReprintFolds(g, new Set([neurips.paperId])).folds).toEqual([fold]);
    }
  });

  it("a later record that is a seed stays, and is reported", () => {
    const r = findReprintFolds(graph(neurips, cacm), new Set([cacm.paperId]));
    expect(r).toEqual({ folds: [], kept: [fold] });
  });

  it("two possible partners: merges nothing", () => {
    const second = { ...cacm, paperId: "other", year: 2022, externalIds: {} };
    for (const g of [graph(neurips, cacm, second), graph(second, cacm, neurips)]) {
      expect(findReprintFolds(g, new Set())).toEqual({ folds: [], kept: [] });
    }
  });

  it("a pair left in a finished lineage is reported, never refused", () => {
    const asNode = (p: ThemePaper) => ({
      id: p.paperId,
      title: p.title,
      year: p.year,
      authors: p.authors.slice(0, 5).map((a) => a.name),
      arxiv_id: p.externalIds.ArXiv,
      doi: p.externalIds.DOI,
    });
    const r = findSamePaperPairs([asNode(neurips), asNode(cacm)]);
    expect(r.certain).toEqual([]);
    expect(r.possible.map((p) => p.evidence)).toEqual(["reprint"]);
  });
});

describe("the BFS keeps the earlier node (#1081)", () => {
  const base = (paperId: string, title: string, year: number): ThemePaper => ({
    ...neurips,
    paperId,
    title,
    year,
    citationCount: 20000,
    authors: names("Ann Lee", "Bob Chen"),
    externalIds: {},
  });
  const s1 = base("s1", "Progressive Growing of Generative Networks", 2018);
  const s2 = base("s2", "Style Based Generator for Generative Networks", 2021);

  function run(refs: Record<string, ThemePaper[]>, seeds = [s1, s2]) {
    return runBfsAndDescendants(
      seeds,
      {
        depth: 2,
        width: 8,
        maxSeedCite: 10 ** 9,
        provider: null,
        llmStrict: "off",
        currentYear: 2027,
      },
      {
        fetchImpl: async (url: string) => {
          const id = decodeURIComponent(/\/([^/]+)\/references/.exec(url)?.[1] ?? "");
          return resp(200, {
            data: (refs[id] ?? []).map((citedPaper) => ({
              citedPaper,
              isInfluential: true,
              intents: ["methodology"],
            })),
          });
        },
        cacheDir: tmp("reprint-bfs-"),
        sleep: async () => {},
        logger: { warn: () => {} },
      },
    );
  }

  const [early, late] = [
    { ...neurips, paperId: "early" },
    { ...cacm, paperId: "late" },
  ];
  it.each([
    ["the earlier record first", { s1: [early], s2: [late] }],
    ["the later record first", { s1: [late], s2: [early] }],
    ["both in one list", { s1: [late, early] }],
  ])("%s: 2014, the larger count, no edge of the later record", async (_name, refs) => {
    const r = await run(refs);
    expect([...r.nodes.keys()].sort()).toEqual(["early", "s1", "s2"]);
    expect(r.nodes.get("early")).toMatchObject({
      year: 2014,
      venue: neurips.venue,
      arxiv_id: "1406.2661",
      citation_count: 23419,
    });
    for (const e of r.edges) expect([e.src, e.dst]).not.toContain("late");
    expect(r.edges.some((e) => e.src === "early")).toBe(true);
    expect(r.versionMerges).toEqual([
      {
        rule: RULE,
        survivor: "early",
        merged: "late",
        survivor_title: neurips.title,
        merged_title: cacm.title,
      },
    ]);
  });

  it.each([
    ["the later one from OpenAlex", 15000, 0, 23419, undefined],
    ["the later one from S2", 0, 30000, 30000, "semantic_scholar"],
    ["the earlier one from S2", 40000, 30000, 40000, "semantic_scholar"],
  ])("the larger count keeps its own source: %s", async (_name, s2Early, s2Late, count, source) => {
    const r = await run({
      s1: [{ ...early, _s2_citation_count: s2Early } as ThemePaper],
      s2: [{ ...late, _s2_citation_count: s2Late } as ThemePaper],
    });
    expect([...r.nodes.keys()].sort()).toEqual(["early", "s1", "s2"]);
    expect(r.nodes.get("early")?.citation_count).toBe(count);
    expect(r.nodes.get("early")?.citation_count_source).toBe(source);
  });

  it("compares every author, not the five a node keeps", async () => {
    const other = { ...late, authors: [...TEAM.slice(0, 7), { name: "Samy Bengio" }] };
    const r = await run({ s1: [early], s2: [other] });
    expect([...r.nodes.keys()].sort()).toEqual(["early", "late", "s1", "s2"]);
    expect(r.versionMerges).toEqual([]);
  });

  it("never removes a seed", async () => {
    const r = await run({ late: [], s1: [early] }, [late, s1]);
    expect([...r.nodes.keys()].sort()).toEqual(["early", "late", "s1"]);
    expect(r.nodes.get("late")?.is_focus).toBe(true);
  });
});

describe("influential classics: a republication never comes back as a node (#1081)", () => {
  const graphNode = (p: ThemePaper) => ({
    id: p.paperId,
    title: p.title,
    year: p.year,
    venue: p.venue,
    venue_tier: "top",
    authors: p.authors.slice(0, 5).map((a) => a.name),
    kinds: [],
    citation_count: p.citationCount,
    github_stars: 0,
    tldr: "",
    arxiv_id: p.externalIds.ArXiv,
    doi: p.externalIds.DOI,
  });

  /** `inGraph` is a node (if any); nine of 30 others cite the first
   * candidate, ten the next, so a later argument is judged earlier. `z` =
   * embedding scores by id (none = the title decides). */
  async function run(
    inGraph: ThemePaper | null,
    candidates: ThemePaper[],
    z: Record<string, number> | null = null,
  ) {
    const others = Array.from({ length: 30 }, (_, i) =>
      graphNode({
        ...neurips,
        paperId: `n${i}`,
        title: `Method ${i} for Generative Adversarial Networks`,
        year: 2022,
        externalIds: {},
      }),
    );
    const nodes = new Map(
      [...(inGraph ? [graphNode(inGraph)] : []), ...others].map((n) => [n.id, n]),
    );
    const tally: OutsideReferenceTally = new Map();
    candidates.forEach((c, k) => {
      for (let i = 0; i < 9 + k; i += 1) recordOutsideReference(tally, c, `n${i}`);
    });
    const logs: string[] = [];
    await addInfluentialClassics(
      nodes as unknown as Parameters<typeof addInfluentialClassics>[0],
      [] as ThemeEdge[],
      {
        tally,
        scope: new TopicScope("Generative Adversarial Networks", []),
        relevance: z && ({ ensure: async () => {}, z: (id: string) => z[id] ?? null } as never),
        maxSeedCite: 1000,
        admissions: new Map<string, NodeAdmission>(),
        currentYear: 2027,
        provider: null,
        strictMode: "off",
        authorsById: new Map(inGraph ? [[inGraph.paperId, inGraph.authors]] : []),
        logger: { warn: () => {}, info: (m: string) => logs.push(m) },
      },
    );
    const has = candidates.filter((c) => nodes.has(c.paperId)).map((c) => c.paperId);
    return { has, log: logs.join("\n") };
  }

  it("the later record of a node is left out, with the rule logged", async () => {
    const r = await run(neurips, [cacm]);
    expect(r.has).toEqual([]);
    expect(r.log).toContain(`is another record of ${neurips.paperId}`);
    expect(r.log).toContain(RULE);
  });

  it("another team's paper of the same title is admitted", async () => {
    const authors = [...TEAM.slice(0, 7), { name: "Samy Bengio" }];
    expect((await run(neurips, [{ ...cacm, authors }])).has).toEqual([cacm.paperId]);
  });

  // Both records are classics of one run; neither is a node before it.
  it("two classics, the earlier record judged first: eight authors compared", async () => {
    const r = await run(null, [cacm, neurips]);
    expect(r.has).toEqual([neurips.paperId]);
    expect(r.log).toContain(`${cacm.paperId} is another record of ${neurips.paperId}`);
  });

  it("two classics, the later record cited more: the earlier one is the node", async () => {
    const r = await run(null, [neurips, cacm]);
    expect(r.has).toEqual([neurips.paperId]);
    expect(r.log).toContain(`${cacm.paperId} is another record of ${neurips.paperId}`);
  });

  it("the gate keeps the earlier record out: the later one still enters", async () => {
    const z = { [neurips.paperId]: -50, [cacm.paperId]: 50 };
    for (const both of [
      [neurips, cacm],
      [cacm, neurips],
    ])
      expect((await run(null, both, z)).has).toEqual([cacm.paperId]);
  });

  it("two classics of one title whose sixth-or-later author differs are both nodes", async () => {
    const other = { ...cacm, authors: [...TEAM.slice(0, 7), { name: "Samy Bengio" }] };
    for (const both of [
      [neurips, other],
      [other, neurips],
    ])
      expect((await run(null, both)).has).toEqual(both.map((p) => p.paperId));
  });
});

describe("buildThemeLineage: one node dated 2014 (#1081)", () => {
  interface W {
    id: number;
    title: string;
    year: number;
    cites: number;
    refs: number[];
    authors?: string[];
    doi?: string;
    arxiv?: string;
  }
  const team = TEAM.map((a) => a.name);
  // The seed W1 (2019) and W11 cite only the 2020 record, W12 only the 2014
  // one. The 2020 text itself cites W13 (2018).
  const WORKS: W[] = [
    {
      id: 1,
      title: "Progressive Growing of Generative Adversarial Networks",
      year: 2019,
      cites: 20000,
      refs: [3096831136, 11, 12, 13, 14, 15],
    },
    ...[11, 12, 13, 14, 15].map((id) => ({
      id,
      title: `Method ${id} for Generative Adversarial Networks`,
      year: 2018,
      cites: 400 + id,
      refs: id === 11 ? [3096831136] : id === 12 ? [4298289240] : [11, 12].filter((x) => x < id),
    })),
    {
      id: 4298289240,
      title: neurips.title,
      year: 2014,
      cites: 10403,
      refs: [],
      authors: team,
      arxiv: "1406.2661",
      doi: "10.48550/arxiv.1406.2661",
    },
    {
      id: 3096831136,
      title: cacm.title,
      year: 2020,
      cites: 23419,
      refs: [13],
      authors: team,
      doi: "10.1145/3422622",
    },
  ];
  const work = (w: W) => {
    const inverted: Record<string, number[]> = {};
    `${w.title}. We train generative adversarial networks on images.`.split(" ").forEach((t, i) => {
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
      authorships: (w.authors ?? [`Author ${w.id}`]).map((display_name) => ({
        author: { display_name },
      })),
      abstract_inverted_index: inverted,
      primary_location: { source: { display_name: "CVPR" } },
      referenced_works: w.refs.map((r) => `https://openalex.org/W${r}`),
      ids:
        w.doi && !w.arxiv ? {} : { arxiv_id: w.arxiv ?? `1801.${String(w.id).padStart(5, "0")}` },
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

  it("citations of both records reach it as its own edges, dated 2014", async () => {
    const docsRoot = tmp("reprint-docs-");
    const cacheDir = tmp("reprint-build-");
    const out = await buildThemeLineage(
      {
        theme: "Generative Adversarial Networks",
        depth: 2,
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
        wallClockNow: () => new Date("2027-01-01T00:00:00Z"),
        influentialClassics: true,
      },
    );
    const art = JSON.parse(readFileSync(out, "utf-8")) as {
      nodes: { id: string; title: string; year: number }[];
      edges: { src: string; dst: string; rationale: string }[];
      meta: { version_merges?: unknown[]; suspect_records?: unknown };
    };
    const same = art.nodes.filter((n) => n.title.toLowerCase() === cacm.title.toLowerCase());
    expect(same).toMatchObject([{ id: neurips.paperId, year: 2014 }]);
    expect(art.meta.version_merges).toMatchObject([
      { rule: RULE, survivor: neurips.paperId, merged: cacm.paperId },
    ]);
    const own = art.edges.filter((e) => [e.src, e.dst].includes(neurips.paperId));
    expect(own.map((e) => `${e.src}>${e.dst}`).sort()).toEqual(
      ["openalex:W1", "openalex:W11", "openalex:W12"].map((d) => `${neurips.paperId}>${d}`),
    );
    for (const e of own) {
      expect(e.rationale).toContain("(2014)");
      expect(e.rationale).not.toContain("(2020)");
    }
    expect(JSON.stringify(art.edges)).not.toContain(cacm.paperId);
  });
});
