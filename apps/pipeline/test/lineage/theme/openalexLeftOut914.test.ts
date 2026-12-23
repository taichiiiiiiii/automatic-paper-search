/**
 * #914 (follow-ups of #618 / PR #912): the cases PR #912 left untested,
 * and the two known published false negatives.
 *
 *  - `leftOutGateBlocks`: R2-76's intentional exclusions are exempt, an
 *    arXiv-only merge (any version suffix) is exempt, a shared DOI with a
 *    strongly different title is NOT exempt, and the refusal names the
 *    nodes a human has to review.
 *  - The two published nodes OpenAlex merged away whose new record shares
 *    no DOI/arXiv id with the old node stay refused (exit 4, human review):
 *    W4210257598 (GNN survey; the published node carries neither id) and
 *    W4307934937 (AdaMix; published arXiv 2210.17451, the canonical work
 *    W4281643738 carries 2205.12410 — 2210.17451 is only one of its
 *    locations, which the node never records). Titles are never keys
 *    (absolute rule 17), so equal titles do not justify a match.
 *  - The ledger forwarding paths: `S2Expansion` after an S2 recovery
 *    (recovered = true) and the cross-node walk with `stats`.
 *  - A transient OpenAlex failure still reports `left_out` but caches
 *    nothing; a cache hit reads the file once (`readVersionedCacheWithKeys`).
 *  - The CLI's `--allow-incomplete` bypasses the refusal (exit 0, not 4).
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import {
  BuildCompleteness,
  IncompleteBuildError,
  LEFT_OUT_REFUSAL_PREFIX,
  leftOutGateBlocks,
} from "../../../src/lineage/fetch-state/completeness.js";
import { fetchRelated, relationCachePath } from "../../../src/lineage/shared/fetchRelated.js";
import { addCrossNodeEdges, type CrossNodeStats } from "../../../src/lineage/theme/bfs.js";
import type {
  BuildThemeLineageDeps,
  BuildThemeLineageOptions,
} from "../../../src/lineage/theme/build.js";
import { runThemeCli } from "../../../src/lineage/theme/cli.js";
import { intentionalDatasetExclusion } from "../../../src/lineage/theme/datasetPapers.js";
import { OPENALEX_IDS_PER_BATCH } from "../../../src/lineage/theme/openalexFetch.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";
import { S2CitationSource } from "../../../src/lineage/theme/s2Citations.js";
import { S2Expansion } from "../../../src/lineage/theme/s2Expansion.js";
import {
  readVersionedCacheWithKeys,
  writeVersionedCache,
} from "../../../src/lineage/theme/versionedCache.js";

function jsonResp(status: number, body: unknown): HttpResponseLike {
  return { status, json: async () => structuredClone(body) };
}

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function published(nodes: Record<string, unknown>[], edges: [string, string][]): string {
  const p = join(tmp("oa914-pub-"), "lineage.json");
  writeFileSync(
    p,
    JSON.stringify({
      schema_version: "lineage-artifact-v1",
      root: "openalex:W0",
      nodes,
      edges: edges.map(([src, dst]) => ({ src, dst })),
      clusters: [],
      meta: {},
    }),
  );
  return p;
}

const FOCAL = { id: "openalex:W0", title: "Focal", is_focus: true };
const leftOut = (...ids: string[]) => {
  const c = new BuildCompleteness();
  c.idsLeftOut(ids);
  return c;
};

describe("leftOutGateBlocks — #914 exemptions", () => {
  it("R2-76: an intentionally excluded published node (and its edges) is not a loss", () => {
    const publishedPath = published(
      [FOCAL, { id: "openalex:W2", title: "ImageNet: A Large-Scale Hierarchical Image Database" }],
      [["openalex:W2", "openalex:W0"]],
    );
    const c = leftOut("W2");
    const args = { publishedPath, newNodes: [FOCAL], newEdges: [] };
    // Without the predicate the loss is refused …
    expect(leftOutGateBlocks(c, args)).toMatch(/openalex:W2/);
    // … with the build's dataset-exclusion predicate it is not.
    expect(
      leftOutGateBlocks(c, {
        ...args,
        isIntentionalExclusion: intentionalDatasetExclusion(new Set(["openalex:W2"])),
      }),
    ).toBeNull();
  });

  it("an arXiv-only merge (version suffix, URL form) is not a loss", () => {
    const publishedPath = published(
      [FOCAL, { id: "openalex:W2", title: "Prefix-Tuning", arxiv_id: "2101.00190v1" }],
      [["openalex:W2", "openalex:W0"]],
    );
    expect(
      leftOutGateBlocks(leftOut("W2"), {
        publishedPath,
        newNodes: [
          FOCAL,
          {
            id: "openalex:W7",
            title: "Prefix-Tuning",
            aliases: [["arxiv", "https://arxiv.org/abs/2101.00190v2"]],
          },
        ],
        newEdges: [{ src: "openalex:W7", dst: "openalex:W0" }],
      }),
    ).toBeNull();
  });

  it("a shared DOI with a strongly different title is NOT exempt", () => {
    const publishedPath = published(
      [FOCAL, { id: "openalex:W2", title: "Graph Attention Networks", doi: "10.1/x" }],
      [["openalex:W2", "openalex:W0"]],
    );
    const msg = leftOutGateBlocks(leftOut("W2"), {
      publishedPath,
      newNodes: [
        FOCAL,
        { id: "openalex:W7", title: "Proceedings of the Workshop on Something", doi: "10.1/x" },
      ],
      newEdges: [{ src: "openalex:W7", dst: "openalex:W0" }],
    });
    expect(msg).toMatch(/1 published node\(s\) missing from the result \(openalex:W2\)/);
    expect(msg).toMatch(/1 published edge\(s\) missing/);
  });
});

describe("leftOutGateBlocks — #914 the two known published false negatives stay refused", () => {
  // Published bytes as in data/published (trimmed to the identity fields).
  const GNN = {
    id: "openalex:W4210257598",
    title: "A Comprehensive Survey on Graph Neural Networks",
    year: 2020,
    venue: "UTS ePRESS (University of Technology Sydney)",
  };
  const GNN_CANONICAL = {
    id: "openalex:W2907492528",
    title: "A Comprehensive Survey on Graph Neural Networks",
    year: 2020,
    doi: "10.1109/tnnls.2020.2978386",
    arxiv_id: "1901.00596",
  };
  const ADAMIX = {
    id: "openalex:W4307934937",
    title: "AdaMix: Mixture-of-Adaptations for Parameter-efficient Model Tuning",
    arxiv_id: "2210.17451",
    doi: "10.48550/arxiv.2210.17451",
    aliases: [
      ["arxiv", "2210.17451"],
      ["doi", "10.48550/arxiv.2210.17451"],
    ],
  };
  const ADAMIX_CANONICAL = {
    id: "openalex:W4281643738",
    title: "AdaMix: Mixture-of-Adaptations for Parameter-efficient Model Tuning",
    arxiv_id: "2205.12410",
    doi: "10.48550/arxiv.2205.12410",
  };

  for (const [name, old, canonical] of [
    ["GNN survey (no DOI/arXiv on the published node)", GNN, GNN_CANONICAL],
    ["AdaMix (other arXiv id; same title is not evidence)", ADAMIX, ADAMIX_CANONICAL],
  ] as const) {
    it(`${name}: exit-4 refusal naming the node and its title for review`, () => {
      const short = old.id.slice("openalex:".length);
      const publishedPath = published([FOCAL, old], [[old.id, "openalex:W0"]]);
      const msg = leftOutGateBlocks(leftOut(short), {
        publishedPath,
        newNodes: [FOCAL, canonical],
        newEdges: [{ src: canonical.id, dst: "openalex:W0" }],
      });
      expect(msg?.startsWith(LEFT_OUT_REFUSAL_PREFIX)).toBe(true);
      expect(msg).toContain(`missing from the result (${old.id})`);
      expect(msg).toContain(`to review: ${old.id} "${old.title}"`);
    });
  }
});

/** `/works/W0` lists `refs` (any other single work lists none); batch pages answer the requested ids except
 * `omit`, and a page holding any `broken` id answers a malformed body. */
