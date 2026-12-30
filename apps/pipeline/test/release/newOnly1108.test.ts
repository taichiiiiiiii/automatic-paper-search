/**
 * #1108 (design 57 §19.9.4, §19.9.10): what promote asks its develop tip on
 * every attempt, before anything else, against real git repositories:
 * `newOnly` (a theme the tip has is not published again) and the block list.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LAYOUT_MODE, relLayout } from "@paperpilot/core/layout";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGitAdapter, type GitAdapter, git } from "../../src/release/git/gitAdapter.js";
import { type PromoteOptions, PromotionError, promote } from "../../src/release/promote.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const GIT_ENV = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const adapter = createGitAdapter();
const g = (cwd: string, args: string[]) => git(adapter, cwd, args, { env: GIT_ENV });

const rel = relLayout(LAYOUT_MODE);
const THEMES = `${rel.published}/themes`;
const MANIFEST = `${THEMES}/themes-manifest.json`;
const LIST = `${rel.config}/theme_suppressions.json`;
const ALIASES = `${rel.config}/theme_aliases.json`;
const lineage = (slug: string) => `${THEMES}/${slug}/lineage.json`;

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const list = (...slugs: string[]) =>
  JSON.stringify({
    schema: "paperpilot-theme-suppressions-v1",
    suppressions: slugs.map((s) => ({ slug_sha256: sha(s), date: "2026-12-30" })),
  });

const RERUN =
  "new_only (#1108): develop already has this theme and this is a re-run; check the site, or run pages.yml";

let base: string;
let seedSha: string;

/** Writes (null = deletes) files on develop as another writer, and pushes. */
function land(files: Record<string, string | null>): string {
  const dir = mkdtempSync(join(base, "writer-"));
  g(base, ["clone", "-q", join(base, "remote.git"), dir]);
  for (const [path, text] of Object.entries(files)) {
    if (text === null) {
      g(dir, ["rm", "-q", "-r", path]);
      continue;
    }
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  g(dir, ["add", "-A"]);
  g(dir, ["commit", "-q", "-m", "land"]);
  g(dir, ["push", "-q", "origin", "HEAD:develop"]);
  return g(dir, ["rev-parse", "HEAD"]);
}
const tip = () => g(join(base, "remote.git"), ["rev-parse", "develop"]);

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "paperpilot-new-only-"));
  mkdirSync(join(base, "remote.git"));
  g(join(base, "remote.git"), ["init", "-q", "--bare", "--initial-branch=develop"]);
  const seed = join(base, "seed");
  mkdirSync(seed);
  g(seed, ["init", "-q", "--initial-branch=develop"]);
  g(seed, ["remote", "add", "origin", join(base, "remote.git")]);
  g(seed, ["commit", "-q", "--allow-empty", "-m", "root"]);
  g(seed, ["push", "-q", "origin", "develop"]);
  seedSha = land({
    [lineage("old")]: "{}\n",
    [MANIFEST]: '[{"slug":"old"}]\n',
    [`${THEMES}/_quality.json`]: "{}\n",
    [`${rel.published}/lineage-quality-v1.json`]: '{"as_of":"2026-01-01T00:00:00Z"}\n',
    [LIST]: list(),
    [ALIASES]: "{}\n",
  });
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** A run whose generation started from `from`; `validated` counts the attempts that got that far. */
function run(slugs: string[], over: Partial<PromoteOptions> = {}) {
  const id = mkdtempSync(join(base, "run-"));
  const cwd = join(id, "checkout");
  g(base, ["clone", "-q", join(base, "remote.git"), cwd]);
  const candidateDir = join(id, "candidate");
  for (const s of slugs) {
    mkdirSync(join(candidateDir, THEMES, s), { recursive: true });
    writeFileSync(join(candidateDir, lineage(s)), `{"new":"${id}"}\n`);
  }
  const state = { validated: 0, log: [] as string[] };
  const { validatePromotedTree, ...rest } = over;
  const result = promote({
    kind: "themes",
    candidateDir,
    commitMessage: "data(test): new only",
    allowedPaths: slugs.map((s) => `${THEMES}/${s}`),
    git: adapter,
    cwd,
    promoteBaseSha: seedSha,
    promoteMaxAttempts: 3,
    promoteNoSleep: true,
    refreshSharedOutputs: () => {},
    validatePromotedTree: async (ctx) => {
      state.validated += 1;
      await validatePromotedTree?.(ctx);
    },
    log: (l) => state.log.push(l),
    tmpDir: base,
    ...rest,
  });
  return { result, state };
}

