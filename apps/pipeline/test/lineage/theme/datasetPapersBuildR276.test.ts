/**
 * R2-76 (design 41): `buildThemeLineage` drops dataset / benchmark papers
 * before publication, logs each one, records them in
 * `meta.excluded_dataset_papers`, and leaves a build without dataset
 * papers byte-identical (exclusion on vs off).
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { FetchInit, HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import type {
  ClassifyPaperLike,
  LLMProvider,
  PaperEvaluation,
  RelationClassification,
} from "../../../src/collect/llm/provider.js";
import { type BuildThemeLineageDeps, buildThemeLineage } from "../../../src/lineage/theme/build.js";

function jsonResp(status: number, body: unknown): HttpResponseLike {
  return { status, json: async () => body };
}

function s2Paper(
  pid: string,
  opts: { title: string; year: number; cites: number; arxivId: string },
) {
  return {
    paperId: pid,
    title: opts.title,
    year: opts.year,
    venue: "NeurIPS",
    citationCount: opts.cites,
    abstract: "a".repeat(80),
    authors: [],
    externalIds: { ArXiv: opts.arxivId },
  };
}

class FixedClassificationProvider implements LLMProvider {
  readonly name = "fixed";
  enabled = true;
  batchSize = 1;
  async evaluateBatch(): Promise<(PaperEvaluation | null)[]> {
    return [];
  }
  async chat(): Promise<string | null> {
    return null;
  }
  async classifyRelation(
    _a: ClassifyPaperLike,
    _b: ClassifyPaperLike,
  ): Promise<RelationClassification | null> {
    return {
      relation: "baseline_only",
      confidence: 0.9,
      rationale: "the citing paper compares against this one as a baseline",
    };
  }
  async completeJson(): Promise<string | null> {
    return null;
  }
}

const THEME = "Foo Parsing Theme";
const seed = s2Paper("seed1", {
  title: "Foo Parsing Theme Seed",
  year: 2020,
  cites: 100,
  arxivId: "2001.00001",
});
const method = s2Paper("method1", {
  title: "An Earlier Foo Parsing Theme Method",
  year: 2015,
  cites: 50,
  arxivId: "1501.00002",
});
const dataset = s2Paper("data1", {
  title: "The Cityscapes Dataset for Foo Parsing Theme",
  year: 2016,
  cites: 80,
  arxivId: "1601.00003",
});

let warnings: string[];

beforeEach(() => {
  warnings = [];
});

function deps(references: unknown[]): BuildThemeLineageDeps {
  const fetchImpl = async (url: string, _init: FetchInit): Promise<HttpResponseLike> => {
    if (url.includes("/references")) {
      return jsonResp(200, {
        data: references.map((p) => ({ citedPaper: p, isInfluential: true, intents: [] })),
      });
    }
    if (url.includes("/citations")) return jsonResp(200, { data: [] });
    return jsonResp(200, { data: [seed], results: [] });
  };
  const docsRoot = mkdtempSync(join(tmpdir(), "r276-docs-"));
  return {
    fetchImpl,
    cacheDir: mkdtempSync(join(tmpdir(), "r276-cache-")),
    sleep: async () => {},
    docsRoot,
    identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
    githubCachePath: join(mkdtempSync(join(tmpdir(), "r276-gh-")), "github_stars.json"),
    wallClockNow: () => new Date("2026-12-06T00:00:00Z"),
    logger: {
      warn: (m: string) => {
        warnings.push(m);
      },
    },
    buildProvider: () => ({ provider: new FixedClassificationProvider(), rateDelay: 0 }),
  };
}

async function build(references: unknown[], excludeDatasetPapers?: boolean): Promise<string> {
  const out = await buildThemeLineage(
    {
      theme: THEME,
      depth: 1,
      seedsCount: 3,
      width: 4,
      sinceYear: null,
      llmStrict: "all",
      ...(excludeDatasetPapers === undefined ? {} : { excludeDatasetPapers }),
    },
    deps(references),
  );
  return readFileSync(out, "utf-8");
}

describe("R2-76 buildThemeLineage excludes dataset/benchmark papers", () => {
  it("drops the dataset paper and its edge, logs it and records it in meta", async () => {
    const payload = JSON.parse(await build([method, dataset]));
    expect(payload.nodes.map((n: { id: string }) => n.id).sort()).toEqual(["method1", "seed1"]);
    expect(
      payload.edges.every(
        (e: { src: string; dst: string }) => e.src !== "data1" && e.dst !== "data1",
      ),
    ).toBe(true);
    expect(payload.meta.excluded_dataset_papers).toEqual([
      { id: "data1", reason: 'title names "the … dataset"' },
    ]);
    expect(warnings).toContain(
      'topic gate: excluded dataset/benchmark paper data1 (title names "the … dataset")',
    );
  });

  it("keeps it with the switch off (excludeDatasetPapers: false)", async () => {
    const payload = JSON.parse(await build([method, dataset], false));
    expect(payload.nodes.map((n: { id: string }) => n.id).sort()).toEqual([
      "data1",
      "method1",
      "seed1",
    ]);
    expect(payload.meta.excluded_dataset_papers).toBeUndefined();
  });

  it("a build without dataset papers is byte-identical with the exclusion on or off", async () => {
    const on = await build([method]);
    const off = await build([method], false);
    expect(on).toBe(off);
    expect(on).not.toContain("excluded_dataset_papers");
  });
});
