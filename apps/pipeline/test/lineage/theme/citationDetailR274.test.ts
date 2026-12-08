/**
 * R2-74 (#592): the optional edge `citation` detail is display/audit data.
 *
 *  - It is written only while the final edge is still the rule's own result
 *    (S2-derived method, relation = the rule's v1 mapping, quote hash = the
 *    quote in the rationale); an LLM answer, an LLM downgrade, a relation
 *    guard downgrade or a tampered quote drops it.
 *  - It never changes anything else: the same inputs built with the field
 *    on and off (`PAPERPILOT_CITATION_DETAIL=off`) give identical edges once
 *    the field is removed — replayed over the published strong edges and a
 *    sample of plain citations of every published theme, and over a whole
 *    `buildThemeLineage` run.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { citationDetailProblem } from "@paperpilot/core/citation-function";
import { layoutFor } from "@paperpilot/core/layout";
import { validateArtifact } from "@paperpilot/core/schemas";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import type { LLMProvider } from "../../../src/collect/llm/provider.js";
import { classifyS2Pair, type PairSignals } from "../../../src/lineage/classify/apiRelations.js";
import { CITATION_DETAIL_ENV, sha256Hex } from "../../../src/lineage/classify/citationFunction.js";
import type { DerivedEdge } from "../../../src/lineage/classify/classify.js";
import { validateLineageArtifact } from "../../../src/lineage/contract/v1.js";
import { isSurveyLike } from "../../../src/lineage/shared/surveyLike.js";
import {
  type BuildThemeLineageDeps,
  buildThemeLineage,
  pickEdgeWinner,
} from "../../../src/lineage/theme/build.js";
import {
  apiCitationEdge,
  citationDetailStats,
  makeEdge,
  resetCitationDetailStats,
  type ThemeEdge,
} from "../../../src/lineage/theme/edges.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import { guardRelation } from "../../../src/lineage/theme/relationGuard.js";
import { S2CitationSource } from "../../../src/lineage/theme/s2Citations.js";
import {
  deriveS2Relation,
  newS2RelationStats,
  quoteText,
  ruleEdge,
  type S2RelationContext,
} from "../../../src/lineage/theme/s2Relations.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

function resp(status: number, body: unknown): HttpResponseLike {
  return { status, json: async () => body };
}

function paper(id: string, title: string, year: number, arxiv?: string): ThemePaper {
  return {
    paperId: id,
    title,
    year,
    venue: "NeurIPS",
    citationCount: 100,
    abstract: "a".repeat(80),
    authors: [{ name: "Ada Lovelace" }, { name: "Alan Turing" }],
    externalIds: arxiv ? { ArXiv: arxiv } : {},
  };
}

const A = paper("openalex:WA", "Graph Convolutional Networks for Things", 2017);
const B = paper("openalex:WB", "Attention on Graphs for Other Things", 2019, "1900.00001");
const SURVEY = paper("openalex:WS", "A Survey of Graph Learning", 2021);

function ref(contexts: string[], opts: { intents?: string[]; influential?: boolean } = {}) {
  return {
    contexts,
    intents: opts.intents ?? [],
    isInfluential: opts.influential ?? false,
    citedPaper: { paperId: "e".repeat(40), title: A.title, externalIds: {} },
  };
}

function sourceWith(refs: unknown[]): S2CitationSource {
  return new S2CitationSource(null, {
    fetchImpl: async () => resp(200, { data: refs }),
    sleep: async () => {},
  });
}

function llmAnswering(o: Record<string, unknown>): LLMProvider {
  return {
    name: "groq",
    model: "m1",
    enabled: true,
    batchSize: 1,
    evaluateBatch: async () => [],
    chat: async () => null,
    classifyRelation: vi.fn(async () => null),
    completeJson: vi.fn(async () =>
      JSON.stringify({
        refers_to_cited: true,
        relation: "builds_on",
        contrast: false,
        confidence: 0.85,
        rationale: "B は A のグラフ畳み込みを土台にする。",
        ...o,
      }),
    ),
  } as unknown as LLMProvider;
}

function ctx(refs: unknown[], provider: LLMProvider | null = null): S2RelationContext {
  return { source: sourceWith(refs), provider, stats: newS2RelationStats() };
}

function serialize(e: DerivedEdge, parent: ThemePaper = A, child: ThemePaper = B): ThemeEdge {
  return makeEdge(e, {
    srcId: String(parent.paperId),
    dstId: String(child.paperId),
    parent,
    child,
    intentRecord: {},
    provider: null,
  });
}

function omitCitation(edge: ThemeEdge): ThemeEdge {
  const { citation: _c, ...rest } = edge;
  return rest as ThemeEdge;
}

const BUILD = "We build on the graph convolution of [3] for our attention layer.";
const USAGE = "We use the dataset released by [3] for all experiments.";
const PROTOCOL = "We follow the training setting of [3] for all experiments.";
const CONTRAST = "Unlike [3], our model attends over neighbours instead of averaging them.";
const BACKGROUND = "Graph networks have become popular for relational data [3].";

describe("R2-74 citation detail on S2 rule edges", () => {
  it("writes the rule's function, basis, rule id, intents and the hash of the quoted sentence", async () => {
    const e = await deriveS2Relation(
      A,
      B,
      ctx([ref([PROTOCOL], { intents: ["methodology", "novelty"], influential: true })]),
    );
    const edge = serialize(e as DerivedEdge);
    expect(edge.relation).toBe("baseline_only");
    expect(edge.citation).toEqual({
      function: "follows_setup",
      basis: "sentence",
      rule: "phrase_protocol",
      intents: ["methodology"],
      influential: true,
      quote_sha256: sha256Hex(quoteText(PROTOCOL) as string),
    });
    expect(edge.rationale).toContain(`引用文: "${quoteText(PROTOCOL)}"`);
    expect(citationDetailProblem(edge.citation, edge.relation)).toBeNull();
    // #444's mark still rides along unchanged.
    expect(edge.s2_signal).toBe("influential_methodology");
  });

  it("R2-78b: does not write a function the tier table does not write (uses_resource)", async () => {
    const e = await deriveS2Relation(
      A,
      B,
      ctx([ref([USAGE], { intents: ["methodology"], influential: true })]),
    );
    const edge = serialize(e as DerivedEdge);
    // The edge itself is what it was: only the optional label is gone.
    expect(edge.relation).toBe("baseline_only");
    expect(edge.rationale).toContain(`引用文: "${quoteText(USAGE)}"`);
    expect(edge.s2_signal).toBe("influential_methodology");
    expect(edge.citation).toBeUndefined();
  });

  it("labels a rule-only strong edge with its own function", async () => {
    const ext = serialize((await deriveS2Relation(A, B, ctx([ref([BUILD])]))) as DerivedEdge);
    expect([ext.relation, (ext.citation as { function: string }).function]).toEqual([
      "extends",
      "builds_on",
    ]);
    const con = serialize((await deriveS2Relation(A, B, ctx([ref([CONTRAST])]))) as DerivedEdge);
    expect([con.relation, (con.citation as { function: string }).function]).toEqual([
      "contrasts",
      "contrasts",
    ]);
  });

  it("drops the detail when the context LLM answered (provenance llm), confirm or downgrade", async () => {
    const confirm = await deriveS2Relation(A, B, ctx([ref([BUILD])], llmAnswering({})));
    expect(confirm?.provenance).toBe("llm");
    expect(serialize(confirm as DerivedEdge).citation).toBeUndefined();
    const down = await deriveS2Relation(
      A,
      B,
      ctx([ref([BUILD])], llmAnswering({ relation: "uses_resource" })),
    );
    expect(down?.relation).toBe("baseline_only");
    expect(serialize(down as DerivedEdge).citation).toBeUndefined();
  });

  it("drops it on baseline_with_hint (the rule's strong relation was replaced)", async () => {
    // Rule: contrasts; LLM: builds_on -> a different strong label -> baseline + hint.
    const e = await deriveS2Relation(
      A,
      B,
      ctx([ref([CONTRAST])], llmAnswering({ relation: "builds_on" })),
    );
    expect(e?.relation).toBe("baseline_only");
    expect(e?.provenance).toBe("s2_context_rule");
    expect(e?.citation).toBeUndefined();
    expect(serialize(e as DerivedEdge).citation).toBeUndefined();
  });

  it("drops it when the relation guard downgrades the edge, and counts the drop", async () => {
    resetCitationDetailStats();
    const ext = (await deriveS2Relation(A, B, ctx([ref([BUILD])]))) as DerivedEdge;
    expect(ext.citation?.function).toBe("builds_on");
    // The guard rewrites a strong claim whose citing paper is a survey.
    const guarded = guardRelation(ext, A, SURVEY);
    expect(guarded.relation).toBe("baseline_only");
    const edge = serialize(guarded, A, SURVEY);
    expect(edge.citation).toBeUndefined();
    expect(citationDetailStats).toEqual({ written: 0, dropped: 1 });
  });

  it("drops it when the quote in the rationale is not the hashed one, or the method is not S2-derived", async () => {
    const e = (await deriveS2Relation(A, B, ctx([ref([PROTOCOL])]))) as DerivedEdge;
    expect(serialize(e).citation).toBeDefined();
    expect(
      serialize({ ...e, rationale: e.rationale.replace("setting", "settings") }).citation,
    ).toBeUndefined();
    expect(serialize({ ...e, provenance: "citation_heuristic" }).citation).toBeUndefined();
    expect(serialize({ ...e, provenance: "intent_map" }).citation).toBeUndefined();
  });

  it("marks api_citation edges only when the list is Semantic Scholar's", () => {
    expect(serialize(apiCitationEdge(A, B, "semantic_scholar")).citation).toEqual({
      function: "cited_only",
      basis: "reference_list",
      rule: "api_citation",
    });
    expect(serialize(apiCitationEdge(A, B, "openalex")).citation).toBeUndefined();
    expect(serialize(apiCitationEdge(A, B, "crossref")).citation).toBeUndefined();
  });

  it("is not written with PAPERPILOT_CITATION_DETAIL=off, and nothing else differs", async () => {
    for (const contexts of [[BUILD], [PROTOCOL], [CONTRAST], [BACKGROUND]]) {
      const e = (await deriveS2Relation(
        A,
        B,
        ctx([ref(contexts, { influential: true })]),
      )) as DerivedEdge;
      const on = serialize(e);
      vi.stubEnv(CITATION_DETAIL_ENV, "off");
      const off = serialize(e);
      vi.unstubAllEnvs();
      expect(on.citation).toBeDefined();
      expect(off.citation).toBeUndefined();
      expect(omitCitation(on)).toEqual(off);
    }
  });
});

// ---------------------------------------------------------------------------
// Zero strong-edge flips: replay the published theme edges.
// ---------------------------------------------------------------------------

type Node = { id: string; title?: string; year?: number; authors?: unknown };
type PublishedEdge = {
  src: string;
  dst: string;
  relation: string;
  rationale: string;
  provenance: { classification: { method: string } };
  citation?: unknown;
};

/** The published theme files (read only; never written). */
function publishedThemes(): { slug: string; doc: { nodes: Node[]; edges: PublishedEdge[] } }[] {
  const dir = join(layoutFor(getRepoRoot()).published, "themes");
  return readdirSync(dir)
    .filter((d) => existsSync(join(dir, d, "lineage.json")))
    .sort()
    .map((slug) => ({
      slug,
      doc: JSON.parse(readFileSync(join(dir, slug, "lineage.json"), "utf-8")),
    }));
}

