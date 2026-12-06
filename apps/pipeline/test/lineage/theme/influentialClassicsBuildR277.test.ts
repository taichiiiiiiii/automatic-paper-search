/**
 * R2-77 (#674) follow-ups of the review of #677, at the level of
 * `buildThemeLineage`:
 *
 *  - an admitted classic goes through every later check (weak entry,
 *    pre-seed, low impact, publication) like any other node, and a dataset
 *    paper with the same lineage support is not admitted;
 *  - the classics' own reference lists are read (cross-node walk with the
 *    classics as citing papers), so a classic gets an edge to another
 *    admitted classic (FCN -> DeepLab) and to an older graph node;
 *  - with no classic admitted the artifact is byte-identical to a build
 *    with the pass off.
 *
 * Fake "Semantic Segmentation" field: one 2019 seed with 1,000 citations
 * (ceiling 2,000), six lineage parents, and two classics (FCN 45k, DeepLab
 * 13k) the ceiling drops from the seed's references. No network.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import { type BuildThemeLineageDeps, buildThemeLineage } from "../../../src/lineage/theme/build.js";
import type { TopicEmbedder } from "../../../src/lineage/theme/topicEmbedding.js";

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function resp(status: number, body: unknown): HttpResponseLike {
  return { status, headers: new Headers(), json: async () => structuredClone(body) };
}

interface W {
  id: number;
  title: string;
  year: number;
  cites: number;
  abstract?: string;
}

const SEED: W = {
  id: 1,
  title: "Context Aggregation Networks for Semantic Segmentation",
  year: 2019,
  cites: 1000,
};
/** W11..W15 (2018) can cite the classics; W16 (2015) is older than DeepLab. */
const PARENTS: W[] = [1, 2, 3, 4, 5, 6].map((i) => ({
  id: 10 + i,
  title: `Lineage Method ${i} for Semantic Segmentation`,
  year: i === 6 ? 2015 : 2018,
  cites: 400 + i,
}));
const FCN: W = {
  id: 100,
  title: "Fully Convolutional Networks for Semantic Segmentation",
  year: 2015,
  cites: 45_000,
};
const DEEPLAB: W = {
  id: 101,
  title: "DeepLab: Atrous Convolution for Semantic Segmentation",
  year: 2017,
  cites: 13_000,
};
/** Cited as often as FCN, above the ceiling, about the theme: a dataset. */
const BENCH: W = {
  id: 102,
  title: "A Large-Scale Benchmark Dataset for Semantic Segmentation of Urban Scenes",
  year: 2016,
  cites: 15_000,
  abstract:
    "We introduce a new dataset of street scenes with pixel-level semantic segmentation labels.",
};
/** An old classic without the theme term: enters only on the embedding
 * score, so the R2-35 pre-seed check must hold it to a quoted cue. */
const CRF: W = {
  id: 103,
  title: "Conditional Random Fields for Pixel Labelling",
  year: 2009,
  cites: 9_000,
  abstract: "We label every pixel of an image with a class using conditional random fields.",
};
/** Off-topic references of the seed (below the ceiling; the gate drops them). */
const OFF: W[] = [1, 2, 3, 4].map((i) => ({
  id: 200 + i,
  title: `Speech Recognition Study ${i}`,
  year: 2016,
  cites: 300,
  abstract: "We transcribe spoken audio with recurrent models.",
}));
const ALL = [SEED, ...PARENTS, FCN, DEEPLAB, BENCH, CRF, ...OFF];

/** Who cites whom (OpenAlex `referenced_works`). */
function referenceLists(classicCiters: number): Map<number, W[]> {
  const lists = new Map<number, W[]>([
    [SEED.id, [...PARENTS, FCN, DEEPLAB, BENCH, CRF, ...OFF]],
    // DeepLab builds on FCN and on the oldest lineage parent (W16, 2015).
    [DEEPLAB.id, [FCN, PARENTS[5] as W, BENCH]],
    [FCN.id, []],
    [BENCH.id, []],
    [CRF.id, []],
  ]);
  PARENTS.forEach((p, i) => {
    const refs: W[] = [BENCH];
    if (i < classicCiters) refs.push(FCN, DEEPLAB, CRF);
    lists.set(p.id, refs);
  });
  return lists;
}

