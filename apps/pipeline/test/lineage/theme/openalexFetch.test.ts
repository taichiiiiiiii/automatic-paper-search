/**
 * Vitest port of the OpenAlex-fetch tests in
 * `paperpilot/tests/test_build_theme_lineage.py` (`discover_seeds_via_openalex`,
 * `fetch_related_via_openalex`, `_fetch_openalex_works_by_ids`) — safety
 * contract LIN-20 (a transient OpenAlex failure must never collapse into
 * a cacheable empty answer).
 */

import { pyJsonDumps } from "@paperpilot/core";
import { describe, expect, it, vi } from "vitest";
import { OpenAlexGate } from "../../../src/collect/http/openalexGate.js";
import type { FetchInit, HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import type { OpenAlexDeps } from "../../../src/lineage/theme/openalexFetch.js";
import {
  attachEmptyIntentFields,
  discoverSeedsViaOpenalex,
  fetchOpenAlexWorksByIds,
  fetchRelatedViaOpenalex,
  OPENALEX_IDS_PER_BATCH,
  OPENALEX_WORK_SELECT,
  OpenAlexTransientError,
} from "../../../src/lineage/theme/openalexFetch.js";
import type { ThemePaper } from "../../../src/lineage/theme/openalexWork.js";

function jsonResp(status: number, body: unknown): HttpResponseLike {
  return { status, json: async () => body };
}

function depsFor(
  fetchImpl: (url: string, init: FetchInit) => Promise<HttpResponseLike>,
): OpenAlexDeps {
  return { fetchImpl, sleep: async () => {}, logger: { warn: () => {} } };
}

function mkOaWork(
  shortId: string,
  opts: { title?: string; year?: number; citedByCount?: number } = {},
) {
  return {
    id: `https://openalex.org/${shortId}`,
    title: opts.title ?? "Sample paper",
    display_name: opts.title ?? "Sample paper",
    publication_year: opts.year ?? 2022,
    cited_by_count: opts.citedByCount ?? 100,
    authorships: [],
  };
}

describe("discoverSeedsViaOpenalex", () => {
  it("does not override sort (default relevance), sends search/filter and no mailto (#558)", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const deps = {
      ...depsFor(async (url) => {
        captured.push(Object.fromEntries(new URL(url).searchParams.entries()));
        return jsonResp(200, { results: [] });
      }),
      email: "contact@example.org",
    };
    await discoverSeedsViaOpenalex({ query: "Chain of Thought", topN: 5, sinceYear: 2018 }, deps);
    expect(captured).toHaveLength(1);
    const params = captured[0] as Record<string, string>;
    expect(params.sort).toBeUndefined();
    expect(params.search).toBe("Chain of Thought");
    expect(params.filter).toContain("primary_topic.field.id:fields/17");
    expect(params.mailto).toBeUndefined();
  });

  it("rejects a result with no usable OpenAlex id", async () => {
    const deps = depsFor(async () => jsonResp(200, { results: [{ title: "No id" }] }));
    expect(await discoverSeedsViaOpenalex({ query: "x", topN: 5, sinceYear: null }, deps)).toEqual(
      [],
    );
  });

  it("accepts works that carry a usable id even without other fields", async () => {
    const deps = depsFor(async () => jsonResp(200, { results: [mkOaWork("W1")] }));
    const results = await discoverSeedsViaOpenalex({ query: "x", topN: 5, sinceYear: null }, deps);
    expect(results).toHaveLength(1);
  });

  it("records a subject failure on a non-200 response", async () => {
    const deps = depsFor(async () => jsonResp(500, {}));
    const failures: string[] = [];
    const completeness = { subjectFailed: (r: string) => failures.push(r) };
    await discoverSeedsViaOpenalex({ query: "x", topN: 5, sinceYear: null, completeness }, deps);
    expect(failures).toHaveLength(1);
  });
});

