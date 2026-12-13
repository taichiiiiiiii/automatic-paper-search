/**
 * Run 47642802294 ("Semantic Segmentation", 2026-12-06): the generate step
 * was green, but `lineage.json` was never written. The build stopped right
 * after the influential-classics admissions: the classics' cross-node walk
 * asked S2 for a classic's reference list the read-ahead (#669/#676) was
 * fetching while that job slept out a 429 backoff on an UNREF'D timer.
 * With nothing else pending, Node drained the event loop and exited 0 (the
 * CLI only set `process.exitCode` in a `.then` that never ran), the
 * workflow packaged the old file and promote published "no change".
 *
 *  1. The read-ahead sleep the walk waits for keeps the process alive
 *     (real child process; before the fix it exited 0 without an answer).
 *  2. The CLI fails loudly (exit 2, `::error::`) when the event loop
 *     drains with the build unsettled.
 *  3. The rebuild that run would have written — the published unaudited
 *     theme minus its dataset papers plus the six admitted classics — passes
 *     the publish guard and is written.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateLineageArtifact } from "../../../src/lineage/contract/v1.js";
import type {
  BuildThemeLineageDeps,
  BuildThemeLineageOptions,
} from "../../../src/lineage/theme/build.js";
import { runThemeCli } from "../../../src/lineage/theme/cli.js";
import { datasetExclusions } from "../../../src/lineage/theme/datasetPapers.js";
import {
  evaluateTheme,
  loadGuardContext,
  publishedTheme,
  RegressionRefusedError,
  regressionRefusal,
} from "../../../src/lineage/theme/publishGuard.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..", "..", "..");
const TSX = join(REPO_ROOT, "node_modules", ".bin", "tsx");
const FIX = join(__dirname, "fixtures", "r47642802294");

function spawnTsx(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(TSX, args, { cwd: REPO_ROOT, encoding: "utf-8", timeout: 30_000 });
    return { status: 0, stdout, stderr: "" };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return {
      status: err.status ?? -1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
    };
  }
}

describe("run 47642802294: the build must not die silently mid-run", () => {
  it("a walk waiting for a read-ahead job in a 429 backoff gets its answer (process stays alive)", () => {
    const r = spawnTsx([join(FIX, "readAheadUrgentExit.probe.ts")]);
    expect(r.status).toBe(0);
    // Before the fix: empty stdout (Node exited with the walk still waiting).
    expect(r.stdout).toMatch(/^done sends=2 refs=0$/m);
  });

  it("the CLI exits 2 with ::error:: when the event loop drains with the build unsettled", () => {
    const probe = join(FIX, "drainedEventLoop.probe.ts");
    const r = spawnTsx([probe]);
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/::error::theme lineage build stopped mid-run/);
  });

  it("a settled run keeps its own exit code (no ::error::)", () => {
    const r = spawnTsx([join(FIX, "drainedEventLoop.probe.ts"), "settle"]);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toMatch(/::error::/);
  });

  // #697: the "always unref" mutant survived the single-429 probe above
  // because the walk's `.ref()` rescues the FIRST backoff (created before the
  // walk waits). A SECOND 429 backoff is created while the job is already
  // urgent, so it must not be unref'd — there is no second `.ref()` to rescue
  // it. This probe kills that mutant.
  it("a walk already waiting through a SECOND 429 backoff still gets its answer (2x429)", () => {
    const r = spawnTsx([join(FIX, "readAheadTwo429Exit.probe.ts")]);
    expect(r.status).toBe(0);
    // "always unref": Node drains during the second backoff and exits 0 with
    // empty stdout (no `done`), exactly the run 47642802294 failure mode.
    expect(r.stdout).toMatch(/^done sends=3 refs=0$/m);
  });

  it("a drained run writes a status=error result JSON so regenPendingCli records it (#697)", () => {
    const dir = mkdtempSync(join(tmpdir(), "r697-drained-"));
    const resultPath = join(dir, "result.json");
    const r = spawnTsx([
      join(FIX, "drainedEventLoop.probe.ts"),
      "drain",
      resultPath,
      "Semantic Segmentation",
    ]);
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/::error::theme lineage build stopped mid-run/);
    const result = JSON.parse(readFileSync(resultPath, "utf-8")) as Record<string, unknown>;
    expect(result).toMatchObject({
      schema_version: "theme-run-result-v1",
      theme: "Semantic Segmentation",
      status: "error",
      exit_code: 2,
    });
  });

  it("a rejected run prints the stack to stderr and writes a status=error result (#697)", () => {
    const dir = mkdtempSync(join(tmpdir(), "r697-reject-"));
    const resultPath = join(dir, "result.json");
    const r = spawnTsx([
      join(FIX, "drainedEventLoop.probe.ts"),
      "reject",
      resultPath,
      "Semantic Segmentation",
    ]);
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/::error::theme lineage CLI failed/);
    expect(r.stderr).toMatch(/Error: probe rejection/);
    expect(r.stderr).toMatch(/at\s/); // a stack frame, not just the message
    const result = JSON.parse(readFileSync(resultPath, "utf-8")) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "error", exit_code: 2 });
  });
});

// ---------------------------------------------------------------------------
// 3. the rebuild the run would have written is accepted
// ---------------------------------------------------------------------------

type Node = Record<string, unknown> & { id: string; title: string };
type Edge = Record<string, unknown> & { src: string; dst: string };
type Lineage = { meta: Record<string, unknown>; nodes: Node[]; edges: Edge[] } & Record<
  string,
  unknown
>;

const SLUG = "semantic-segmentation";
const PUBLISHED = readFileSync(join(FIX, "published-semantic-segmentation.json"), "utf-8");
const ctx = loadGuardContext({
  policyPath: join(FIX, "policy.json"),
  fixturesPath: null,
  minClassifiedRate: 0.8,
  now: () => new Date("2026-12-06T12:00:00Z"),
});

/** The six classics run 47642802294 admitted (ids/titles from its log). */
const CLASSICS: Array<[string, string, number]> = [
  ["openalex:W1903029394", "Fully convolutional networks for semantic segmentation", 2015],
  [
    "openalex:W2412782625",
    "DeepLab: Semantic Image Segmentation with Deep Convolutional Nets, Atrous Convolution, and Fully Connected CRFs",
    2017,
  ],
  ["openalex:W2286929393", "Multi-Scale Context Aggregation by Dilated Convolutions", 2016],
  [
    "openalex:W1910657905",
    "SegNet: A Deep Convolutional Encoder-Decoder Architecture for Image Segmentation",
    2017,
  ],
  ["openalex:W2630837129", "Rethinking Atrous Convolution for Semantic Image Segmentation", 2017],
  [
    "openalex:W2102605133",
    "Rich Feature Hierarchies for Accurate Object Detection and Semantic Segmentation",
    2014,
  ],
];