/** The sentence a published rule edge quotes, and whether it is from the abstract. */
function quotedOf(rationale: string): { text: string; fromAbstract: boolean } | null {
  const q = /引用文: "(.*)"\s*$/su.exec(rationale);
  if (q) return { text: q[1] as string, fromAbstract: false };
  const a = /要旨: "(.*)"\s*$/su.exec(rationale);
  return a ? { text: a[1] as string, fromAbstract: true } : null;
}

const STRONG = new Set(["extends", "contrasts", "successor", "supersedes"]);
const PLAIN_SAMPLE_PER_THEME = 40;

describe("R2-74: zero strong-edge flips on the published themes (field on vs off)", () => {
  it("replays every published strong rule edge and a sample of plain citations identically", () => {
    let replayed = 0;
    let strongReplayed = 0;
    let labelled = 0;
    const relOn: string[] = [];
    const relOff: string[] = [];
    for (const { slug, doc } of publishedThemes()) {
      const nodes = new Map(doc.nodes.map((n) => [n.id, n]));
      const copy = JSON.parse(JSON.stringify(doc)) as typeof doc;
      let plain = 0;
      doc.edges.forEach((edge, index) => {
        if (edge.provenance.classification.method !== "s2_context_rule") return;
        const strong = STRONG.has(edge.relation);
        if (!strong && plain >= PLAIN_SAMPLE_PER_THEME) return;
        const quoted = quotedOf(edge.rationale);
        if (quoted === null) return;
        if (!strong) plain += 1;
        const cited = nodes.get(edge.src) ?? { id: edge.src };
        const citing = nodes.get(edge.dst) ?? { id: edge.dst };
        const parent = {
          paperId: edge.src,
          title: cited.title,
          year: cited.year,
          authors: cited.authors,
        };
        const child = {
          paperId: edge.dst,
          title: citing.title,
          year: citing.year,
          authors: citing.authors,
        };
        const signals: PairSignals = {
          found: true,
          intents: [],
          contexts: quoted.fromAbstract ? [] : [quoted.text],
          isInfluential: false,
          citingTitle: citing.title,
          citingSurvey: isSurveyLike({ title: citing.title }),
          cited: parent as never,
          citingAbstract: quoted.fromAbstract ? quoted.text : null,
        };
        const r = classifyS2Pair(signals);
        const derived = ruleEdge(r, signals, { srcId: edge.src, dstId: edge.dst }, parent, child);
        if (derived === null) return;
        const guarded = guardRelation(derived, parent, child);
        const on = serialize(guarded, parent as never, child as never);
        vi.stubEnv(CITATION_DETAIL_ENV, "off");
        const off = serialize(guarded, parent as never, child as never);
        vi.unstubAllEnvs();
        expect([slug, omitCitation(on)]).toEqual([slug, off]);
        relOn.push(`${slug}\u0000${on.src}\u0000${on.dst}\u0000${on.relation}`);
        relOff.push(`${slug}\u0000${off.src}\u0000${off.dst}\u0000${off.relation}`);
        replayed += 1;
        if (strong) strongReplayed += 1;
        if (on.citation !== undefined) {
          labelled += 1;
          expect(citationDetailProblem(on.citation, on.relation)).toBeNull();
          // A published edge the replay reproduces may carry the label: the
          // whole file must still validate.
          if (on.relation === edge.relation)
            (copy.edges[index] as PublishedEdge).citation = on.citation;
        }
      });
      expect([slug, validateArtifact("lineage-artifact-v1", copy).errors]).toEqual([slug, null]);
      expect([slug, validateLineageArtifact(copy, { kind: "theme" })]).toEqual([slug, []]);
    }
    // Same relation for every replayed pair, so the same strong set.
    expect(relOn).toEqual(relOff);
    const strongOf = (xs: string[]) => xs.filter((x) => STRONG.has(x.split("\u0000")[3] as string));
    expect(strongOf(relOn)).toEqual(strongOf(relOff));
    expect(strongReplayed).toBeGreaterThan(0);
    expect(replayed).toBeGreaterThan(strongReplayed);
    expect(labelled).toBeGreaterThan(0);
    // Replays every published theme, so it grows with the data: CI took
    // 6.4-7.3 s against the default 5 s (#592).
  }, 60_000);
});