describe("fetchRelatedViaOpenalex", () => {
  it("references: GET /works/{id} -> referenced_works -> batch fetch", async () => {
    const parentShort = "W999";
    const deps = depsFor(async (url) => {
      if (url.includes("/works/W123")) {
        return jsonResp(200, {
          id: "https://openalex.org/W123",
          referenced_works: [`https://openalex.org/${parentShort}`],
        });
      }
      if (url.includes("filter=openalex")) {
        return jsonResp(200, {
          results: [
            mkOaWork(parentShort, {
              title: "Earlier foundational work",
              year: 2015,
              citedByCount: 20000,
            }),
          ],
        });
      }
      throw new Error(`unexpected url ${url}`);
    });
    const parents = await fetchRelatedViaOpenalex("W123", "references", 10, deps);
    expect(parents).toHaveLength(1);
    expect(parents[0]?.paperId).toBe(`openalex:${parentShort}`);
    expect(parents[0]?._intents).toBeNull();
    expect(parents[0]?._contexts).toEqual([]);
  });

  it("citations: GET /works?filter=cites:W{id}&sort=cited_by_count:desc", async () => {
    const childShort = "W777";
    const deps = depsFor(async (url) => {
      const params = new URL(url).searchParams;
      if (params.get("filter") === "cites:W123") {
        return jsonResp(200, {
          results: [mkOaWork(childShort, { title: "Later citing paper", year: 2024 })],
        });
      }
      throw new Error("unexpected call");
    });
    const children = await fetchRelatedViaOpenalex("W123", "citations", 10, deps);
    expect(children).toHaveLength(1);
    expect(children[0]?.paperId).toBe(`openalex:${childShort}`);
    expect(children[0]?._intents).toBeNull();
  });

  it("returns [] for a non-W-prefixed id without calling the network", async () => {
    const fetchImpl = vi.fn();
    const result = await fetchRelatedViaOpenalex(
      "not-an-openalex-id",
      "references",
      10,
      depsFor(fetchImpl),
    );
    expect(result).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns [] for an unknown kind", async () => {
    const result = await fetchRelatedViaOpenalex("W123", "bogus-kind", 10, depsFor(vi.fn()));
    expect(result).toEqual([]);
  });

  it("raises on a work-fetch network failure (never collapses to empty)", async () => {
    const deps = depsFor(async () => {
      throw new Error("network down");
    });
    await expect(fetchRelatedViaOpenalex("W123", "references", 10, deps)).rejects.toBeInstanceOf(
      OpenAlexTransientError,
    );
  });

  it("raises on a malformed (unparseable) work body", async () => {
    const deps = depsFor(async () => ({
      status: 200,
      json: async () => {
        throw new Error("not json");
      },
    }));
    await expect(fetchRelatedViaOpenalex("W123", "references", 10, deps)).rejects.toBeInstanceOf(
      OpenAlexTransientError,
    );
  });

  it("raises on a cites-query failure (503 exhausted)", async () => {
    const deps = depsFor(async () => jsonResp(503, {}));
    await expect(fetchRelatedViaOpenalex("W123", "citations", 10, deps)).rejects.toBeInstanceOf(
      OpenAlexTransientError,
    );
  });

  it("treats 410 as a real, cacheable empty for both directions", async () => {
    const deps = depsFor(async () => jsonResp(410, {}));
    expect(await fetchRelatedViaOpenalex("W410", "references", 5, deps)).toEqual([]);
    expect(await fetchRelatedViaOpenalex("W410", "citations", 5, deps)).toEqual([]);
  });

  it("does not freeze a 404 as empty (raises instead)", async () => {
    const deps = depsFor(async () => jsonResp(404, {}));
    await expect(fetchRelatedViaOpenalex("W404", "references", 5, deps)).rejects.toBeInstanceOf(
      OpenAlexTransientError,
    );
  });

  it("raises on an exhausted 429", async () => {
    const deps = depsFor(async () => jsonResp(429, {}));
    await expect(fetchRelatedViaOpenalex("W123", "references", 5, deps)).rejects.toBeInstanceOf(
      OpenAlexTransientError,
    );
  });

  it("raises on a non-object body (bare list)", async () => {
    const deps = depsFor(async () => jsonResp(200, ["not", "an", "object"]));
    await expect(fetchRelatedViaOpenalex("W123", "references", 5, deps)).rejects.toBeInstanceOf(
      OpenAlexTransientError,
    );
  });

  it("raises on a malformed referenced_works (wrong type)", async () => {
    const deps = depsFor(async () => jsonResp(200, { referenced_works: "W1,W2" }));
    await expect(fetchRelatedViaOpenalex("W123", "references", 5, deps)).rejects.toBeInstanceOf(
      OpenAlexTransientError,
    );
  });

  it("allows a genuinely empty reference list", async () => {
    const deps = depsFor(async () => jsonResp(200, { referenced_works: [] }));
    expect(await fetchRelatedViaOpenalex("W123", "references", 5, deps)).toEqual([]);
  });

  it("treats a null referenced_works as empty (not malformed)", async () => {
    const deps = depsFor(async () => jsonResp(200, { referenced_works: null }));
    expect(await fetchRelatedViaOpenalex("W123", "references", 5, deps)).toEqual([]);
  });
});