/** Published graph, dataset papers removed (R2-76), classics added (R2-77)
 * with a plain citation edge from every newer node. */
function rebuilt(): string {
  const pub = JSON.parse(PUBLISHED) as Lineage;
  const exclusions = datasetExclusions(pub.nodes as never[], {
    focusIds: new Set((pub.meta.seeds as string[]) ?? []),
  }).excluded;
  const excluded = new Set(exclusions.map((x) => x.id));
  const nodes = pub.nodes.filter((n) => !excluded.has(n.id));
  const edges = pub.edges.filter((e) => !excluded.has(e.src) && !excluded.has(e.dst));
  const template = edges.find((e) => (e as { relation?: string }).relation === "baseline_only");
  if (template === undefined) throw new Error("fixture has no baseline_only edge");
  for (const [id, title, year] of CLASSICS) {
    nodes.push({ ...(nodes[0] as Node), id, title, year, is_focus: false, aliases: [] });
    for (const n of nodes.slice(0, 20)) {
      if (typeof n.year === "number" && n.year > year && !CLASSICS.some(([c]) => c === n.id)) {
        edges.push({ ...template, src: id, dst: n.id });
      }
    }
  }
  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  nodes.sort((a, b) => cmp(a.id, b.id));
  edges.sort(
    (a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst) || cmp(String(a.relation), String(b.relation)),
  );
  return `${JSON.stringify({
    ...pub,
    meta: {
      ...pub.meta,
      generated_at: "2026-12-06T11:21:30Z",
      excluded_dataset_papers: exclusions.map((x) => ({ id: x.id, reason: x.reason })),
    },
    nodes,
    edges,
  })}\n`;
}