// ---------------------------------------------------------------------------
// A whole build, on vs off.
// ---------------------------------------------------------------------------

function s2Paper(pid: string, title: string, year: number, cites: number, arxivId: string) {
  return {
    paperId: pid,
    title,
    year,
    venue: "NeurIPS",
    citationCount: cites,
    abstract: "a".repeat(80),
    authors: [],
    externalIds: { ArXiv: arxivId },
  };
}

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function buildDeps(docsRoot: string): BuildThemeLineageDeps {
  const seed = s2Paper("seedn", "Gate Theme Seed Paper", 2020, 100, "2401.00001");
  const build = s2Paper("b".repeat(40), "Gate Theme Convolution Networks", 2016, 60, "1601.00010");
  const usage = s2Paper("c".repeat(40), "Gate Theme Benchmark Dataset", 2017, 50, "1701.00020");
  const plain = s2Paper("d".repeat(40), "Gate Theme Related Ideas", 2018, 40, "1801.00030");
  const cacheDir = tmp("c274-cache-");
  return {
    fetchImpl: async (url) => {
      if (url.includes("/references")) {
        return resp(200, {
          data: [
            {
              citedPaper: build,
              isInfluential: true,
              intents: ["methodology"],
              contexts: ["We build on the graph convolution of [3] for our seed layer."],
            },
            {
              citedPaper: usage,
              isInfluential: false,
              intents: [],
              contexts: ["We use the Gate Theme Benchmark Dataset for all experiments."],
            },
            {
              citedPaper: plain,
              isInfluential: false,
              intents: ["background"],
              contexts: ["Gate Theme Related Ideas studied similar questions before."],
            },
          ],
        });
      }
      if (url.includes("/citations")) return resp(200, { data: [] });
      return resp(200, { data: [seed], results: [] });
    },
    cacheDir,
    sleep: async () => {},
    docsRoot,
    identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
    githubCachePath: join(cacheDir, "github_stars.json"),
    wallClockNow: () => new Date("2026-11-29T00:00:00Z"),
    logger: {},
    buildProvider: () => {
      throw new Error("no LLM in this test");
    },
    s2Citations: { cachePath: null },
  };
}

