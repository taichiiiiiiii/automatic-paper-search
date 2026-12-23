/**
 * #618: an id a readable 200 `filter=openalex:W1|W2…` page leaves out
 * (OpenAlex's list view omits merged ids, expansion works and — since
 * 2026-11-19 — pulled works) is not a failed request, so it used to vanish
 * with no record: the relation cache was written as complete and the
 * expansion gate (exit 4) never compared the build with the published
 * lineage, so a published node could disappear on a "complete" build.
 *
 * Now the left-out ids are reported (`deps.onLeftOut`), kept with the
 * relation in the cache (`left_out`, only when non-empty — every other
 * entry keeps its exact bytes), handed to the completeness ledger on a
 * fresh fetch AND on a cache hit, and `leftOutGateBlocks` refuses a build
 * that loses a published `openalex:<left-out id>` node or an edge touching
 * one. What the fetch returns, the artifact's `meta.completeness` and every
 * build with nothing left out stay byte-identical.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import {
  BuildCompleteness,
  expansionGateBlocks,
  leftOutGateBlocks,
} from "../../../src/lineage/fetch-state/completeness.js";
import {
  fetchRelated,
  RELATION_CACHE_LEFT_OUT_KEY,
  RELATION_CACHE_VERSION,
  relationCachePath,
} from "../../../src/lineage/shared/fetchRelated.js";
import type { OpenAlexDeps } from "../../../src/lineage/theme/openalexFetch.js";
import { fetchOpenAlexWorksByIds } from "../../../src/lineage/theme/openalexFetch.js";

function jsonResp(status: number, body: unknown): HttpResponseLike {
  return { status, json: async () => body };
}

function mkOaWork(shortId: string) {
  return {
    id: `https://openalex.org/${shortId}`,
    title: `Paper ${shortId}`,
    display_name: `Paper ${shortId}`,
    publication_year: 2021,
    cited_by_count: 10,
    authorships: [],
  };
}

/** A fake OpenAlex: `/works/W0` lists `refs`; a batch page answers every
 * requested id except `omit`. */
function fakeOpenAlex(refs: readonly string[], omit: readonly string[]) {
  const urls: string[] = [];
  const fetchImpl = async (url: string): Promise<HttpResponseLike> => {
    urls.push(url);
    const u = new URL(url);
    if (u.pathname === "/works/W0") {
      return jsonResp(200, {
        id: "https://openalex.org/W0",
        referenced_works: refs.map((r) => `https://openalex.org/${r}`),
      });
    }
    const ids = (u.searchParams.get("filter") ?? "").replace(/^openalex:/, "").split("|");
    return jsonResp(200, {
      results: ids.filter((id) => !omit.includes(id)).map((id) => mkOaWork(id)),
    });
  };
  return { fetchImpl, urls };
}

function publishedLineage(nodes: string[], edges: [string, string][]): string {
  const p = join(mkdtempSync(join(tmpdir(), "oa618-pub-")), "lineage.json");
  writeFileSync(
    p,
    JSON.stringify({
      schema_version: "lineage-artifact-v1",
      root: "openalex:W0",
      nodes: nodes.map((id) => ({
        id,
        title: `Paper ${id}`,
        ...(id === "openalex:W0" ? { is_focus: true } : {}),
      })),
      edges: edges.map(([src, dst]) => ({ src, dst })),
      clusters: [],
      meta: {},
    }),
  );
  return p;
}

describe("fetchOpenAlexWorksByIds — #618 reports the ids a 200 page left out", () => {
  it("calls onLeftOut with the left-out ids; the returned works are unchanged", async () => {
    const { fetchImpl } = fakeOpenAlex([], ["W3"]);
    const seen: string[][] = [];
    const deps: OpenAlexDeps = {
      fetchImpl,
      sleep: async () => {},
      logger: { warn: () => {} },
      onLeftOut: (ids) => seen.push([...ids]),
    };
    const out = await fetchOpenAlexWorksByIds(["W1", "W2", "W3"], deps);
    expect(out.map((p) => p.paperId)).toEqual(["openalex:W1", "openalex:W2"]);
    expect(seen).toEqual([["W3"]]);
  });

  it("does not call onLeftOut when every id comes back", async () => {
    const { fetchImpl } = fakeOpenAlex([], []);
    let calls = 0;
    await fetchOpenAlexWorksByIds(["W1", "W2"], {
      fetchImpl,
      sleep: async () => {},
      onLeftOut: () => (calls += 1),
    });
    expect(calls).toBe(0);
  });
});

describe("fetchRelated — #618 left-out ids reach the ledger, fresh or cached", () => {
  function run(cacheDir: string, omit: string[]) {
    const f = fakeOpenAlex(["W1", "W2"], omit);
    const completeness = new BuildCompleteness();
    const items = fetchRelated(
      "openalex:W0",
      "references",
      10,
      { fetchImpl: f.fetchImpl, cacheDir, sleep: async () => {}, logger: { warn: () => {} } },
      completeness,
    );
    return { items, completeness, f };
  }

  it("records the left-out id, keeps it in the cache entry, and replays it on a cache hit", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "oa618-cache-"));
    const first = run(cacheDir, ["W2"]);
    expect((await first.items).map((p) => p.paperId)).toEqual(["openalex:W1"]);
    expect([...first.completeness.leftOutIds]).toEqual(["W2"]);
    // Not a failed expansion: the artifact's meta.completeness is unchanged.
    expect(first.completeness.asMeta()).toEqual({
      complete: true,
      expansions_attempted: 1,
      expansions_failed: 0,
      supplement_failures: [],
    });
    const path = relationCachePath(cacheDir, "openalex:W0", "references");
    const entry = JSON.parse(readFileSync(path, "utf-8"));
    expect(entry.schema_version).toBe(RELATION_CACHE_VERSION);
    expect(entry[RELATION_CACHE_LEFT_OUT_KEY]).toEqual(["W2"]);

    const second = run(cacheDir, []);
    expect((await second.items).map((p) => p.paperId)).toEqual(["openalex:W1"]);
    expect(second.f.urls).toEqual([]); // answered from the cache
    expect([...second.completeness.leftOutIds]).toEqual(["W2"]);
  });

  it("an entry with nothing left out has exactly the old bytes (no left_out key)", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "oa618-cache-"));
    const r = run(cacheDir, []);
    await r.items;
    const raw = readFileSync(relationCachePath(cacheDir, "openalex:W0", "references"), "utf-8");
    expect(Object.keys(JSON.parse(raw))).toEqual(["schema_version", "data"]);
    expect(r.completeness.leftOutIds.size).toBe(0);
  });
});