function work(w: W, lists: Map<number, W[]>): Record<string, unknown> {
  const text =
    w.abstract ??
    `${w.title}. We label every pixel of an image with a class for semantic segmentation of scenes.`;
  const inverted: Record<string, number[]> = {};
  text.split(" ").forEach((t, i) => {
    inverted[t] = [...(inverted[t] ?? []), i];
  });
  return {
    id: `https://openalex.org/W${w.id}`,
    title: w.title,
    display_name: w.title,
    publication_year: w.year,
    cited_by_count: w.cites,
    type: "article",
    authorships: [{ author: { display_name: `Author ${w.id}` } }],
    abstract_inverted_index: inverted,
    primary_location: { source: { display_name: "CVPR" } },
    referenced_works: (lists.get(w.id) ?? []).map((r) => `https://openalex.org/W${r.id}`),
    ids: { arxiv_id: `${w.year - 2000}01.${String(w.id).padStart(5, "0")}` },
  };
}

function answer(url: string, lists: Map<number, W[]>): HttpResponseLike {
  const u = new URL(url);
  if (u.hostname !== "api.openalex.org") return resp(404, {});
  const byId = new Map(ALL.map((w) => [w.id, w]));
  const single = /^\/works\/W(\d+)$/.exec(u.pathname);
  if (single) {
    const w = byId.get(Number(single[1]));
    return w ? resp(200, work(w, lists)) : resp(404, { error: "not found" });
  }
  if (u.pathname !== "/works") return resp(404, {});
  if (u.searchParams.has("search")) {
    return resp(200, { results: [{ ...work(SEED, lists), relevance_score: 100 }] });
  }
  const filter = u.searchParams.get("filter") ?? "";
  if (filter.startsWith("openalex:")) {
    const ids = filter
      .slice("openalex:".length)
      .split("|")
      .map((s) => byId.get(Number(s.slice(1))))
      .filter((w): w is W => w !== undefined);
    return resp(200, { results: ids.map((w) => work(w, lists)) });
  }
  return resp(200, { results: [] });
}

/** Query -> [1, 0]; the seed and the "random fields" text point at it, the lineage
 * methods and the convolutional classics half-way, every other text away. */
const EMBEDDER: TopicEmbedder = {
  model: "fake/r277",
  revision: "rev0000000000277",
  queryPrefix: "Q: ",
  embed: async (texts) =>
    texts.map((t) => {
      const v = t.startsWith("Q: ")
        ? [1, 0]
        : /random fields|Context Aggregation/i.test(t)
          ? [1, 0.1]
          : /Lineage Method|Convolution/.test(t)
            ? [0.8, 1]
            : [0, 1];
      const n = Math.hypot(v[0] as number, v[1] as number);
      return v.map((x) => x / n);
    }),
};

function deps(
  classicCiters: number,
  influentialClassics: boolean,
  logs: { warn: string[]; info: string[]; urls: string[] },
  topicEmbedder: TopicEmbedder | null = null,
): BuildThemeLineageDeps {
  const docsRoot = tmp("classics-docs-");
  const cacheDir = tmp("classics-cache-");
  const lists = referenceLists(classicCiters);
  return {
    fetchImpl: async (url: string) => {
      logs.urls.push(url);
      return answer(url, lists);
    },
    cacheDir,
    sleep: async () => {},
    docsRoot,
    identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
    githubCachePath: join(cacheDir, "github_stars.json"),
    logger: { info: (m) => logs.info.push(m), warn: (m) => logs.warn.push(m) },
    buildProvider: () => {
      throw new Error("no LLM in this test");
    },
    wallClockNow: () => new Date("2026-12-06T00:00:00Z"),
    influentialClassics,
    ...(topicEmbedder === null ? {} : { topicEmbedder }),
  };
}

const OPTS = {
  theme: "Semantic Segmentation",
  depth: 1,
  seedsCount: 1,
  width: 12,
  sinceYear: null,
  primarySource: "openalex" as const,
  lineageLlm: "off" as const,
};

interface Artifact {
  nodes: { id: string }[];
  edges: { src: string; dst: string; relation: string }[];
}

async function build(classicCiters: number, on: boolean, embedder: TopicEmbedder | null = null) {
  const logs = { warn: [] as string[], info: [] as string[], urls: [] as string[] };
  const out = await buildThemeLineage(OPTS, deps(classicCiters, on, logs, embedder));
  const raw = readFileSync(out, "utf-8").replaceAll(/classics-docs-\w+/g, "<docs>");
  return { raw, artifact: JSON.parse(raw) as Artifact, logs };
}

const id = (w: W) => `openalex:W${w.id}`;