const OPTS = {
  theme: "Gate Theme",
  depth: 1,
  seedsCount: 3,
  width: 4,
  sinceYear: null,
  lineageLlm: "off" as const,
  // R2-76: the usage reference is a dataset paper ("Gate Theme Benchmark
  // Dataset"); keep it so the `uses_resource` label is still exercised.
  excludeDatasetPapers: false,
};

type Payload = { edges: ThemeEdge[]; meta: Record<string, unknown> };

async function buildOnce(): Promise<Payload> {
  const out = await buildThemeLineage(OPTS, buildDeps(tmp("c274-docs-")));
  return JSON.parse(readFileSync(out, "utf-8")) as Payload;
}

describe("R2-74: buildThemeLineage with the citation detail on vs off", () => {
  it("differs only by the edge citation objects and the meta marker", async () => {
    const on = await buildOnce();
    vi.stubEnv(CITATION_DETAIL_ENV, "off");
    const off = await buildOnce();
    vi.unstubAllEnvs();
    expect(on.meta.citation_detail_version).toBe("citation-function-v1");
    expect(off.meta.citation_detail_version).toBeUndefined();
    expect(off.edges.some((e) => "citation" in e)).toBe(false);
    const labelled = on.edges.filter((e) => e.citation !== undefined);
    const fns = new Set(labelled.map((e) => (e.citation as { function: string }).function));
    // R2-78b: uses_resource is no longer written (core CITATION_FUNCTION_TIERS).
    expect([...fns].sort()).toEqual(["builds_on", "mentions"]);
    const strong = (p: Payload) => p.edges.filter((e) => STRONG.has(e.relation)).length;
    expect(strong(on)).toBeGreaterThan(0);
    expect(strong(on)).toBe(strong(off));
    expect(labelled.length).toBeGreaterThan(0);
    const { citation_detail_version: _v, ...onMeta } = on.meta;
    expect({ ...on, meta: onMeta, edges: on.edges.map(omitCitation) }).toEqual(off);
    expect(on.edges.map((e) => [e.src, e.dst, e.relation])).toEqual(
      off.edges.map((e) => [e.src, e.dst, e.relation]),
    );
    for (const e of labelled) expect(citationDetailProblem(e.citation, e.relation)).toBeNull();
    expect(validateArtifact("lineage-artifact-v1", on).errors).toBeNull();
  });
});

