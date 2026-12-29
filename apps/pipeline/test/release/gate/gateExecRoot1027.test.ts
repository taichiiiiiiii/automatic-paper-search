/**
 * #1027 (design 57 §19.6 PR-a): release/gate's `execRoot` — where the
 * commands run in the Container's image code form. Without it every command
 * runs in the gated worktree (today's form, unchanged); with it every
 * command runs in the returned directory, argv paths into the worktree's
 * code are re-rooted there, and the G8 selection and the data-only table
 * come from it, never from T. The gated tree, its hashes and the verdict
 * stay the worktree's.
 *
 * Paths are built from the served-path constants on purpose: this file must
 * not be picked up as a data test by `selectDataOnlyTests`.
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATE_TREE_DATA_DIRS, runGate } from "../../../src/release/gate/gate.js";
import type { Command, SpawnFn } from "../../../src/release/promoteHooks.js";
import { PUBLISHED_PREFIX, THEMES_PREFIX } from "../../../src/release/version/servedPaths.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const REAL = getRepoRoot();
const UNAUDITED = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const NEW = "exec-root-gate-theme";
const QUALITY = `${PUBLISHED_PREFIX}lineage-quality-v1.json`;
const AGGREGATES = [
  `${THEMES_PREFIX}themes-manifest.json`,
  `${THEMES_PREFIX}_quality.json`,
  QUALITY,
];
/**
 * One day after the REAL quality table's as_of, which moves with every publish
 * (a fixed date falls behind the published themes' generated_at, #1094).
 */
const EVENT_MS =
  Date.parse(JSON.parse(readFileSync(join(REAL, QUALITY), "utf-8")).as_of) + 86_400_000;