function fakeOpenAlex(refs: readonly string[], omit: readonly string[], broken: string[] = []) {
  const urls: string[] = [];
  const fetchImpl = async (url: string): Promise<HttpResponseLike> => {
    urls.push(url);
    const u = new URL(url);
    const single = /^\/works\/(W\d+)$/.exec(u.pathname);
    if (single) {
      return jsonResp(200, {
        id: `https://openalex.org/${single[1]}`,
        referenced_works: single[1] === "W0" ? refs.map((r) => `https://openalex.org/${r}`) : [],
      });
    }
    const ids = (u.searchParams.get("filter") ?? "").replace(/^openalex:/, "").split("|");
    if (ids.some((id) => broken.includes(id))) return jsonResp(200, { results: "not-a-list" });
    return jsonResp(200, {
      results: ids
        .filter((id) => !omit.includes(id))
        .map((id) => ({
          id: `https://openalex.org/${id}`,
          title: `Paper ${id}`,
          display_name: `Paper ${id}`,
          publication_year: 2021,
          cited_by_count: 10,
          authorships: [],
        })),
    });
  };
  return { fetchImpl, urls };
}

describe("fetchRelated — #914 transient failure and the single cache read", () => {
  it("a lost chunk: left_out still reaches the ledger, nothing is cached", async () => {
    const refs = Array.from({ length: OPENALEX_IDS_PER_BATCH + 2 }, (_, i) => `W${i + 1}`);
    const last = refs[refs.length - 1] as string;
    const f = fakeOpenAlex(refs, ["W2"], [last]);
    const cacheDir = tmp("oa914-cache-");
    const c = new BuildCompleteness();
    const items = await fetchRelated(
      "openalex:W0",
      "references",
      500,
      { fetchImpl: f.fetchImpl, cacheDir, sleep: async () => {}, logger: { warn: () => {} } },
      c,
    );
    expect(items.length).toBeGreaterThan(0);
    expect(items.map((p) => p.paperId)).not.toContain("openalex:W2");
    expect([...c.leftOutIds]).toEqual(["W2"]);
    expect(c.expansionsFailed).toBe(1);
    expect(existsSync(relationCachePath(cacheDir, "openalex:W0", "references"))).toBe(false);
  });

  it("readVersionedCacheWithKeys: data and extra keys from one read; misses are null", () => {
    const dir = tmp("oa914-vc-");
    const p = join(dir, "x.json");
    writeVersionedCache(p, "v1", [1, 2], undefined, { left_out: ["W9"] });
    expect(readVersionedCacheWithKeys(p, "v1", ["left_out", "nope"])).toEqual({
      data: [1, 2],
      extra: { left_out: ["W9"], nope: undefined },
    });
    expect(readVersionedCacheWithKeys(p, "v2", ["left_out"])).toBeNull();
    expect(readVersionedCacheWithKeys(join(dir, "missing.json"), "v1", [])).toBeNull();
    writeFileSync(p, JSON.stringify({ schema_version: "v1" }));
    expect(readVersionedCacheWithKeys(p, "v1", ["left_out"])).toBeNull();
  });

  it("a cache hit replays left_out without any request", async () => {
    const cacheDir = tmp("oa914-cache-");
    const path = relationCachePath(cacheDir, "openalex:W0", "references");
    const first = fakeOpenAlex(["W1", "W2"], ["W2"]);
    await fetchRelated("openalex:W0", "references", 10, {
      fetchImpl: first.fetchImpl,
      cacheDir,
      sleep: async () => {},
      logger: { warn: () => {} },
    });
    expect(JSON.parse(readFileSync(path, "utf-8")).left_out).toEqual(["W2"]);
    const again = fakeOpenAlex([], []);
    const c = new BuildCompleteness();
    await fetchRelated(
      "openalex:W0",
      "references",
      10,
      { fetchImpl: again.fetchImpl, cacheDir, sleep: async () => {}, logger: { warn: () => {} } },
      c,
    );
    expect(again.urls).toEqual([]);
    expect([...c.leftOutIds]).toEqual(["W2"]);
    expect(c.expansionsAttempted).toBe(0);
  });
});

