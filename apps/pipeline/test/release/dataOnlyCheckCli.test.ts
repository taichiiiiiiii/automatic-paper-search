/**
 * #603 (#570 PR-C): the reader-protecting checks of a data-only release, on
 * a temp git repo seeded with real published themes and the real policy /
 * audit fixtures (copied, never the live files).
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { auditFixtures, layoutFor, qualityPolicy } from "@paperpilot/core/layout";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkDataOnlyRelease } from "../../src/release/dataOnlyCheckCli.js";
import { plantFastRcnnPair } from "./support/samePaperNodes.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REAL = getRepoRoot();
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

let repo: string;
let base: string;

function g(...args: string[]): string {
  const r = spawnSync("git", args, { cwd: repo, env: GIT_ENV, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function copyFromReal(rel: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  cpSync(join(REAL, rel), join(repo, rel));
}

const theme = (slug: string) => `data/published/themes/${slug}/lineage.json`;
const reformat = (rel: string) => {
  const p = join(repo, rel);
  writeFileSync(p, `${JSON.stringify(JSON.parse(readFileSync(p, "utf-8")), null, 1)}\n`);
};
const commit = () => {
  g("add", "-A");
  g("commit", "-qm", "change");
};
const check = () => checkDataOnlyRelease({ repoRoot: repo, base, staged: false });

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "data-only-check-"));
  g("init", "-q", "--initial-branch=develop");
  const real = layoutFor(REAL);
  const rel = (abs: string) => abs.slice(REAL.length + 1);
  copyFromReal(rel(qualityPolicy(real)));
  copyFromReal(rel(auditFixtures(real)));
  copyFromReal(theme(UNAUDITED));
  copyFromReal(theme(AUDITED));
  copyFromReal("data/published/themes/themes-manifest.json");
  copyFromReal("data/published/lineage-quality-v1.json");
  mkdirSync(join(repo, "apps"), { recursive: true });
  writeFileSync(join(repo, "apps", "x.ts"), "export {};\n");
  g("add", "-A");
  g("commit", "-qm", "base");
  base = g("rev-parse", "HEAD");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("checkDataOnlyRelease", () => {
  it("passes a changed unaudited theme and a changed manifest", () => {
    reformat(theme(UNAUDITED));
    reformat("data/published/themes/themes-manifest.json");
    commit();
    expect(check()).toEqual([]);
  });

  it("passes a brand-new theme", () => {
    mkdirSync(join(repo, "data/published/themes/brand-new"), { recursive: true });
    cpSync(join(repo, theme(UNAUDITED)), join(repo, theme("brand-new")));
    commit();
    expect(check()).toEqual([]);
  });

  it("refuses anything outside the data-only set", () => {
    reformat(theme(UNAUDITED));
    writeFileSync(join(repo, "apps", "x.ts"), "export const x = 1;\n");
    commit();
    expect(check()).toEqual(["not data-only; outside the data-only set: apps/x.ts"]);
  });

  it("refuses a change that would invalidate an audited theme (publish guard)", () => {
    reformat(theme(AUDITED));
    commit();
    expect(check().join("\n")).toMatch(/publish guard: refusing to replace the published audited/);
  });

  it("refuses a shrunk theme", () => {
    const p = join(repo, theme(UNAUDITED));
    const d = JSON.parse(readFileSync(p, "utf-8"));
    const keep = new Set(d.nodes.slice(0, 3).map((n: { id: string }) => n.id));
    d.nodes = d.nodes.filter((n: { id: string }) => keep.has(n.id));
    d.edges = d.edges.filter(
      (e: { src: string; dst: string }) => keep.has(e.src) && keep.has(e.dst),
    );
    writeFileSync(p, JSON.stringify(d));
    commit();
    expect(check().join("\n")).toMatch(/lineage.json: /);
  });

  it("refuses a lineage that breaks the contract or is not JSON, and a deleted theme", () => {
    writeFileSync(join(repo, theme(UNAUDITED)), "{not json");
    commit();
    expect(check().join("\n")).toMatch(/not JSON/);
    g("rm", "-q", theme(UNAUDITED));
    commit();
    expect(check().join("\n")).toMatch(/must not delete a theme/);
  });

  it("#1081: refuses one paper as two nodes; another author's same title only warns", () => {
    const run = (sameAuthor: boolean) => {
      const p = join(repo, theme(UNAUDITED));
      const d = JSON.parse(readFileSync(p, "utf-8"));
      const ids = plantFastRcnnPair(d, { sameAuthor });
      writeFileSync(p, `${JSON.stringify(d, null, 2)}\n`);
      commit();
      const warnings: string[] = [];
      const problems = checkDataOnlyRelease({
        repoRoot: repo,
        base,
        staged: false,
        warn: (m) => warnings.push(m),
      });
      return { ids, problems, warnings };
    };
    const same = run(true);
    expect(same.problems).toEqual([
      `${theme(UNAUDITED)}: one paper as two nodes: ${same.ids.join(" and ")} "Fast R-CNN" (title-and-authors)`,
    ]);
    expect(same.warnings).toEqual([]);
    const other = run(false);
    expect(other.problems).toEqual([]);
    expect(other.warnings).toEqual([
      `${theme(UNAUDITED)}: possibly one paper as two nodes: ${other.ids.join(" and ")} "Fast R-CNN" (title-only)`,
    ]);
  });

  it("refuses an empty diff, a bad base and a base that is not an ancestor", () => {
    expect(check()).toEqual(["nothing changed since the base"]);
    expect(checkDataOnlyRelease({ repoRoot: repo, base: "x", staged: false })[0]).toMatch(/40-hex/);
    g("checkout", "-q", "--orphan", "other");
    g("commit", "-qm", "orphan", "--allow-empty");
    expect(check()[0]).toMatch(/not an ancestor/);
  });

  it("--staged compares the index (promote, before the commit)", () => {
    reformat(theme(UNAUDITED));
    g("add", "-A");
    expect(checkDataOnlyRelease({ repoRoot: repo, base, staged: true })).toEqual([]);
  });
});

describe("checkDataOnlyRelease: git modes, file types and sizes (#603 review)", () => {
  const dir = (slug: string) => join(repo, "data/published/themes", slug);
  const expectRefused = (needle: string) => {
    const problems = check();
    expect(problems.length).toBe(1);
    expect(problems[0]).toContain("not data-only");
    expect(problems[0]).toContain(needle);
  };

  it("refuses a symlink in a theme directory (mode 120000)", () => {
    symlinkSync("../../../../apps/x.ts", join(dir(UNAUDITED), "new-papers.json"));
    commit();
    expectRefused("120000");
  });

  it("refuses an executable file (mode 100755)", () => {
    writeFileSync(join(dir(UNAUDITED), "code-links.json"), "{}\n");
    chmodSync(join(dir(UNAUDITED), "code-links.json"), 0o755);
    commit();
    expectRefused("100755");
  });

  it("refuses a gitlink (mode 160000)", () => {
    g(
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${base},data/published/themes/${UNAUDITED}/sub.json`,
    );
    g("commit", "-qm", "gitlink");
    expectRefused("160000");
  });

  it("refuses a theme file above 20 MiB", () => {
    writeFileSync(join(dir(UNAUDITED), "new-papers.json"), `"${"x".repeat(20 * 1024 * 1024)}"\n`);
    commit();
    expectRefused("bytes >");
  });

  it("refuses files a theme directory does not serve (not *.json / feed.xml)", () => {
    writeFileSync(join(dir(UNAUDITED), "index.html"), "<script>alert(1)</script>\n");
    commit();
    expectRefused(`data/published/themes/${UNAUDITED}/index.html`);
  });
});
