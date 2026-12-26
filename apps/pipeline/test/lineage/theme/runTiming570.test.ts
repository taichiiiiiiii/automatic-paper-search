/**
 * #570: the run summary says where the time went (CLI stages, S2 429s,
 * arXiv / OpenAlex / embedding time, gate stages), numbers only.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuildThemeLineageDeps } from "../../../src/lineage/theme/build.js";
import { runThemeCli } from "../../../src/lineage/theme/cli.js";
import { addGateStages, buildRunSummary } from "../../../src/lineage/theme/containerRunCli.js";
import { RunTimingCollector } from "../../../src/lineage/theme/runTiming.js";
import { CachedTopicEmbedder } from "../../../src/lineage/theme/topicEmbedding.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const clock = (...ticks: number[]) => {
  let i = 0;
  return () => ticks[Math.min(i++, ticks.length - 1)] as number;
};

describe("RunTimingCollector", () => {
  it("is null until started (a build that reports nothing adds no key)", () => {
    expect(new RunTimingCollector().snapshot()).toBeNull();
  });

  it("sums phases across build attempts and probes; the tail is `rest`", () => {
    const t = new RunTimingCollector(clock(0, 100, 250, 300, 370, 450, 1000));
    t.start(); // 0
    t.mark("seeds"); // 100
    t.mark("ancestors"); // 250
    t.start(); // 300: the second attempt closes 50 ms as `rest`
    t.mark("seeds"); // 370
    t.mark("ancestors"); // 450
    t.addProbe(() => ({ s2_429: 2, s2_requests: 10 }));
    t.addProbe(() => ({ s2_429: 1 }));
    expect(t.snapshot()).toEqual({
      phases_ms: { seeds: 170, ancestors: 230, rest: 600 },
      s2_429: 3,
      s2_requests: 10,
    });
  });

  it("a throwing probe never breaks the snapshot", () => {
    const t = new RunTimingCollector(clock(0, 5));
    t.start();
    t.addProbe(() => {
      throw new Error("boom");
    });
    expect(t.snapshot()).toEqual({ phases_ms: { rest: 5 } });
  });
});

describe("CachedTopicEmbedder", () => {
  it("counts the ms of the model calls (cache hits cost none)", async () => {
    const inner = {
      model: "m",
      revision: "r",
      queryPrefix: "",
      embed: async (texts: readonly string[]) => {
        await new Promise((done) => setTimeout(done, 15));
        return texts.map(() => [1, 0]);
      },
    };
    const dir = mkdtempSync(join(tmpdir(), "t570-"));
    dirs.push(dir);
    const e = new CachedTopicEmbedder(inner, dir);
    await e.embed(["a", "b"]);
    const first = e.modelMs;
    expect(first).toBeGreaterThanOrEqual(10);
    await e.embed(["a", "b"]);
    expect(e.modelMs).toBe(first);
    expect(e.misses).toBe(2);
  });
});

describe("theme CLI result JSON and run summary (#570)", () => {
  async function run(): Promise<Record<string, unknown>> {
    const dir = mkdtempSync(join(tmpdir(), "t570-cli-"));
    dirs.push(dir);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const out = join(dir, "lineage.json");
    const resultPath = join(dir, "result.json");
    const deps = {
      fetchImpl: async () => ({ status: 500, json: async () => ({}) }),
      cacheDir: dir,
      sleep: async () => {},
      docsRoot: dir,
      identityAliasesPath: join(dir, "identity-aliases-v1.json"),
      githubCachePath: join(dir, "github_stars.json"),
      wallClockNow: () => new Date("2026-12-09T00:00:00Z"),
      timingProbes: [() => ({ openalex_calls: 7, openalex_ms: 1234 })],
    } as BuildThemeLineageDeps;
    const rc = await runThemeCli(
      ["--theme", "Gate Theme", "--depth", "1", "--output", out, "--result-json", resultPath],
      {
        deps,
        buildFn: (async (o: { output?: string }, d: BuildThemeLineageDeps) => {
          d.timing?.start();
          d.timing?.addProbe(() => ({ s2_429: 4 }));
          d.timing?.mark("seeds");
          const nodes = [
            { id: "a", title: "A" },
            { id: "b", title: "B" },
          ];
          const meta = { theme: "Gate Theme", slug: "gate-theme", depth: 1 };
          const edges = [{ src: "a", dst: "b", relation: "extends" }];
          writeFileSync(o.output as string, JSON.stringify({ meta, nodes, edges }));
          return o.output as string;
        }) as never,
        policyPath: null,
        fixturesPath: null,
      },
    );
    expect(rc).toBe(0);
    return JSON.parse(readFileSync(resultPath, "utf-8")) as Record<string, unknown>;
  }

  it("result.json carries the numbers and the summary copies them", async () => {
    const result = await run();
    expect(result.timing).toMatchObject({ s2_429: 4, openalex_calls: 7, openalex_ms: 1234 });
    const summary = buildRunSummary({ exitCode: 0, durationMs: 10, result });
    expect(summary.timing?.cli).toEqual(result.timing);
    expect(Object.keys(summary.timing?.cli?.phases_ms ?? {})).toEqual(["seeds", "rest"]);
  });

  it("strings in a result file's timing never reach the summary", () => {
    const summary = buildRunSummary({
      exitCode: 0,
      durationMs: 1,
      result: { timing: { s2_429: 1, url: "https://x/?key=SECRET", s2_requests: "SECRET" } },
    });
    expect(summary.timing).toEqual({ cli: { s2_429: 1 } });
    expect(JSON.stringify(summary)).not.toContain("SECRET");
  });

  it("no timing in the result = no timing key", () => {
    expect(buildRunSummary({ exitCode: 0, durationMs: 1, result: {} })).not.toHaveProperty(
      "timing",
    );
  });
});

describe("gate stages in the summary (#570)", () => {
  it("adds G1..G10 ms next to the CLI's numbers; nothing else", () => {
    const summary = buildRunSummary({
      exitCode: 0,
      durationMs: 1,
      result: { timing: { s2_429: 1 } },
    });
    addGateStages(summary, { G1: 1.4, G8: 20_000, url: "https://x" } as never);
    expect(summary.timing).toEqual({ cli: { s2_429: 1 }, gate_stages_ms: { G1: 1, G8: 20_000 } });
  });
});