describe("newOnly: develop's tip decides, on every attempt", () => {
  it("a theme the tip does not have is published", async () => {
    const { result } = run(["alpha"], { newOnly: true });
    expect(await result).toMatchObject({ changed: true, sourceSha: tip() });
    expect(tip()).not.toBe(seedSha);
  });

  it("first attempt: the theme is there by directory or by manifest row -> nothing written, no error", async () => {
    const cases: Array<[string, Record<string, string>]> = [
      ["alpha", { [lineage("alpha")]: "{}\n" }],
      ["beta", { [`${THEMES}/beta`]: "a file at the path\n" }],
      ["gamma", { [MANIFEST]: '[{"slug":"old"},{"slug":"gamma"}]\n' }],
    ];
    for (const [slug, files] of cases) {
      const landed = land(files);
      // Generated from the base BEFORE it landed: the path check would throw here.
      const { result, state } = run([slug], { newOnly: true });
      const r = await result;
      expect(r).toMatchObject({ changed: false, sourceSha: landed });
      expect(r.validatedTree).toBeUndefined();
      expect(state.validated).toBe(0);
      expect(state.log.join("\n")).not.toContain(slug);
      expect(tip()).toBe(landed);
    }
  });

  it("attempt 1 ends green, a re-run (attempt 2 or later) ends red, and neither writes", async () => {
    const landed = land({ [lineage("alpha")]: "{}\n" });
    const over = { promoteBaseSha: landed, newOnly: true };
    expect(await run(["alpha"], { ...over, runAttempt: 1 }).result).toMatchObject({
      changed: false,
    });
    for (const runAttempt of [2, 3]) {
      const { result, state } = run(["alpha"], { ...over, runAttempt });
      const err = await result.then(
        () => null,
        (e: Error) => e,
      );
      expect(err).toBeInstanceOf(PromotionError);
      expect(err!.message).toBe(RERUN);
      expect(state.validated).toBe(0);
    }
    expect(tip()).toBe(landed);
    // Nothing but new_only with the theme there is affected.
    expect(await run(["beta"], { ...over, runAttempt: 2 }).result).toMatchObject({ changed: true });
    expect(await run(["alpha"], { promoteBaseSha: tip(), runAttempt: 2 }).result).toMatchObject({
      changed: true,
    });
  });

  it("the re-run of a run whose own push landed unreleased ends red", async () => {
    // Attempt 1 pushes, then the runner dies: the commit is there, no release ran.
    expect(await run(["alpha"], { newOnly: true, runAttempt: 1 }).result).toMatchObject({
      changed: true,
    });
    const pushed = tip();
    await expect(run(["alpha"], { newOnly: true, runAttempt: 2 }).result).rejects.toThrow(RERUN);
    expect(tip()).toBe(pushed);
  });

  it("a run that started AFTER the theme landed: new_only stops it, nothing else would", async () => {
    const landed = land({ [lineage("alpha")]: "{}\n" });
    expect(await run(["alpha"], { promoteBaseSha: landed, newOnly: true }).result).toMatchObject({
      changed: false,
    });
    expect(tip()).toBe(landed);
    expect(await run(["alpha"], { promoteBaseSha: landed }).result).toMatchObject({
      changed: true,
    });
  });

  it("second attempt: the theme lands while the first is validated -> the lost push is not repeated", async () => {
    let landed = "";
    const { result, state } = run(["alpha"], {
      newOnly: true,
      validatePromotedTree: () => {
        landed = land({ [lineage("alpha")]: "{}\n" });
      },
    });
    expect(await result).toMatchObject({ changed: false, sourceSha: landed });
    expect(state.validated).toBe(1);
    expect(tip()).toBe(landed);
  });

  it("another theme that lands meanwhile only costs an attempt", async () => {
    const { result, state } = run(["alpha"], {
      newOnly: true,
      validatePromotedTree: () => {
        if (tip() === seedSha) land({ [lineage("beta")]: "{}\n" });
      },
    });
    expect(await result).toMatchObject({ changed: true });
    expect(state.validated).toBe(2);
  });

  it("an own push that landed but was answered with a failure stays an error (nobody released it)", async () => {
    const lying: GitAdapter = {
      run: (cwd, args, o) => {
        const r = adapter.run(cwd, args, o);
        return args[0] === "push" ? { ...r, exitCode: 1 } : r;
      },
    };
    const { result } = run(["alpha"], { newOnly: true, git: lying });
    await expect(result).rejects.toThrow(/candidate paths changed on develop/);
    expect(tip()).not.toBe(seedSha);
  });

  it("an unreadable manifest is an error, not absent", async () => {
    for (const text of [null, "{", "{}", "[null]", '[{"slug":"Secret Name"}]']) {
      const at = land({ [MANIFEST]: text });
      const { result } = run(["alpha"], { newOnly: true });
      await expect(result, String(text)).rejects.toThrow(/themes-manifest\.json is unreadable/);
      await expect(result).rejects.not.toThrow(/Secret|alpha/);
      expect(tip()).toBe(at);
      if (text === null) land({ [MANIFEST]: "[]\n" });
    }
  });

  it("a tip whose themes cannot be listed is an error, not absent", async () => {
    const failing: GitAdapter = {
      run: (cwd, args, o) =>
        args[0] === "ls-tree"
          ? { exitCode: 128, stdout: "", stderr: "x" }
          : adapter.run(cwd, args, o),
    };
    const { result } = run(["alpha"], { newOnly: true, git: failing });
    await expect(result).rejects.toThrow(/cannot list the develop tip/);
    expect(tip()).toBe(seedSha);
  });

  it("needs a themes candidate with exactly one theme", async () => {
    await expect(run(["a", "b"], { newOnly: true }).result).rejects.toThrow(/exactly one theme/);
    await expect(run(["a"], { newOnly: true, kind: "conference" }).result).rejects.toThrow(
      /exactly one theme/,
    );
  });

  it("without new_only the path check is what it was, and the manifest is not read", async () => {
    land({ [MANIFEST]: "{" });
    expect(await run(["beta"]).result).toMatchObject({ changed: true });
    land({ [lineage("alpha")]: "{}\n" });
    await expect(run(["alpha"]).result).rejects.toThrow(/candidate paths changed on develop/);
  });
});

