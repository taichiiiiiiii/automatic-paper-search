/**
 * #810: near-threshold topic-gate decisions go to stderr only.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import { type BuildThemeLineageDeps, buildThemeLineage } from "../../../src/lineage/theme/build.js";
import { NearThresholdLog } from "../../../src/lineage/theme/nearThreshold.js";
import type { TopicEmbedder } from "../../../src/lineage/theme/topicEmbedding.js";
import { TopicScope } from "../../../src/lineage/theme/topicScope.js";

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function resp(status: number, body: unknown): HttpResponseLike {
  return { status, headers: new Headers(), json: async () => structuredClone(body) };
}

interface W {
  id: number;
  title: string;
  year: number;
  cites: number;
}

const SEED: W = {
  id: 1,
  title: "Context Aggregation Networks for Semantic Segmentation",
  year: 2019,
  cites: 1000,
};
const PARENTS: W[] = [1, 2, 3, 4, 5, 6].map((i) => ({
  id: 10 + i,
  title: `Lineage Method ${i} for Semantic Segmentation`,
  year: 2018,
  cites: 400 + i,
}));
const ALL = [SEED, ...PARENTS];
const REFS = new Map<number, W[]>([[SEED.id, PARENTS]]);

function work(w: W): Record<string, unknown> {
  const text = `${w.title}. We label every pixel of an image with a class for semantic segmentation of scenes.`;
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
    referenced_works: (REFS.get(w.id) ?? []).map((r) => `https://openalex.org/W${r.id}`),
    ids: { arxiv_id: `${w.year - 2000}01.${String(w.id).padStart(5, "0")}` },
  };
}

/** `omit`: short ids every batch page leaves out (a 200 all the same). */
function answer(url: string, omit: ReadonlySet<string>): HttpResponseLike {
  const u = new URL(url);
  if (u.hostname !== "api.openalex.org") return resp(404, {});
  const byId = new Map(ALL.map((w) => [w.id, w]));
  const single = /^\/works\/W(\d+)$/.exec(u.pathname);
  if (single) {
    const w = byId.get(Number(single[1]));
    return w ? resp(200, work(w)) : resp(404, { error: "not found" });
  }
  if (u.pathname !== "/works") return resp(404, {});
  if (u.searchParams.has("search")) {
    return resp(200, { results: [{ ...work(SEED), relevance_score: 100 }] });
  }
  const filter = u.searchParams.get("filter") ?? "";
  if (filter.startsWith("openalex:")) {
    const works = filter
      .slice("openalex:".length)
      .split("|")
      .filter((s) => !omit.has(s))
      .map((s) => byId.get(Number(s.slice(1))))
      .filter((w): w is W => w !== undefined);
    return resp(200, { results: works.map((w) => work(w)) });
  }
  return resp(200, { results: [] });
}

function deps(docsRoot: string, omit: readonly string[]): BuildThemeLineageDeps {
  const cacheDir = tmp("oa618-build-cache-");
  const left = new Set(omit);
  return {
    fetchImpl: async (url: string) => answer(url, left),
    cacheDir,
    sleep: async () => {},
    docsRoot,
    identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
    githubCachePath: join(cacheDir, "github_stars.json"),
    logger: { info: () => {}, warn: () => {} },
    buildProvider: () => {
      throw new Error("no LLM in this test");
    },
    wallClockNow: () => new Date("2026-12-06T00:00:00Z"),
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

/** Distinct vectors per text, so the pool has a spread of z-scores. */
const embedder: TopicEmbedder = {
  model: "fake/bow",
  revision: "rev0000000000001",
  queryPrefix: "Q: ",
  embed: async (texts) =>
    texts.map((t) => {
      const n = Number(/Method (\d)/.exec(t)?.[1] ?? 0);
      return [Math.cos(n / 4), Math.sin(n / 4)];
    }),
};

describe("#810 NearThresholdLog", () => {
  const scope = TopicScope.forTheme("Graph Neural Network");
  // No theme term: admitted on the embedding alone, at z >= 1.0.
  const ancestor = { title: "DeepWalk", abstract: "Latent representations of vertices." };
  // A citing paper with the theme as a tool and an off-topic abstract: 1.25.
  const app = {
    title: "3D Graph Neural Networks for RGBD Semantic Segmentation",
    abstract: "RGBD semantic segmentation needs 3D reasoning. We build a k-NN graph on points.",
  };

  it("takes the thresholds from the gate itself", () => {
    expect(scope.admitThresholds(ancestor, 0)).toEqual([1]);
    expect(scope.admitThresholds(app, 0)).toEqual([1.25]);
    expect(scope.descendantThresholds(app)).toEqual([1.25]);
  });

  it.each([1, 1.25])("logs %s ± 0.03, not ± 0.1", (threshold) => {
    const lines: string[] = [];
    const log = new NearThresholdLog((l) => lines.push(l));
    for (const d of [-0.1, -0.03, 0.03, 0.1])
      log.record("descendant", "W1", threshold + d, threshold, d > 0);
    log.record("descendant", "W1", threshold + 0.03, threshold, true); // asked again
    log.summary();
    expect(lines).toEqual([
      `topic-near-threshold: gate=descendant id=W1 z=${(threshold - 0.03).toFixed(4)} threshold=${threshold.toFixed(2)} verdict=reject`,
      `topic-near-threshold: gate=descendant id=W1 z=${(threshold + 0.03).toFixed(4)} threshold=${threshold.toFixed(2)} verdict=admit`,
      "topic-near-threshold: n=2",
    ]);
  });
});

describe("#810 buildThemeLineage", () => {
  const build = async (band?: number) => {
    const lines: string[] = [];
    const d = deps(tmp("near810-docs-"), []);
    d.topicEmbedder = embedder;
    d.nearThreshold = new NearThresholdLog((l) => lines.push(l), band);
    const out = await buildThemeLineage({ ...OPTS, topicEmbedding: true }, d);
    return { bytes: readFileSync(out, "utf-8"), lines };
  };

  it("lineage bytes are the same whether or not decisions are logged", async () => {
    const off = await build(-1);
    const all = await build(100);
    expect(off.lines).toEqual(["topic-near-threshold: n=0"]);
    expect(all.lines.length).toBeGreaterThan(1);
    expect(all.lines.at(-1)).toBe(`topic-near-threshold: n=${all.lines.length - 1}`);
    for (const l of all.lines.slice(0, -1))
      expect(l).toMatch(
        /^topic-near-threshold: gate=[a-z-]+ id=\S+ z=-?\d+\.\d{4} threshold=\d+\.\d{2} verdict=(admit|reject)( check=(exempt|checked))?$/,
      );
    const weak = all.lines.filter((l) => l.includes("gate=weak-entry "));
    expect(weak.length).toBeGreaterThan(0);
    for (const l of weak) {
      const z = Number(/ z=(\S+)/.exec(l)?.[1]);
      expect(l.endsWith(z >= 1 ? " check=exempt" : " check=checked"), l).toBe(true);
    }
    expect(all.bytes).toBe(off.bytes);
  });

  it("writes to stderr by default", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const d = deps(tmp("near810-docs-"), []);
    await buildThemeLineage(OPTS, d);
    expect(write).toHaveBeenCalledWith("topic-near-threshold: n=0\n");
  });
});