describe("leftOutGateBlocks — #618 a published node must not vanish silently", () => {
  const nodesAfter = (ids: string[]) => ids.map((id) => ({ id, title: `Paper ${id}` }));

  it("fail-before: a complete build that lost the left-out published node passes expansionGateBlocks", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "oa618-cache-"));
    const f = fakeOpenAlex(["W1", "W2"], ["W2"]);
    const completeness = new BuildCompleteness();
    await fetchRelated(
      "openalex:W0",
      "references",
      10,
      { fetchImpl: f.fetchImpl, cacheDir, sleep: async () => {}, logger: { warn: () => {} } },
      completeness,
    );
    const publishedPath = publishedLineage(
      ["openalex:W0", "openalex:W1", "openalex:W2"],
      [
        ["openalex:W1", "openalex:W0"],
        ["openalex:W2", "openalex:W0"],
      ],
    );
    const newNodes = nodesAfter(["openalex:W0", "openalex:W1"]);
    const newEdges = [{ src: "openalex:W1", dst: "openalex:W0" }];
    // The old gate sees a complete build and lets it through …
    expect(
      expansionGateBlocks(completeness, {
        newNodeCount: 2,
        newEdgeCount: 1,
        publishedPath,
        newNodes,
        newEdges,
      }),
    ).toBeNull();
    // … the #618 gate refuses it, naming the node.
    expect(leftOutGateBlocks(completeness, { publishedPath, newNodes, newEdges })).toMatch(
      /left out 1 requested id\(s\).*1 published node\(s\) missing from the result \(openalex:W2\)/,
    );
  });

  it("nothing left out, nothing published, or the node still there -> null", () => {
    const publishedPath = publishedLineage(
      ["openalex:W0", "openalex:W2"],
      [["openalex:W2", "openalex:W0"]],
    );
    const empty = new BuildCompleteness();
    const newNodes = nodesAfter(["openalex:W0"]);
    expect(leftOutGateBlocks(empty, { publishedPath, newNodes, newEdges: [] })).toBeNull();
    const c = new BuildCompleteness();
    c.idsLeftOut(["W2"]);
    const none = join(mkdtempSync(join(tmpdir(), "oa618-none-")), "lineage.json");
    expect(leftOutGateBlocks(c, { publishedPath: none, newNodes, newEdges: [] })).toBeNull();
    expect(
      leftOutGateBlocks(c, {
        publishedPath,
        newNodes: nodesAfter(["openalex:W0", "openalex:W2"]),
        newEdges: [{ src: "openalex:W2", dst: "openalex:W0" }],
      }),
    ).toBeNull();
    // A left-out id that was never published is not a loss.
    const d = new BuildCompleteness();
    d.idsLeftOut(["W9"]);
    expect(leftOutGateBlocks(d, { publishedPath, newNodes, newEdges: [] })).toBeNull();
  });

  it("refuses a lost edge touching a left-out node even when the node survived elsewhere", () => {
    const publishedPath = publishedLineage(
      ["openalex:W0", "openalex:W1", "openalex:W2"],
      [
        ["openalex:W2", "openalex:W0"],
        ["openalex:W2", "openalex:W1"],
      ],
    );
    const c = new BuildCompleteness();
    c.idsLeftOut(["W2"]);
    expect(
      leftOutGateBlocks(c, {
        publishedPath,
        newNodes: nodesAfter(["openalex:W0", "openalex:W1", "openalex:W2"]),
        newEdges: [{ src: "openalex:W2", dst: "openalex:W1" }],
      }),
    ).toMatch(/1 published edge\(s\) missing from the result \(openalex:W2 -> openalex:W0\)/);
  });

  it("a likely merge (same DOI under a new id) is not counted as lost", () => {
    const p = join(mkdtempSync(join(tmpdir(), "oa618-merge-")), "lineage.json");
    writeFileSync(
      p,
      JSON.stringify({
        schema_version: "lineage-artifact-v1",
        root: "openalex:W0",
        nodes: [
          { id: "openalex:W0", title: "Focal", is_focus: true },
          { id: "openalex:W2", title: "Graph Attention Networks", doi: "10.1/gat" },
        ],
        edges: [{ src: "openalex:W2", dst: "openalex:W0" }],
        clusters: [],
        meta: {},
      }),
    );
    const c = new BuildCompleteness();
    c.idsLeftOut(["W2"]);
    expect(
      leftOutGateBlocks(c, {
        publishedPath: p,
        newNodes: [
          { id: "openalex:W0", title: "Focal", is_focus: true },
          { id: "openalex:W7", title: "Graph Attention Networks", doi: "10.1/gat" },
        ],
        newEdges: [{ src: "openalex:W7", dst: "openalex:W0" }],
      }),
    ).toBeNull();
  });
});
