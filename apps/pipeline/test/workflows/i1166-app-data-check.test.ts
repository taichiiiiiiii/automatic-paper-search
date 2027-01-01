/**
 * #1166: `appRelease.ts data` -- dataOnlyCheckCli's check with documents and
 * api/pipeline tests set aside -- on a temp git repo seeded with a real
 * published theme and the real policy / audit fixtures (copied).
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { auditFixtures, layoutFor, qualityPolicy } from "@paperpilot/core/layout";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkAppData } from "../../src/release/appRelease.js";
import { plantFastRcnnPair } from "../release/support/samePaperNodes.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REAL = getRepoRoot();
const LINEAGE = "data/published/themes/chain-of-thought-prompting/lineage.json";
const ID = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
let repo: string;
let base: string;
let warnings: string[];

const git = (args: string[]): string | null => {
  const r = spawnSync("git", [...ID, ...args], { cwd: repo, encoding: "utf-8" });
  return r.status === 0 ? r.stdout : null;
};
const write = (rel: string, text: string) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), text);
};
const commit = () => {
  git(["add", "-A"]);
  if (git(["commit", "-qm", "x"]) === null) throw new Error("nothing committed");
};
const lineage = () => JSON.parse(readFileSync(join(repo, LINEAGE), "utf-8"));
const reformat = () => write(LINEAGE, `${JSON.stringify(lineage(), null, 1)}\n`);
const check = () => checkAppData(repo, base, git, (m) => warnings.push(m));

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "i1166-"));
  warnings = [];
  git(["init", "-q", "--initial-branch=develop"]);
  const layout = layoutFor(REAL);
  for (const abs of [qualityPolicy(layout), auditFixtures(layout), join(REAL, LINEAGE)]) {
    const rel = abs.slice(REAL.length + 1);
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    cpSync(abs, join(repo, rel));
  }
  commit();
  base = (git(["rev-parse", "HEAD"]) as string).trim();
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

it("passes a good theme, with and without documents and tests beside it", () => {
  reformat();
  commit();
  expect(check()).toEqual([]);
  write("docs/a.md", "x\n");
  write("apps/pipeline/test/a.test.ts", "x\n");
  commit();
  expect(check()).toEqual([]);
});
it("refuses a theme that breaks the contract or is deleted, also beside documents", () => {
  write("docs/a.md", "x\n");
  write(LINEAGE, "{}\n");
  commit();
  expect(check().join("\n")).toContain(LINEAGE);
  git(["rm", "-q", LINEAGE]);
  commit();
  expect(check().join("\n")).toMatch(/must not delete a theme/);
});
it("refuses any other path, no theme data, and a base that is no ancestor", () => {
  write("docs/a.md", "x\n");
  commit();
  expect(check()).toEqual(["no theme data changed since the base"]);
  reformat();
  write("apps/api/src/a.ts", "x\n");
  commit();
  expect(check()).toEqual(["not theme data: apps/api/src/a.ts"]);
  git(["checkout", "-q", "--orphan", "other"]);
  commit();
  expect(check()[0]).toMatch(/not an ancestor/);
});
it("passes the warnings on", () => {
  const d = lineage();
  plantFastRcnnPair(d, { sameAuthor: false });
  write(LINEAGE, `${JSON.stringify(d, null, 2)}\n`);
  commit();
  expect(check()).toEqual([]);
  expect(warnings.join("\n")).toMatch(/possibly one paper as two nodes/);
});
