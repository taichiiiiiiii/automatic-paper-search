/**
 * #618 at the level of `buildThemeLineage`: a published node that
 * OpenAlex's batch answer (`filter=openalex:W1|W2…`, 200) leaves out is not
 * a failed expansion, so before the fix a rebuild that lost it was
 * "complete", the expansion gate never looked, and the node vanished from
 * the published lineage without any record. Now the build refuses (exit 4,
 * `IncompleteBuildError`) and leaves the published file byte-unchanged;
 * `allowIncomplete` still overrides. A rebuild whose answers leave nothing
 * out writes exactly the same bytes as before.
 *
 * Fake "Semantic Segmentation" field (shapes from
 * `influentialClassicsBuildR277.test.ts`): one seed citing six lineage
 * parents. No network.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import { IncompleteBuildError } from "../../../src/lineage/fetch-state/completeness.js";
import { type BuildThemeLineageDeps, buildThemeLineage } from "../../../src/lineage/theme/build.js";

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

describe("#618 buildThemeLineage: a published node OpenAlex's batch left out", () => {
  it("is refused (exit 4) instead of vanishing; the published file stays byte-unchanged", async () => {
    const docsRoot = tmp("oa618-build-docs-");
    mkdirSync(join(docsRoot, "themes"), { recursive: true });
    const out = await buildThemeLineage(OPTS, deps(docsRoot, []));
    const published = readFileSync(out, "utf-8");
    const ids = (JSON.parse(published).nodes as { id: string }[]).map((n) => n.id);
    expect(ids).toContain("openalex:W11");

    // Same answers, nothing left out: the same bytes.
    expect(readFileSync(await buildThemeLineage(OPTS, deps(docsRoot, [])), "utf-8")).toBe(
      published,
    );

    // W11 is left out of every batch page (merged / expansion / pulled).
    await expect(buildThemeLineage(OPTS, deps(docsRoot, ["W11"]))).rejects.toThrow(
      IncompleteBuildError,
    );
    await expect(buildThemeLineage(OPTS, deps(docsRoot, ["W11"]))).rejects.toThrow(
      /left out 1 requested id\(s\).*openalex:W11/,
    );
    expect(readFileSync(out, "utf-8")).toBe(published);

    // The operator override still publishes the smaller build.
    await buildThemeLineage({ ...OPTS, allowIncomplete: true }, deps(docsRoot, ["W11"]));
    const after = (JSON.parse(readFileSync(out, "utf-8")).nodes as { id: string }[]).map(
      (n) => n.id,
    );
    expect(after).not.toContain("openalex:W11");
  });

  it("a left-out id that was never published does not stop the build", async () => {
    const docsRoot = tmp("oa618-build-docs-");
    // Nothing published yet: the first build publishes without W11.
    const out = await buildThemeLineage(OPTS, deps(docsRoot, ["W11"]));
    const ids = (JSON.parse(readFileSync(out, "utf-8")).nodes as { id: string }[]).map((n) => n.id);
    expect(ids).not.toContain("openalex:W11");
    // And rebuilding with W11 still left out is not a loss.
    await expect(buildThemeLineage(OPTS, deps(docsRoot, ["W11"]))).resolves.toBe(out);
  });
});