describe("discoverSeedsViaOpenalex — R2-19 budget breaker", () => {
  it("records a subject failure (so the S2 search fallback runs) when searches are blocked", async () => {
    let sent = 0;
    const gate = new OpenAlexGate({});
    gate.observe({ get: (n: string) => (n === "x-ratelimit-remaining" ? "3" : null) });
    const failures: string[] = [];
    const deps = depsFor(
      gate.wrap(async () => {
        sent += 1;
        return jsonResp(200, { results: [] });
      }),
    );
    const out = await discoverSeedsViaOpenalex(
      {
        query: "diffusion",
        topN: 5,
        sinceYear: null,
        completeness: { subjectFailed: (r) => failures.push(r) },
      },
      deps,
    );
    expect(out).toEqual([]);
    expect(sent).toBe(0);
    expect(failures).toHaveLength(1);
    expect(gate.breaker).toBe("searches-blocked");
  });
});

describe("fetchOpenAlexWorksByIds", () => {
  it("raises when every chunk fails (never returns [] silently)", async () => {
    const deps = depsFor(async () => {
      throw new Error("down");
    });
    await expect(fetchOpenAlexWorksByIds(["W1", "W2"], deps)).rejects.toBeInstanceOf(
      OpenAlexTransientError,
    );
  });

  it("reports a partial chunk failure via .partial, not as a complete answer", async () => {
    const ids = Array.from({ length: 179 }, (_, i) => `W${i + 1}`); // 2 chunks at chunkSize=100
    let calls = 0;
    const deps = depsFor(async () => {
      calls += 1;
      if (calls === 1) throw new Error("first chunk down");
      return jsonResp(200, {
        results: [mkOaWork("W9", { title: "Survivor", year: 2020, citedByCount: 1 })],
      });
    });
    try {
      await fetchOpenAlexWorksByIds(ids, deps);
      expect.fail("expected OpenAlexTransientError");
    } catch (exc) {
      expect(exc).toBeInstanceOf(OpenAlexTransientError);
      expect((exc as OpenAlexTransientError).partial).toHaveLength(1);
    }
  });

  it("does not raise when every chunk is a real absence (410)", async () => {
    const deps = depsFor(async () => jsonResp(410, {}));
    expect(await fetchOpenAlexWorksByIds(["W1", "W2"], deps)).toEqual([]);
  });

  it("counts a malformed work in the page as a lost chunk", async () => {
    const deps = depsFor(async () => jsonResp(200, { results: [{ bogus: true }] }));
    await expect(fetchOpenAlexWorksByIds(["W1"], deps)).rejects.toBeInstanceOf(
      OpenAlexTransientError,
    );
  });

  it("accepts a genuinely empty page", async () => {
    const deps = depsFor(async () => jsonResp(200, { results: [] }));
    expect(await fetchOpenAlexWorksByIds(["W1"], deps)).toEqual([]);
  });

  it("R2-19: batches up to 100 ids per OR filter and trims fields with select=", async () => {
    const seen: URLSearchParams[] = [];
    const deps = depsFor(async (url) => {
      seen.push(new URL(url).searchParams);
      return jsonResp(200, { results: [] });
    });
    const ids = Array.from({ length: 200 }, (_, i) => `W${i + 1}`);
    await fetchOpenAlexWorksByIds(ids, deps);
    expect(seen).toHaveLength(2);
    for (const params of seen) {
      const filter = params.get("filter") ?? "";
      expect(filter.startsWith("openalex:")).toBe(true);
      expect(filter.slice("openalex:".length).split("|")).toHaveLength(OPENALEX_IDS_PER_BATCH);
      expect(params.get("per-page")).toBe("100");
      expect(params.get("select")).toBe(OPENALEX_WORK_SELECT);
    }
    expect(OPENALEX_IDS_PER_BATCH).toBe(100);
  });

  it("R2-19: with an exhausted OpenAlex budget the batch is refused and reported as lost (fallback path)", async () => {
    let sent = 0;
    const gate = new OpenAlexGate({ apiKey: "k" });
    gate.observe({ get: (n: string) => (n === "x-ratelimit-remaining" ? "0" : null) });
    const deps = depsFor(
      gate.wrap(async () => {
        sent += 1;
        return jsonResp(200, { results: [] });
      }),
    );
    await expect(fetchOpenAlexWorksByIds(["W1", "W2"], deps)).rejects.toBeInstanceOf(
      OpenAlexTransientError,
    );
    expect(sent).toBe(0);
    expect(gate.stats.blocked).toBe(1);
  });

  it("normalizes the ids it sends (strips a URL form down to the short id)", async () => {
    const captured: string[] = [];
    const deps = depsFor(async (url) => {
      captured.push(new URL(url).searchParams.get("filter") ?? "");
      return jsonResp(200, { results: [] });
    });
    await fetchOpenAlexWorksByIds(["https://openalex.org/W5", " W6 "], deps);
    expect(captured[0]).toBe("openalex:W5|W6");
  });
});