describe("the block list at develop's tip", () => {
  const refused = async (slugs: string[], over: Partial<PromoteOptions> = {}) => {
    const before = tip();
    const { result, state } = run(slugs, over);
    const err = await result.then(
      () => null,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(PromotionError);
    for (const s of slugs) expect(`${err!.message}\n${state.log.join("\n")}`).not.toContain(s);
    expect(state.validated).toBe(0);
    expect(tip()).toBe(before);
    return err!.message;
  };

  it("refuses a listed theme and another name of it; any other theme goes through", async () => {
    land({ [LIST]: list("alpha-beta"), [ALIASES]: '{"alpha beta":["zeta eta"]}' });
    for (const slug of ["alpha-beta", "alpha-betas", "zeta-eta", "zetaeta"])
      expect(await refused([slug])).toContain("on the block list");
    expect(await refused(["kappa", "alpha-beta"])).toContain("on the block list");
    expect(await run(["kappa"]).result).toMatchObject({ changed: true });
  });

  it("a takedown that lands while the run is validated stops the second attempt", async () => {
    const { result, state } = run(["alpha"], {
      validatePromotedTree: () => {
        land({ [LIST]: list("alpha") });
      },
    });
    await expect(result).rejects.toThrow(/on the block list/);
    expect(state.validated).toBe(1);
  });

  it("a published theme is still updated when only another name of it is listed", async () => {
    land({ [LIST]: list("ancient"), [ALIASES]: '{"old":["ancient"]}' });
    expect(await run(["old"]).result).toMatchObject({ changed: true });
    land({ [LIST]: list("old") });
    expect(await refused(["old"], { promoteBaseSha: tip() })).toContain("on the block list");
  });

  it("missing or malformed: nothing is published", async () => {
    for (const text of [null, "{", "[]", '{"suppressions":[]}', '{"slug":"secret"}']) {
      land({ [LIST]: text });
      const message = await refused(["alpha"]);
      expect(message).toMatch(/theme_suppressions\.json is unreadable/);
      expect(message).not.toContain("secret");
      if (text === null) land({ [LIST]: list() });
    }
    land({ [LIST]: list("other"), [ALIASES]: "[]" });
    expect(await refused(["alpha"])).toMatch(/theme_aliases\.json is unreadable/);
  });

  it("an empty list does not read the aliases", async () => {
    land({ [ALIASES]: "{" });
    expect(await run(["alpha"]).result).toMatchObject({ changed: true });
  });
});