describe("#914 ledger forwarding", () => {
  it("S2Expansion: left-out ids are forwarded even when S2 recovered the failure", async () => {
    const sha = (ch: string) => ch.repeat(40);
    const fetchImpl = async (url: string): Promise<HttpResponseLike> => {
      if (url.includes("/references?")) {
        return jsonResp(200, {
          data: [
            {
              citedPaper: {
                paperId: sha("b"),
                title: "Some Reference",
                year: 2019,
                citationCount: 5,
                externalIds: {},
              },
            },
          ],
        });
      }
      return jsonResp(200, { results: [] });
    };
    const source = new S2CitationSource(null, {
      fetchImpl,
      sleep: async () => {},
      monotonicNow: () => 0,
      now: () => new Date("2026-10-10T00:00:00Z"),
    });
    const exp = new S2Expansion({
      source,
      openalex: { fetchImpl, sleep: async () => {}, now: () => 0 },
      cacheDir: null,
    });
    const paper: ThemePaper = {
      paperId: "openalex:W0",
      title: "Focal",
      year: 2022,
      venue: "",
      citationCount: 1,
      abstract: "",
      authors: [],
      externalIds: { ArXiv: "2205.14135" },
    };
    const ledger = new BuildCompleteness();
    const got = await exp.expand(
      paper,
      "references",
      32,
      async (l) => {
        l.expansionAttempted();
        l.expansionFailed("lost a chunk");
        l.idsLeftOut?.(["W5"]);
        return [];
      },
      ledger,
    );
    expect(got.map((p) => p.paperId)).toContain(sha("b")); // recovered from S2
    expect(ledger.expansionsFailed).toBe(0); // the recovered failure is dropped …
    expect([...ledger.leftOutIds]).toEqual(["W5"]); // … the left-out ids are not
  });

  it("the cross-node walk with stats forwards left-out ids to the build ledger", async () => {
    const f = fakeOpenAlex(["W1", "W2"], ["W2"]);
    const node = (id: string) => ({
      id,
      title: id,
      year: 2020,
      venue: "arXiv",
      venue_tier: "preprint",
      authors: [],
      kinds: [],
      citation_count: 1,
      github_stars: 0,
      tldr: "",
    });
    const nodes = new Map([
      ["openalex:W0", node("openalex:W0")],
      ["openalex:W1", node("openalex:W1")],
    ]);
    const stats: CrossNodeStats = { lists: 0, uncached: 0, failed: 0, pairs: 0 };
    const completeness = new BuildCompleteness();
    await addCrossNodeEdges(
      nodes,
      [],
      { provider: null, strictMode: "off", stats },
      { fetchImpl: f.fetchImpl, cacheDir: tmp("oa914-bfs-"), sleep: async () => {} },
      completeness,
    );
    expect(stats.lists).toBeGreaterThan(0);
    expect(stats.failed).toBe(0);
    expect(completeness.leftOutIds.has("W2")).toBe(true);
  });
});

