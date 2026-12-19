/**
 * #742 PR2b: the seed search's S2 requests (`paper/search`, `paper/batch`
 * via requestWithRetry) take a global Pacer slot before every attempt, and
 * with the env unset requestWithRetry gets the caller's deps object itself
 * (not one byte of the request path changes).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  FetchInit,
  HttpResponseLike,
  RequestWithRetryDeps,
} from "../../../src/collect/http/requestWithRetry.js";
import type { PacerGate } from "../../../src/lineage/shared/pacerClient.js";
import {
  type DiscoverSeedsDeps,
  resolveOpenalexToS2,
  searchOneKeywordViaS2,
} from "../../../src/lineage/theme/discoverSeeds.js";

const seen: RequestWithRetryDeps[] = [];

vi.mock("../../../src/collect/http/requestWithRetry.js", async (importOriginal) => {
  const orig =
    await importOriginal<typeof import("../../../src/collect/http/requestWithRetry.js")>();
  return {
    ...orig,
    requestWithRetry: (
      opts: Parameters<typeof orig.requestWithRetry>[0],
      deps: RequestWithRetryDeps,
    ) => {
      seen.push(deps);
      return orig.requestWithRetry(opts, deps);
    },
  };
});

let cacheDir: string;
beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "s2-seed-pacer-"));
  seen.length = 0;
});
afterEach(() => {
  seen.length = 0;
});

const PAPER = {
  paperId: "p1",
  title: "Some paper",
  year: 2020,
  venue: "NeurIPS",
  citationCount: 1,
  abstract: "",
  authors: [],
};

function deps(
  log: string[],
  statuses: number[],
  extra: Partial<DiscoverSeedsDeps> = {},
): DiscoverSeedsDeps {
  const queue = [...statuses];
  return {
    fetchImpl: async (url: string, init: FetchInit): Promise<HttpResponseLike> => {
      log.push(`${init.method} ${url.split("?")[0]}`);
      const status = queue.shift() ?? 200;
      const body = url.includes("/paper/batch") ? [PAPER] : { data: [PAPER] };
      return { status, json: async () => body };
    },
    sleep: async () => {},
    cacheDir,
    logger: { warn: () => {} },
    ...extra,
  };
}

const gateInto = (log: string[]): PacerGate => ({
  acquire: async (resource) => {
    log.push(`gate ${resource}`);
  },
});

describe("#742 PR2b: seed search S2 requests and the global Pacer", () => {
  it("env unset: requestWithRetry gets the caller's deps object itself", async () => {
    expect(process.env.PAPERPILOT_PACER_URL ?? "").toBe("");
    const log: string[] = [];
    const d = deps(log, []);
    await searchOneKeywordViaS2({ keyword: "graph", sinceYear: null }, d);
    await resolveOpenalexToS2([{ doi: "https://doi.org/10.1/x" }], d);
    expect(log).toEqual([
      "GET https://api.semanticscholar.org/graph/v1/paper/search",
      "POST https://api.semanticscholar.org/graph/v1/paper/batch",
    ]);
    expect(seen).toHaveLength(2);
    for (const s of seen) expect(s).toBe(d);
  });

  it("gate: paper/search and paper/batch each take an S2 slot before every attempt", async () => {
    const log: string[] = [];
    // The search is answered 503 once: the retry takes a slot of its own.
    const d = deps(log, [503, 200, 200], { s2Gate: gateInto(log) });
    const found = await searchOneKeywordViaS2({ keyword: "graph", sinceYear: null }, d);
    expect(found.map((p) => p.paperId)).toEqual(["p1"]);
    await resolveOpenalexToS2([{ doi: "https://doi.org/10.1/x" }], d);
    expect(log).toEqual([
      "gate s2",
      "GET https://api.semanticscholar.org/graph/v1/paper/search",
      "gate s2",
      "GET https://api.semanticscholar.org/graph/v1/paper/search",
      "gate s2",
      "POST https://api.semanticscholar.org/graph/v1/paper/batch",
    ]);
  });

  it("s2Gate: null switches it off explicitly", async () => {
    const log: string[] = [];
    const d = deps(log, [], { s2Gate: null });
    await searchOneKeywordViaS2({ keyword: "graph", sinceYear: null }, d);
    expect(seen[0]).toBe(d);
    expect(log.some((l) => l.startsWith("gate"))).toBe(false);
  });

  it("PR2c: logs when the Pacer's waits stretched the retry budget (and only then)", async () => {
    const clock = { t: 0 };
    const warnings: string[] = [];
    const slowGate = (waitMs: number): PacerGate => ({
      acquire: async () => {
        clock.t += waitMs;
      },
    });
    const run = async (waitMs: number) => {
      warnings.length = 0;
      const d = deps([], [], {
        now: () => clock.t,
        logger: { warn: (m: string) => warnings.push(m) },
        s2Gate: slowGate(waitMs),
      });
      // paper/batch: timeoutMs 30 s → the default 90 s overall deadline
      return resolveOpenalexToS2([{ doi: "https://doi.org/10.1/x" }], d);
    };
    expect((await run(100_000)).map((p) => p.paperId)).toEqual(["p1"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(
      /^S2 seed search: global pacer waits \(100\.0 s\) stretched the 90 s retry budget to 100\.0 s \(POST https:\/\/api\.semanticscholar\.org\/graph\/v1\/paper\/batch\)$/,
    );
    await run(5_000);
    expect(warnings).toEqual([]);
  });
});