const EVENT = new Date(EVENT_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
/** Mentions the published layout, so the selector picks the file up. */
const DATA_MENTION = `// reads ${PUBLISHED_PREFIX}`;
const PLANTED = "apps/web/test/plantedByT1027.test.ts";
const IMAGE_TEST = "apps/pipeline/test/imageOnly1027.test.ts";
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

let dir: string;
let repo: string;
let candidate: string;
let tip: string;

const lineage = (slug: string) => `${THEMES_PREFIX}${slug}/lineage.json`;
const feed = (slug: string) => `${THEMES_PREFIX}${slug}/feed.xml`;
const g = (...args: string[]): string => {
  const r = spawnSync("git", args, { cwd: repo, env: GIT_ENV, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (root: string, rel: string, data: string | Buffer) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gate-exec-1027-"));
  repo = join(dir, "repo");
  candidate = join(dir, "candidate");
  mkdirSync(repo);
  mkdirSync(candidate);
  g("init", "-q", "--initial-branch=develop");
  cpSync(join(REAL, "data", "config"), join(repo, "data", "config"), { recursive: true });
  const fx = "data/config/lineage-audit-fixtures-v1.json";
  const doc = JSON.parse(readFileSync(join(repo, fx), "utf-8"));
  doc.collections = doc.collections.filter(
    (c: { collection_id: string }) =>
      !c.collection_id.startsWith("theme:") || c.collection_id === `theme:${AUDITED}`,
  );
  writeFileSync(join(repo, fx), `${JSON.stringify(doc, null, 2)}\n`);
  for (const rel of [
    lineage(UNAUDITED),
    feed(UNAUDITED),
    lineage(AUDITED),
    feed(AUDITED),
    ...AGGREGATES,
  ])
    put(repo, rel, readFileSync(join(REAL, rel)));
  // T's own G8 data test (T's code: the image form must never select it)
  put(repo, PLANTED, `${DATA_MENTION}\nimport { it } from "vitest";\nit("t", () => {});\n`);
  g("add", "-A");
  g("commit", "-qm", "T");
  tip = g("rev-parse", "HEAD");
  put(candidate, lineage(NEW), readFileSync(join(REAL, lineage(UNAUDITED))));
  put(candidate, feed(NEW), readFileSync(join(REAL, feed(UNAUDITED))));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface Call {
  argv: Command;
  cwd: string;
}
const recording =
  (calls: Call[]): SpawnFn =>
  (argv, { cwd }) => {
    calls.push({ argv: [...argv], cwd });
    return { exitCode: 0 };
  };

const gate = (spawn: SpawnFn, execRoot?: (tree: string) => string) =>
  runGate({
    repo,
    tip,
    base: tip,
    candidateDir: candidate,
    allowedPaths: [`${THEMES_PREFIX}${NEW}`],
    eventTime: EVENT,
    spawn,
    workDir: dir,
    now: () => new Date(EVENT_MS + 60_000),
    log: () => {},
    ...(execRoot !== undefined ? { execRoot } : {}),
  });

/** A stand-in for the copy of the image's code: its own G8 test, nothing of T's. */
const stubExec = (seen: Array<{ tree: string; candidateThere: boolean }>) => (tree: string) => {
  seen.push({ tree, candidateThere: existsSync(join(tree, lineage(NEW))) });
  const exec = join(dirname(tree), "exec-stub");
  put(exec, IMAGE_TEST, `${DATA_MENTION}\nimport { it } from "vitest";\nit("i", () => {});\n`);
  return exec;
};

describe("#1027: runGate's execRoot", () => {
  it("absent: every command runs in the gated worktree and T's own G8 tests are selected (today's form)", async () => {
    const calls: Call[] = [];
    const v = await gate(recording(calls));
    expect(v.verdict).toBe("pass");
    expect(new Set(calls.map((c) => basename(c.cwd)))).toEqual(new Set(["tree"]));
    const g8 = calls.filter((c) => c.argv.includes("vitest"));
    expect(g8.map((c) => c.argv.join(" ")).join("\n")).toContain(basename(PLANTED));
  });

  it("set: called once before the candidate overlay; every command in its dir; G8 = ITS tests, never T's", async () => {
    const calls: Call[] = [];
    const seen: Array<{ tree: string; candidateThere: boolean }> = [];
    const v = await gate(recording(calls), stubExec(seen));
    expect(v.verdict).toBe("pass");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.candidateThere).toBe(false);
    const tree = seen[0]!.tree;
    expect(calls.length).toBeGreaterThan(5);
    for (const c of calls) {
      expect(basename(c.cwd), c.argv.join(" ")).toBe("exec-stub");
      for (const a of c.argv)
        if (a.startsWith(`${tree}/`))
          expect(
            GATE_TREE_DATA_DIRS.some((d) => a.startsWith(`${tree}/${d}/`)),
            c.argv.join(" "),
          ).toBe(true);
    }
    const all = calls.map((c) => c.argv.join(" ")).join("\n");
    expect(all).toContain(basename(IMAGE_TEST));
    expect(all).not.toContain(basename(PLANTED));
    // G9's no-skip gate names the copy's packages only
    const g9 = calls.find((c) => c.argv.includes("no-skip-gate"));
    expect(g9?.argv.join(" ")).toContain("apps/pipeline/");
    expect(g9?.argv.join(" ")).not.toContain("apps/web/");
  });

  it("set: the gated tree, its hashes and the verdict are the worktree's (equal to today's form)", async () => {
    const plain = await gate(recording([]));
    const image = await gate(recording([]), stubExec([]));
    expect(image.tree).toBe(plain.tree);
    expect(image.files).toEqual(plain.files);
    expect(image.files_sha256).toBe(plain.files_sha256);
    expect(image.gates).toEqual(plain.gates);
    expect(image.changed).toBe(plain.changed);
  });

  it("a throwing execRoot: no command runs, the error is the caller's, no worktree is left", async () => {
    const calls: Call[] = [];
    await expect(
      gate(recording(calls), () => {
        throw new Error("refused by the image form");
      }),
    ).rejects.toThrow("refused by the image form");
    expect(calls).toEqual([]);
    expect(g("worktree", "list").split("\n")).toHaveLength(1);
  });
});