describe("influential classics in buildThemeLineage (R2-77)", () => {
  it("admits FCN and DeepLab, keeps them through the later checks, and links them to each other", async () => {
    const { artifact, logs } = await build(5, true);
    expect(
      logs.info.filter((m) => m.startsWith("phase: ")).map((m) => m.replace(/ done.*/, "")),
    ).toEqual([
      "phase: ancestors",
      "phase: descendants",
      "phase: cross-node",
      "phase: influential-classics",
    ]);
    const ids = artifact.nodes.map((n) => n.id).sort();
    // Both classics survive the weak-entry, pre-seed and low-impact checks
    // and the publication gates; the dataset paper with the same support
    // (cited by every lineage node) is not admitted.
    expect(ids).toEqual([SEED, ...PARENTS, FCN, DEEPLAB].map(id).sort());
    const has = (src: W, dst: W) =>
      artifact.edges.some((e) => e.src === id(src) && e.dst === id(dst));
    // From the citing lineage nodes.
    for (const citer of [SEED, ...PARENTS.slice(0, 5)]) {
      expect(has(FCN, citer), `fcn -> ${citer.id}`).toBe(true);
      expect(has(DEEPLAB, citer), `deeplab -> ${citer.id}`).toBe(true);
    }
    // From the classics' own reference lists: classic -> classic, and an
    // older graph node -> classic.
    expect(has(FCN, DEEPLAB)).toBe(true);
    expect(has(PARENTS[5] as W, DEEPLAB)).toBe(true);
    expect(logs.warn).toContain(
      "influential classics: admitted 2 paper(s) the citation ceiling kept out, 12 edge(s) from citing nodes + 2 from the classics' own references (extra requests: ~2 reference list(s) of 2 not cached, 0 failed, 2 pair(s) classified, 0 arXiv HTML page(s) fetched; none for pairs a classic cites)",
    );
  });

  it("holds an admitted classic to the later checks: the embedding-only pre-seed classic goes", async () => {
    // With the embedding gate on, FCN and DeepLab enter on their theme term
    // with z < zHi (weak entries, R2-30) and stay because their links
    // corroborate them; the 2009 CRF paper enters on the embedding alone and
    // the R2-35 pre-seed check drops it (no quoted lineage cue), exactly as
    // it would any other node.
    const { artifact, logs } = await build(5, true, EMBEDDER);
    const ids = artifact.nodes.map((n) => n.id).sort();
    expect(ids).toEqual([SEED, ...PARENTS, FCN, DEEPLAB].map(id).sort());
    expect(logs.warn).toContain(
      'topic gate: admitted influential classic openalex:W103 (refs from lineage=6, z=1.46, embedding) "Conditional Random Fields for Pixel Labelling"',
    );
    expect(logs.warn.filter((m) => m.startsWith("topic gate: dropped"))).toEqual([
      "topic gate: dropped pre-seed embedding-only node openalex:W103 (2009, z=1.46; no quoted lineage cue)",
    ]);
    const entered = (w: W) =>
      logs.info.find((l) => l.startsWith(`topic gate: node ${id(w)} entered=`)) ?? "";
    for (const w of [FCN, DEEPLAB]) {
      const z = Number(/ z=(-?[\d.]+) /.exec(entered(w))?.[1]);
      expect(entered(w)).toContain("entered=classic/topic");
      expect(z).toBeLessThan(1); // a weak entry that the weak-entry check kept
    }
  });

  it("does not admit with the pass off, and logs a near-threshold candidate", async () => {
    const off = await build(5, false);
    expect(off.artifact.nodes.map((n) => n.id)).not.toContain(id(FCN));
    // 7 nodes need max(5, ceil(0.25 x 7)) = 5 citing nodes; 4 parents +
    // the seed = 5 -> admitted, 3 + the seed = 4 -> near threshold.
    const near = await build(3, true);
    expect(near.artifact.nodes.map((n) => n.id)).not.toContain(id(FCN));
    expect(near.logs.info).toContain(
      'influential classics: near-threshold candidate openalex:W100 (refs from lineage=4, need 5 of 7) "Fully Convolutional Networks for Semantic Segmentation"',
    );
  });

  it("writes a byte-identical artifact with the pass on when no classic qualifies", async () => {
    const on = await build(2, true);
    const off = await build(2, false);
    expect(on.artifact.nodes.map((n) => n.id)).not.toContain(id(FCN));
    expect(on.artifact.nodes.length).toBeGreaterThan(1);
    expect(on.raw).toBe(off.raw);
    // ...and makes no extra request.
    expect(on.logs.urls).toEqual(off.logs.urls);
    // ...and logs no extra time mark (#668).
    expect(on.logs.info.filter((m) => m.startsWith("phase: "))).toEqual(
      off.logs.info.filter((m) => m.startsWith("phase: ")),
    );
  });
});