describe("fetchOpenAlexWorksByIds — #618 missing / unrequested id log (logging only)", () => {
  function capture(fetchImpl: (url: string, init: FetchInit) => Promise<HttpResponseLike>) {
    const warns: string[] = [];
    const deps: OpenAlexDeps = {
      fetchImpl,
      sleep: async () => {},
      logger: { warn: (m) => warns.push(m) },
    };
    const missingLines = () => warns.filter((w) => w.startsWith("openalex by-ids missing:"));
    return { deps, warns, missingLines };
  }

  it("logs one line with counts and ids when a 200 page omits a requested id; result unchanged", async () => {
    const { deps, missingLines } = capture(async () =>
      jsonResp(200, { results: [mkOaWork("W1"), mkOaWork("W2")] }),
    );
    const out = await fetchOpenAlexWorksByIds(["W1", "W2", "W3"], deps);
    expect(out.map((p) => p.paperId)).toEqual(["openalex:W1", "openalex:W2"]);
    expect(missingLines()).toEqual([
      "openalex by-ids missing: requested=3 returned=2 missing=1 unrequested=0 ids=W3 unrequested_ids=-",
    ]);
  });

  it("logs nothing when every requested id comes back", async () => {
    const { deps, warns } = capture(async () =>
      jsonResp(200, { results: [mkOaWork("W1"), mkOaWork("W2")] }),
    );
    expect(await fetchOpenAlexWorksByIds(["W1", "W2"], deps)).toHaveLength(2);
    expect(warns).toEqual([]);
  });

  it("reports a merged work (asked W1, got W2) as missing AND unrequested", async () => {
    const { deps, missingLines } = capture(async () =>
      jsonResp(200, { results: [mkOaWork("W2")] }),
    );
    const out = await fetchOpenAlexWorksByIds(["W1"], deps);
    expect(out.map((p) => p.paperId)).toEqual(["openalex:W2"]);
    expect(missingLines()).toEqual([
      "openalex by-ids missing: requested=1 returned=1 missing=1 unrequested=1 ids=W1 unrequested_ids=W2",
    ]);
  });

  it("logs the total before throwing when another chunk failed; failed chunk ids are not counted", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `W${i + 1}`); // chunks: W1..W100, W101..W150
    const { deps, missingLines } = capture(async (url) => {
      // first chunk (W1..W100) is down on every retry
      if ((new URL(url).searchParams.get("filter") ?? "").startsWith("openalex:W1|")) {
        return jsonResp(503, {});
      }
      // second chunk: everything except W150
      return jsonResp(200, {
        results: Array.from({ length: 49 }, (_, i) => mkOaWork(`W${i + 101}`)),
      });
    });
    let caught: unknown;
    try {
      await fetchOpenAlexWorksByIds(ids, deps);
    } catch (exc) {
      caught = exc;
    }
    expect(caught).toBeInstanceOf(OpenAlexTransientError);
    expect((caught as OpenAlexTransientError).partial).toHaveLength(49);
    expect((caught as OpenAlexTransientError).message).toBe(
      "openalex batch fetch lost 1/2 chunk(s) (150 id(s) requested, 49 resolved)",
    );
    expect(missingLines()).toEqual([
      "openalex by-ids missing: requested=50 returned=49 missing=1 unrequested=0 ids=W150 unrequested_ids=-",
    ]);
  });

  it("does not count a malformed 200 chunk (it is a lost chunk, logged elsewhere)", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `W${i + 1}`); // chunks: W1..W100, W101
    const { deps, missingLines } = capture(async (url) => {
      if ((new URL(url).searchParams.get("filter") ?? "").startsWith("openalex:W1|")) {
        return jsonResp(200, { results: [{ bogus: true }] });
      }
      return jsonResp(200, { results: [mkOaWork("W101")] });
    });
    await expect(fetchOpenAlexWorksByIds(ids, deps)).rejects.toBeInstanceOf(OpenAlexTransientError);
    expect(missingLines()).toEqual([]);
  });

  it("caps each id list at 20 and says how many were left out", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `W${i + 1}`);
    const { deps, missingLines } = capture(async () => jsonResp(200, { results: [] }));
    expect(await fetchOpenAlexWorksByIds(ids, deps)).toEqual([]);
    const lines = missingLines();
    expect(lines).toHaveLength(1);
    const first20 = ids.slice(0, 20).join(",");
    expect(lines[0]).toBe(
      `openalex by-ids missing: requested=30 returned=0 missing=30 unrequested=0 ids=${first20},(+10 more) unrequested_ids=-`,
    );
  });
});

