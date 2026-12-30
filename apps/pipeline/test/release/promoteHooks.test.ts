/**
 * p5-plan.md §2 A3 / §3 — promoter hooks. Three layers:
 *   1. The command tables themselves equal an expected ordered list,
 *      pinned against promote-generated.sh's own order (minus the
 *      dropped steps, per §3's table).
 *   2. `createRefreshHook`/`createValidateHook` with a FAKE spawn: `cwd`
 *      is recorded for every call, a non-zero exit short-circuits and
 *      throws `PromotionError` without running later commands.
 *   3. An integration test on the existing bare-remote "world" fixture
 *      (same pattern as promote.test.ts), using the REAL spawn with a
 *      tiny stub command table override — never the real pipeline CLIs.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { LAYOUT_MODE, layoutFor, relLayout } from "@paperpilot/core/layout";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGitAdapter, git } from "../../src/release/git/gitAdapter.js";
import { PromotionError, promote } from "../../src/release/promote.js";
import {
  type Command,
  createRealSpawn,
  createRefreshHook,
  createValidateHook,
  isPromoteControlEnv,
  promoteChildEnv,
  refreshCommandsFor,
  type SpawnFn,
  validateCommandsFor,
  validateDataOnlyCommandsFor,
} from "../../src/release/promoteHooks.js";

// This file runs real subprocesses (tsx/node/git). Each spawn is
// sub-second alone but can take seconds under `pnpm -r test`'s parallel
// load (or a loaded CI runner), so vitest's 5 s test / 10 s hook defaults
// flake. Raised for this file only; explicit per-test timeouts still win.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const TREE = "/tmp/some-promoted-tree";
const AS_OF = "2026-08-30T00:00:00Z";

// ---- 1. command tables pinned to an expected ordered list ----

it("themes refresh table matches §3's ordered list", () => {
  const table = refreshCommandsFor("themes", TREE, AS_OF);
  expect(table).toEqual([
    ["pnpm", "install", "--frozen-lockfile", "--offline"],
    [
      "pnpm",
      "exec",
      "tsx",
      "apps/pipeline/src/lineage/theme/generateThemesManifestCli.ts",
      "--themes-dir",
      join(layoutFor(TREE).published, "themes"),
    ],
    // design 57 §3.4 (B1, #785): _quality.json generated_at = as_of.
    [
      "pnpm",
      "exec",
      "tsx",
      "apps/pipeline/src/lineage/theme/computeThemeQualityCli.ts",
      "--now",
      AS_OF,
    ],
    [
      "pnpm",
      "exec",
      "tsx",
      "apps/pipeline/src/lineage/quality/buildLineageQualityCli.ts",
      "--as-of",
      AS_OF,
    ],
  ]);
});

it("conference refresh table matches §3's ordered list", () => {
  const table = refreshCommandsFor("conference", TREE, AS_OF);
  expect(table).toEqual([
    ["pnpm", "install", "--frozen-lockfile", "--offline"],
    ["pnpm", "exec", "tsx", "apps/pipeline/src/catalog/buildPagesCli.ts"],
    [
      "pnpm",
      "exec",
      "tsx",
      "apps/pipeline/src/release/derived/identityLiteCli.ts",
      "--as-of",
      AS_OF,
    ],
    ["pnpm", "exec", "tsx", "apps/pipeline/src/release/derived/searchIndexCli.ts"],
    [
      "pnpm",
      "exec",
      "tsx",
      "apps/pipeline/src/lineage/quality/buildLineageQualityCli.ts",
      "--as-of",
      AS_OF,
    ],
  ]);
});

it("test-only refresh/validate tables are empty (zero-spawn no-op)", () => {
  expect(refreshCommandsFor("test-only", TREE, AS_OF)).toEqual([]);
  expect(validateCommandsFor("test-only", TREE)).toEqual([]);
});

// M5 (P5 tier-A review): the web build must run BEFORE `pnpm -r test`,
// not after (p5-plan.md §3's literal order) -- several apps/web tests
// are `it.skipIf(!existsSync(OUT_DIR))` and would silently report
// "skipped" instead of exercising real build output on a fresh
// worktree, which the no-skip-gate-equivalent in `pnpm -r test` would
// then fail for the wrong reason. See promoteHooks.ts's own doc
// comment on `validateCommandsFor` for the full rationale.
function treeWithTestPackages(): string {
  const root = mkdtempSync(join(tmpdir(), "promote-hooks-tree-"));
  for (const dir of ["apps/api", "apps/web", "packages/core"]) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(
      join(root, dir, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run" } }),
    );
  }
  mkdirSync(join(root, "apps/no-tests"), { recursive: true });
  writeFileSync(join(root, "apps/no-tests/package.json"), JSON.stringify({ scripts: {} }));
  return root;
}

it("validate table (same for both kinds) is release's validate list, built BEFORE tested (M5, #570)", () => {
  const tree = treeWithTestPackages();
  const report = ".vitest-release-report.json";
  const expected: Command[] = [
    ["pnpm", "exec", "biome", "check", "."],
    ["pnpm", "-r", "--if-present", "typecheck"],
    ["pnpm", "--filter", "@paperpilot/web", "build"],
    [
      "pnpm",
      "-r",
      "--if-present",
      "test",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${report}`,
    ],
    [
      "pnpm",
      "exec",
      "tsx",
      "apps/pipeline/src/release/cli.ts",
      "no-skip-gate",
      `apps/api/${report}`,
      `apps/web/${report}`,
      `packages/core/${report}`,
    ],
    ["pnpm", "exec", "tsx", "apps/pipeline/src/lineage/theme/auditThemeSeedsCli.ts"],
    ["pnpm", "exec", "tsx", "apps/pipeline/src/lineage/quality/auditLineageQualityCli.ts"],
    ["pnpm", "exec", "tsx", "apps/pipeline/src/release/derived/searchIndexCli.ts", "--check"],
    [
      "pnpm",
      "exec",
      "tsx",
      "apps/pipeline/src/release/cli.ts",
      "validate",
      "bundle",
      "apps/web/out",
    ],
  ];
  expect(validateCommandsFor("themes", tree)).toEqual(expected);
  expect(validateCommandsFor("conference", tree)).toEqual(expected);
});

it("the web build step precedes the tests, and the no-skip gate follows them (M5, #570)", () => {
  const table = validateCommandsFor("conference", treeWithTestPackages());
  const at = (pred: (c: Command) => boolean) => table.findIndex(pred);
  const buildIndex = at(
    (c) => c[0] === "pnpm" && c[1] === "--filter" && c[2] === "@paperpilot/web",
  );
  const testIndex = at((c) => c[0] === "pnpm" && c[1] === "-r" && c[3] === "test");
  const gateIndex = at((c) => c.includes("no-skip-gate"));
  expect(buildIndex).toBeGreaterThanOrEqual(0);
  expect(testIndex).toBeGreaterThanOrEqual(0);
  expect(buildIndex).toBeLessThan(testIndex);
  expect(gateIndex).toBeGreaterThan(testIndex);
});

// ---- 2. fake spawn: cwd recorded, non-zero exit short-circuits ----

function fakeSpawn(exitCodes: Record<string, number> = {}): {
  spawn: SpawnFn;
  calls: Array<{ argv: Command; cwd: string }>;
} {
  const calls: Array<{ argv: Command; cwd: string }> = [];
  const spawn: SpawnFn = (argv, options) => {
    calls.push({ argv, cwd: options.cwd });
    const key = argv.join(" ");
    return { exitCode: exitCodes[key] ?? 0 };
  };
  return { spawn, calls };
}

it("createRefreshHook records cwd === tree for every command", async () => {
  const { spawn, calls } = fakeSpawn();
  const hook = createRefreshHook(spawn);
  await hook({ tree: TREE, kind: "themes", asOf: AS_OF });
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(call.cwd).toBe(TREE);
  }
});

it("createValidateHook records cwd === tree for every command", async () => {
  const { spawn, calls } = fakeSpawn();
  const hook = createValidateHook(spawn);
  await hook({ tree: TREE, kind: "conference" });
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(call.cwd).toBe(TREE);
  }
});

it("a failing refresh command throws PromotionError and never runs later commands", async () => {
  const table = refreshCommandsFor("themes", TREE, AS_OF);
  const failingKey = table[1]!.join(" "); // generateThemesManifestCli step
  const { spawn, calls } = fakeSpawn({ [failingKey]: 1 });
  const hook = createRefreshHook(spawn);
  await expect(hook({ tree: TREE, kind: "themes", asOf: AS_OF })).rejects.toThrow(PromotionError);
  // Only the install step (index 0) and the failing step (index 1) ran;
  // computeThemeQualityCli / buildLineageQualityCli (indices 2-3) did not.
  expect(calls.length).toBe(2);
});

it("a failing validate command throws PromotionError and never runs later commands", async () => {
  const table = validateCommandsFor("themes", TREE);
  const failingKey = table[0]!.join(" "); // biome check .
  const { spawn, calls } = fakeSpawn({ [failingKey]: 1 });
  const hook = createValidateHook(spawn);
  await expect(hook({ tree: TREE, kind: "themes" })).rejects.toThrow(PromotionError);
  expect(calls.length).toBe(1);
});

it("test-only spawns nothing for either hook", async () => {
  const { spawn, calls } = fakeSpawn();
  await createRefreshHook(spawn)({ tree: TREE, kind: "test-only", asOf: AS_OF });
  await createValidateHook(spawn)({ tree: TREE, kind: "test-only" });
  expect(calls.length).toBe(0);
});

// ---- 3. integration: real spawn, stub table, bare-remote world ----

const GIT_ENV = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

const adapter = createGitAdapter();
function gitRun(cwd: string, args: string[]): string {
  return git(adapter, cwd, args, { env: GIT_ENV });
}

interface World {
  base: string;
  remote: string;
  checkout: string;
  candidate: string;
}

let world: World;

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), "paperpilot-promote-hooks-world-"));
  const remote = join(base, "remote.git");
  mkdirSync(remote);
  gitRun(remote, ["init", "--bare", "--initial-branch=develop"]);

  const checkout = join(base, "checkout");
  mkdirSync(checkout);
  gitRun(checkout, ["init", "--initial-branch=develop"]);
  gitRun(checkout, ["remote", "add", "origin", remote]);
  // Seeds every `themes` SHARED_PATHS entry for the CURRENT LAYOUT_MODE
  // (promote.ts's `sharedPathsForMode`) so the integration test's `git add
  // -A -- <sharedPaths>` step has something to match for each path, even
  // though the stub refresh table below only touches
  // `themes-manifest.json` -- exactly like a real repo after at least one
  // prior promotion. Legacy keeps two extra entries
  // (`assets/versions.json`, `sitemap.xml`) that p5 drops (p5-plan.md §3:
  // "sync_asset_versions"/"build_sitemap" are no longer generated/promoted).
  const publishedDir = layoutFor(checkout).published;
  mkdirSync(join(publishedDir, "themes"), { recursive: true });
  writeFileSync(join(publishedDir, "themes", "themes-manifest.json"), "{}\n");
  writeFileSync(join(publishedDir, "themes", "_quality.json"), "{}\n");
  // #785: promote reads the tip's as_of (design 57 §3.4); a past one keeps
  // as_of = the promote time, exactly as before.
  writeFileSync(
    join(publishedDir, "lineage-quality-v1.json"),
    '{"as_of": "2026-01-01T00:00:00Z"}\n',
  );
  // #1108: promote reads the tip's block list; an empty one changes nothing.
  mkdirSync(layoutFor(checkout).config, { recursive: true });
  writeFileSync(
    join(layoutFor(checkout).config, "theme_suppressions.json"),
    '{"schema":"paperpilot-theme-suppressions-v1","suppressions":[]}\n',
  );
  if (LAYOUT_MODE === "legacy") {
    mkdirSync(join(publishedDir, "assets"), { recursive: true });
    writeFileSync(join(publishedDir, "assets", "versions.json"), "{}\n");
    writeFileSync(join(publishedDir, "sitemap.xml"), "<urlset></urlset>\n");
  }
  gitRun(checkout, ["add", "."]);
  gitRun(checkout, ["commit", "-m", "seed"]);
  gitRun(checkout, ["push", "-u", "origin", "develop"]);

  const candidate = join(base, "candidate");
  const target = join(candidate, "docs", "themes", "new-theme");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "lineage.json"), '{"nodes":[],"edges":[]}\n');

  world = { base, remote, checkout, candidate };
});

afterEach(() => {
  rmSync(world.base, { recursive: true, force: true });
});

function baseSha(): string {
  return gitRun(world.checkout, ["rev-parse", "HEAD"]);
}

it("integration: a themes promotion with a stub refresh/validate table that writes into a SHARED_PATHS file succeeds and pushes", async () => {
  const spawn = createRealSpawn();
  // The stub table writes into layout.published/themes/themes-manifest.json
  // -- a `themes` SHARED_PATHS entry (promote.ts), so the write is staged
  // and committed alongside the candidate. It only works because `cwd` is
  // really `tree` (a relative path resolves against the process cwd the
  // real spawn was given).
  const themesManifestRel = `${relLayout(LAYOUT_MODE).published}/themes/themes-manifest.json`;
  const stubRefresh = [
    [
      "node",
      "-e",
      `require('fs').writeFileSync(${JSON.stringify(themesManifestRel)}, JSON.stringify({refreshed: true}))`,
    ],
  ] satisfies Command[];
  const stubValidate: Command[] = [["node", "-e", "process.exit(0)"]];

  const result = await promote({
    kind: "themes",
    candidateDir: world.candidate,
    commitMessage: "data(test): promoteHooks integration",
    allowedPaths: ["docs/themes/new-theme"],
    git: adapter,
    cwd: world.checkout,
    promoteBaseSha: baseSha(),
    promoteMaxAttempts: 1,
    promoteNoSleep: true,
    refreshSharedOutputs: createRefreshHook(spawn, { commandsFor: () => stubRefresh }),
    validatePromotedTree: createValidateHook(spawn, { commandsFor: () => stubValidate }),
  });

  expect(result.changed).toBe(true);
  // #570: the attested tree is the tree object of the pushed commit.
  expect(result.validatedTree).toMatch(/^[0-9a-f]{40}$/);
  expect(gitRun(world.checkout, ["rev-parse", `${result.sourceSha}^{tree}`])).toBe(
    result.validatedTree,
  );
  const verify = join(world.base, "verify");
  gitRun(world.base, ["clone", world.remote, verify]);
  expect(
    JSON.parse(
      readFileSync(join(layoutFor(verify).published, "themes", "themes-manifest.json"), "utf-8"),
    ),
  ).toEqual({ refreshed: true });
  expect(
    readFileSync(join(verify, "docs", "themes", "new-theme", "lineage.json"), "utf-8"),
  ).toContain("nodes");
});

it("integration: a stub table command exiting non-zero rejects the promotion, pushing nothing", async () => {
  const before = gitRun(world.remote, ["rev-parse", "develop"]);
  const spawn = createRealSpawn();
  const stubRefresh: Command[] = [["node", "-e", "process.exit(3)"]];

  await expect(
    promote({
      kind: "themes",
      candidateDir: world.candidate,
      commitMessage: "data(test): promoteHooks integration failure",
      allowedPaths: ["docs/themes/new-theme"],
      git: adapter,
      cwd: world.checkout,
      promoteBaseSha: baseSha(),
      promoteMaxAttempts: 1,
      promoteNoSleep: true,
      refreshSharedOutputs: createRefreshHook(spawn, { commandsFor: () => stubRefresh }),
      validatePromotedTree: createValidateHook(spawn, { commandsFor: () => [] }),
    }),
  ).rejects.toThrow(PromotionError);

  expect(gitRun(world.remote, ["rev-parse", "develop"])).toBe(before);
});

it("integration (#570): a validate step that rewrites a promoted file is rejected, pushing nothing", async () => {
  const before = gitRun(world.remote, ["rev-parse", "develop"]);
  const spawn = createRealSpawn();
  const manifestRel = `${relLayout(LAYOUT_MODE).published}/themes/themes-manifest.json`;
  const rewriting: Command[] = [
    [
      "node",
      "-e",
      `require('fs').writeFileSync(${JSON.stringify(manifestRel)}, '{"changed-by-validate":1}')`,
    ],
  ];
  await expect(
    promote({
      kind: "themes",
      candidateDir: world.candidate,
      commitMessage: "data(test): validate rewrites",
      allowedPaths: ["docs/themes/new-theme"],
      git: adapter,
      cwd: world.checkout,
      promoteBaseSha: baseSha(),
      promoteMaxAttempts: 1,
      promoteNoSleep: true,
      refreshSharedOutputs: createRefreshHook(spawn, { commandsFor: () => [] }),
      validatePromotedTree: createValidateHook(spawn, { commandsFor: () => rewriting }),
    }),
  ).rejects.toThrow(/validation changed the promoted tree/);
  expect(gitRun(world.remote, ["rev-parse", "develop"])).toBe(before);
});

it("integration (#601): exportWebOutDir copies the validated web build and stamps it with the pushed commit and tree", async () => {
  // apps/web/out is git-ignored in the real repo; ignore it here too.
  writeFileSync(join(world.checkout, ".git", "info", "exclude"), "apps/web/out/\n");
  const spawn = createRealSpawn();
  const building: Command[] = [
    [
      "node",
      "-e",
      "const fs=require('fs');fs.mkdirSync('apps/web/out',{recursive:true});fs.writeFileSync('apps/web/out/index.html','<html></html>')",
    ],
  ];
  const dest = join(world.base, "web-out");
  const result = await promote({
    kind: "themes",
    candidateDir: world.candidate,
    commitMessage: "data(test): export web out",
    allowedPaths: ["docs/themes/new-theme"],
    git: adapter,
    cwd: world.checkout,
    promoteBaseSha: baseSha(),
    promoteMaxAttempts: 1,
    promoteNoSleep: true,
    refreshSharedOutputs: createRefreshHook(spawn, { commandsFor: () => [] }),
    validatePromotedTree: createValidateHook(spawn, { commandsFor: () => building }),
    exportWebOutDir: dest,
  });
  expect(result.changed).toBe(true);
  expect(readFileSync(join(dest, "index.html"), "utf-8")).toBe("<html></html>");
  const stamp = JSON.parse(readFileSync(join(dest, "_paperpilot-build.json"), "utf-8"));
  expect(stamp).toEqual({
    schema: "paperpilot-web-build-v1",
    source_sha: result.sourceSha,
    tree: result.validatedTree,
  });
  expect(gitRun(world.remote, ["rev-parse", "develop"])).toBe(result.sourceSha);
});

it("integration (#601): exportWebOutDir without a built apps/web/out rejects before the push", async () => {
  const before = gitRun(world.remote, ["rev-parse", "develop"]);
  const spawn = createRealSpawn();
  await expect(
    promote({
      kind: "themes",
      candidateDir: world.candidate,
      commitMessage: "data(test): export without build",
      allowedPaths: ["docs/themes/new-theme"],
      git: adapter,
      cwd: world.checkout,
      promoteBaseSha: baseSha(),
      promoteMaxAttempts: 1,
      promoteNoSleep: true,
      refreshSharedOutputs: createRefreshHook(spawn, { commandsFor: () => [] }),
      validatePromotedTree: createValidateHook(spawn, { commandsFor: () => [] }),
      exportWebOutDir: join(world.base, "web-out"),
    }),
  ).rejects.toThrow(/no apps\/web\/out to export/);
  expect(gitRun(world.remote, ["rev-parse", "develop"])).toBe(before);
});

it("data-only validate table (#603): build, data-only check, data tests, their no-skip gate, audits, bundle", () => {
  const base = "a".repeat(40);
  const table = validateDataOnlyCommandsFor(getRepoRoot(), base);
  expect(table[0]).toEqual(["pnpm", "--filter", "@paperpilot/web", "build"]);
  expect(table[1]).toEqual([
    "pnpm",
    "exec",
    "tsx",
    "apps/pipeline/src/release/dataOnlyCheckCli.ts",
    "--base",
    base,
    "--staged",
  ]);
  const vitest = table.filter((c) => c.includes("vitest"));
  expect(vitest.map((c) => c[2])).toEqual([
    "packages/core",
    "apps/api",
    "apps/web",
    "apps/pipeline",
  ]);
  for (const c of vitest) {
    expect(c.slice(-3)).toEqual([
      "--reporter=default",
      "--reporter=json",
      "--outputFile.json=.vitest-release-report.json",
    ]);
  }
  const gate = table.find((c) => c.includes("no-skip-gate"));
  expect(gate?.slice(-4)).toEqual(vitest.map((c) => `${c[2]}/.vitest-release-report.json`));
  const lastCmds = table.slice(-4).map((c) => c[3]);
  expect(lastCmds).toEqual([
    "apps/pipeline/src/lineage/theme/auditThemeSeedsCli.ts",
    "apps/pipeline/src/lineage/quality/auditLineageQualityCli.ts",
    "apps/pipeline/src/release/derived/searchIndexCli.ts",
    "apps/pipeline/src/release/cli.ts",
  ]);
  expect(table.at(-1)?.slice(-3)).toEqual(["validate", "bundle", "apps/web/out"]);
  // No lint / typecheck / full suite before the publish (they run after it).
  expect(table.some((c) => c.includes("biome") || c.includes("typecheck"))).toBe(false);
  expect(table.some((c) => c[1] === "-r")).toBe(false);
});

describe("integration (#603): promote picks the data-only table only for a data-only change", () => {
  const themeRel = `${relLayout(LAYOUT_MODE).published}/themes/new-theme`;
  function candidateWith(rel: string): string {
    const dir = join(world.base, `cand-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(dir, rel), { recursive: true });
    writeFileSync(join(dir, rel, "lineage.json"), '{"nodes":[],"edges":[]}\n');
    return dir;
  }
  async function run(candidate: string, allowed: string, dataOnlyBase: string) {
    const calls: string[] = [];
    const spawn = createRealSpawn();
    const result = await promote({
      kind: "themes",
      candidateDir: candidate,
      commitMessage: "data(test): data-only",
      allowedPaths: [allowed],
      git: adapter,
      cwd: world.checkout,
      promoteBaseSha: baseSha(),
      promoteMaxAttempts: 1,
      promoteNoSleep: true,
      refreshSharedOutputs: createRefreshHook(spawn, { commandsFor: () => [] }),
      validatePromotedTree: async () => {
        calls.push("full");
      },
      dataOnlyBase,
      validateDataOnly: async () => {
        calls.push("data-only");
      },
    });
    return { result, calls };
  }

  it("theme data only against an ancestor base -> data-only table, dataOnlyBase reported", async () => {
    const b = baseSha();
    const { result, calls } = await run(candidateWith(themeRel), themeRel, b);
    expect(calls).toEqual(["data-only"]);
    expect(result.changed).toBe(true);
    expect(result.dataOnlyBase).toBe(b);
  });

  it("a path outside the data-only set -> full table", async () => {
    const { result, calls } = await run(candidateWith("apps/web/x"), "apps/web/x", baseSha());
    expect(calls).toEqual(["full"]);
    expect(result.dataOnlyBase).toBeUndefined();
  });

  it("a base that is not a commit here -> full table (fail-closed)", async () => {
    const { result, calls } = await run(candidateWith(themeRel), themeRel, "f".repeat(40));
    expect(calls).toEqual(["full"]);
    expect(result.dataOnlyBase).toBeUndefined();
  });
});

// #621 (run 46911144839): the validate table's `pnpm -r test` inherited the
// promote step's PAPERPILOT_PROMOTE_WEB_OUT, so release/cli.test.ts's fixture
// promote tried to export a web build and failed the real promote.
describe("#621: refresh/validate commands never see promote's own control env", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("the real spawner drops PAPERPILOT_PROMOTE_*, PROMOTE_*, test mode and GitHub step files", () => {
    const leaked = [
      "PAPERPILOT_PROMOTE_WEB_OUT",
      "PAPERPILOT_PROMOTE_DATA_ONLY_BASE",
      "PROMOTE_AS_OF",
      "PROMOTE_BASE_SHA",
      "PROMOTE_MAX_ATTEMPTS",
      "PROMOTE_NO_SLEEP",
      "PROMOTE_NEW_ONLY",
      "PAPERPILOT_PROMOTION_TEST_MODE",
      "GITHUB_OUTPUT",
      "GITHUB_ENV",
      "GITHUB_PATH",
    ];
    for (const name of leaked) vi.stubEnv(name, "/from/the/enclosing/promote");
    vi.stubEnv("PAPERPILOT_KEEP_ME", "kept");
    const script =
      `const leaked = ${JSON.stringify(leaked)}.filter((n) => n in process.env);` +
      `if (leaked.length) { console.error("leaked: " + leaked.join(",")); process.exit(3); }` +
      `process.exit(process.env.PAPERPILOT_KEEP_ME === "kept" && process.env.PATH ? 0 : 4);`;
    const result = createRealSpawn()([process.execPath, "-e", script], { cwd: process.cwd() });
    expect(result.exitCode).toBe(0);
  });

  it("promoteChildEnv keeps everything else (PATH, secrets the CLIs read, other PAPERPILOT_*)", () => {
    const env = promoteChildEnv({
      PATH: "/bin",
      HOME: "/home/x",
      PAPERPILOT_S2_API_KEY: "k",
      PAPERPILOT_PROMOTE_WEB_OUT: "/tmp/web-out",
      PROMOTE_AS_OF: "2026-08-30T00:00:00Z",
      GITHUB_OUTPUT: "/tmp/out",
      GITHUB_STEP_SUMMARY: "/tmp/summary",
      CI: "true",
    });
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/home/x",
      PAPERPILOT_S2_API_KEY: "k",
      GITHUB_STEP_SUMMARY: "/tmp/summary",
      CI: "true",
    });
    expect(isPromoteControlEnv("PAPERPILOT_PROMOTION_TEST_MODE")).toBe(true);
    expect(isPromoteControlEnv("PAPERPILOT_DISPATCH_MODE")).toBe(false);
  });
});
