/**
 * #916 (review follow-up of #914 / PR #915): `--allow-incomplete` skips BOTH
 * exit-4 gates, so a human-approved regen-themes rerun of a #618 left-out
 * refusal could publish a theme that lost published nodes/edges to a FRESH
 * transient expansion failure. `--allow-left-out` skips only the left-out
 * gate; the expansion gate keeps refusing.
 *
 *  - CLI: `--allow-left-out` parses (default off) and reaches the build.
 *  - `themeIncompleteGateBlocks` (the build's gate pair): with
 *    `allowLeftOut` the left-out refusal is skipped but an expansion failure
 *    that lost published content is still refused; `allowIncomplete` skips
 *    both; with neither, the left-out refusal names `--allow-left-out`.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BuildCompleteness,
  IncompleteBuildError,
  LEFT_OUT_REFUSAL_PREFIX,
  themeIncompleteGateBlocks,
} from "../../../src/lineage/fetch-state/completeness.js";
import type {
  BuildThemeLineageDeps,
  BuildThemeLineageOptions,
} from "../../../src/lineage/theme/build.js";
import { parseArgs, runThemeCli } from "../../../src/lineage/theme/cli.js";

const tmp = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));

const FOCAL = { id: "openalex:W0", title: "Focal", is_focus: true };
const W1 = { id: "openalex:W1", title: "Kept Paper" };
const W2 = { id: "openalex:W2", title: "Left Out Paper" };

/** Published: W0 <- W1, W0 <- W2. */
function publishedPath(): string {
  const p = join(tmp("i916-pub-"), "lineage.json");
  writeFileSync(
    p,
    JSON.stringify({
      schema_version: "lineage-artifact-v1",
      root: "openalex:W0",
      nodes: [FOCAL, W1, W2],
      edges: [
        { src: "openalex:W1", dst: "openalex:W0" },
        { src: "openalex:W2", dst: "openalex:W0" },
      ],
      clusters: [],
      meta: {},
    }),
  );
  return p;
}

/** A rerun that lost W2 (left out by OpenAlex) and, when `expansionLoss`,
 * also W1 to a failed expansion. */
function rerun(expansionLoss: boolean) {
  const c = new BuildCompleteness();
  c.idsLeftOut(["W2"]);
  c.expansionAttempted();
  if (expansionLoss) {
    c.expansionAttempted();
    c.expansionFailed("HTTP 503 on /works/W0 references");
  }
  const newNodes = expansionLoss ? [FOCAL] : [FOCAL, W1];
  const newEdges = expansionLoss ? [] : [{ src: "openalex:W1", dst: "openalex:W0" }];
  return {
    c,
    input: {
      newNodeCount: newNodes.length,
      newEdgeCount: newEdges.length,
      publishedPath: publishedPath(),
      newNodes,
      newEdges,
    },
  };
}

describe("themeIncompleteGateBlocks (#916)", () => {
  it("no override: the left-out refusal, naming --allow-left-out", () => {
    const { c, input } = rerun(false);
    const msg = themeIncompleteGateBlocks(c, input);
    expect(msg?.startsWith(LEFT_OUT_REFUSAL_PREFIX)).toBe(true);
    expect(msg).toContain("pass --allow-left-out");
    expect(msg).not.toContain("--allow-incomplete");
  });

  it("allowLeftOut skips only the left-out gate", () => {
    const { c, input } = rerun(false);
    expect(themeIncompleteGateBlocks(c, input, { allowLeftOut: true })).toBeNull();
  });

  it("allowLeftOut keeps the expansion gate: a fresh failed expansion that lost published content is refused", () => {
    const { c, input } = rerun(true);
    const msg = themeIncompleteGateBlocks(c, input, { allowLeftOut: true });
    expect(msg).not.toBeNull();
    expect(msg?.startsWith(LEFT_OUT_REFUSAL_PREFIX)).toBe(false);
    expect(msg).toMatch(/1 of 2 expansion/);
    expect(msg).toContain("Refusing to replace published content on a known-incomplete fetch");
    // With no override the expansion refusal comes first, as before.
    expect(themeIncompleteGateBlocks(c, input)).toBe(msg);
  });

  it("allowIncomplete (manual local use) still skips both", () => {
    const { c, input } = rerun(true);
    expect(themeIncompleteGateBlocks(c, input, { allowIncomplete: true })).toBeNull();
  });
});

describe("theme CLI --allow-left-out (#916)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("parses; default off; independent of --allow-incomplete", () => {
    expect(parseArgs(["--theme", "X"]).allowLeftOut).toBe(false);
    const a = parseArgs(["--theme", "X", "--allow-left-out"]);
    expect(a.allowLeftOut).toBe(true);
    expect(a.allowIncomplete).toBe(false);
    expect(parseArgs(["--theme", "X", "--allow-incomplete"]).allowLeftOut).toBe(false);
  });

  it("reaches the build as allowLeftOut (allowIncomplete stays false)", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = tmp("i916-cli-");
    const out = join(dir, "lineage.json");
    const resultPath = join(dir, "result.json");
    const seen: [boolean, boolean][] = [];
    const buildFn = async (o: BuildThemeLineageOptions): Promise<string> => {
      seen.push([o.allowIncomplete === true, o.allowLeftOut === true]);
      if (!o.allowLeftOut) {
        throw new IncompleteBuildError(`${LEFT_OUT_REFUSAL_PREFIX} 1 requested id(s) (…)`);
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
    expect(await runThemeCli(argv(["--allow-left-out"]), opts)).toBe(0);
    expect(JSON.parse(readFileSync(resultPath, "utf-8"))).toMatchObject({ status: "ok" });
    expect(seen).toEqual([
      [false, false],
      [false, true],
    ]);
  });
});