describe("attachEmptyIntentFields — defaults must be JSON-serializable `null`, not bare `undefined`", () => {
  it("sets an unset _is_influential to null (mirrors Python's None), not undefined", () => {
    const paper = { paperId: "openalex:W1" } as unknown as ThemePaper;
    attachEmptyIntentFields(paper);
    expect(paper._is_influential).toBeNull();
    expect("_is_influential" in paper).toBe(true);
    // `pyJsonDumps` throws on a bare `undefined` (Python has no such
    // value) — a cached/serialized paper dict carrying this field as
    // `undefined` instead of `null` would break the very next write that
    // includes it (versionedCache.ts's `writeVersionedCache`, or any
    // provenance hash downstream). This is the regression check.
    expect(() => pyJsonDumps(paper)).not.toThrow();
    expect(JSON.parse(pyJsonDumps(paper))._is_influential).toBeNull();
  });

  it("leaves an already-set _is_influential (true/false) untouched", () => {
    const truthy = { paperId: "p1", _is_influential: true } as unknown as ThemePaper;
    attachEmptyIntentFields(truthy);
    expect(truthy._is_influential).toBe(true);

    const falsy = { paperId: "p2", _is_influential: false } as unknown as ThemePaper;
    attachEmptyIntentFields(falsy);
    expect(falsy._is_influential).toBe(false);
  });
});