describe("run 47642802294: the rebuild (datasets out, classics in) replaces the published theme", () => {
  it("the fixture is the published file of that day: unaudited, 34 nodes, 4+ dataset papers", () => {
    const p = publishedTheme(Buffer.from(PUBLISHED), SLUG, ctx);
    expect(p).toMatchObject({ tier: "unaudited", nodeCount: 34, edgeCount: 138, depth: 1 });
    const pub = JSON.parse(PUBLISHED) as Lineage;
    const ids = datasetExclusions(pub.nodes as never[]).excluded.map((x) => x.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "openalex:W2431874326", // SYNTHIA
        "openalex:W2487365028", // Playing for Data
        "openalex:W2507296351", // ADE20K
        "openalex:W2561196672", // COCO-Stuff
      ]),
    );
  });

  it("the publish guard accepts it (no shrink, no block)", () => {
    const published = publishedTheme(Buffer.from(PUBLISHED), SLUG, ctx);
    const cand = evaluateTheme(Buffer.from(rebuilt()), SLUG, ctx, { withAudit: true });
    expect(
      validateLineageArtifact(JSON.parse(rebuilt()), { kind: "theme" } as never).map((i) =>
        JSON.stringify(i),
      ),
    ).toEqual([]);
    expect(cand.failed).toEqual([]);
    expect(cand.tier).toBe("unaudited");
    expect(regressionRefusal(published, cand, { allowShrink: false, allowReaudit: false })).toBe(
      null,
    );
  });

  describe("through runThemeCli --match-published (fake build honouring the guard)", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "r47642802294-"));
      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    });
    afterEach(() => vi.restoreAllMocks());

    it("writes the new lineage and exits 0", async () => {
      const out = join(dir, "lineage.json");
      writeFileSync(out, PUBLISHED);
      const text = rebuilt();
      const depths: number[] = [];
      const buildFn = async (o: BuildThemeLineageOptions): Promise<string> => {
        depths.push(o.depth);
        const refusal = o.publishGuard?.(text, out) ?? null;
        if (refusal !== null) throw new RegressionRefusedError(refusal);
        writeFileSync(out, text);
        return out;
      };
      const deps: BuildThemeLineageDeps = {
        fetchImpl: async () => ({ status: 500, json: async () => ({}) }),
        cacheDir: dir,
        sleep: async () => {},
        docsRoot: dir,
        identityAliasesPath: join(dir, "identity-aliases-v1.json"),
        githubCachePath: join(dir, "github_stars.json"),
        wallClockNow: () => new Date("2026-12-06T12:00:00Z"),
      };
      const rc = await runThemeCli(
        [
          "--theme",
          "Semantic Segmentation",
          ...["--depth", "1", "--seeds", "5", "--width", "8", "--since-year", "2018"],
          ...["--auto-expand", "--defer-sparse-expansion", "--match-published"],
          ...["--output", out, "--result-json", join(dir, "result.json")],
        ],
        { deps, buildFn, policyPath: join(FIX, "policy.json"), fixturesPath: null },
      );
      expect(rc).toBe(0);
      expect(depths).toEqual([1]);
      expect(readFileSync(out, "utf-8")).toBe(text);
      const written = JSON.parse(readFileSync(out, "utf-8")) as Lineage;
      expect(written.nodes.map((n) => n.id)).toEqual(
        expect.arrayContaining(CLASSICS.map(([id]) => id)),
      );
      expect(written.nodes.map((n) => n.id)).not.toContain("openalex:W2507296351");
    });
  });
});