describe("duplicate-edge winner ignores the citation detail (#592 review)", () => {
  const base = {
    src: "a",
    dst: "b",
    relation: "baseline_only",
    rel: "baseline_only",
    rationale: "x",
    provenance: { classification: { method: "s2_context_rule" } },
  };
  const detail = {
    function: "mentions",
    basis: "sentence",
    rule: "context_no_cue",
    quote_sha256: "0".repeat(64),
  };

  it("picks the same edge with and without the labels", () => {
    const plain = { ...base, conf: 0.5, confidence: 0.5 };
    const labelled = { ...base, conf: 0.8, confidence: 0.8, citation: detail };
    const withLabels = pickEdgeWinner([labelled, plain] as never);
    const stripped = pickEdgeWinner([{ ...labelled, citation: undefined }, plain] as never);
    expect((withLabels as { conf: number }).conf).toBe((stripped as { conf: number }).conf);
    expect((withLabels as { conf: number }).conf).toBe(0.5);
  });

  it("the winner keeps its own citation detail", () => {
    const a = { ...base, conf: 0.5, confidence: 0.5, citation: detail };
    const b = { ...base, conf: 0.8, confidence: 0.8 };
    expect((pickEdgeWinner([b, a] as never) as { citation?: unknown }).citation).toEqual(detail);
  });
});