describe("theme CLI --allow-incomplete (#914)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("exit 4 with the left-out message without the flag; exit 0 with it", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = tmp("oa914-cli-");
    const out = join(dir, "lineage.json");
    const resultPath = join(dir, "result.json");
    const seen: boolean[] = [];
    const buildFn = async (o: BuildThemeLineageOptions): Promise<string> => {
      seen.push(o.allowIncomplete === true);
      if (!o.allowIncomplete) {
        throw new IncompleteBuildError(
          `${LEFT_OUT_REFUSAL_PREFIX} 1 requested id(s) (…) and 1 published node(s) missing`,
        );
      }
      writeFileSync(out, JSON.stringify({ nodes: [], edges: [{ src: "a", dst: "b" }] }));
      return out;
    };
    const deps: BuildThemeLineageDeps = {
      fetchImpl: async () => ({ status: 500, json: async () => ({}) }),
      cacheDir: dir,
      sleep: async () => {},
      docsRoot: dir,
      identityAliasesPath: join(dir, "identity-aliases-v1.json"),
      githubCachePath: join(dir, "github_stars.json"),
      wallClockNow: () => new Date("2026-12-24T00:00:00Z"),
    };
    const argv = (extra: string[]) => [
      "--theme",
      "Low-Rank Adaptation",
      ...extra,
      "--output",
      out,
      "--result-json",
      resultPath,
    ];
    const opts = { deps, buildFn, policyPath: null, fixturesPath: null };
    expect(await runThemeCli(argv([]), opts)).toBe(4);
    const r = JSON.parse(readFileSync(resultPath, "utf-8"));
    expect(r).toMatchObject({ status: "incomplete", exit_code: 4 });
    expect(r.message.startsWith(LEFT_OUT_REFUSAL_PREFIX)).toBe(true);
    expect(await runThemeCli(argv(["--allow-incomplete"]), opts)).toBe(0);
    expect(JSON.parse(readFileSync(resultPath, "utf-8"))).toMatchObject({ status: "ok" });
    expect(seen).toEqual([false, true]);
  });
});
