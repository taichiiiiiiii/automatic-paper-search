/**
 * design 57 §12 PR3b (#789): the aggregate reproducibility measurement,
 * against a throw-away git repository built from real published files.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  jsonDiffPaths,
  LINEAGE_QUALITY_PATH,
  listDataCommits,
  MANIFEST_PATH,
  measureCommit,
  rebuildAggregates,
  summarize,
  THEME_QUALITY_PATH,
} from "../../../src/release/version/aggregateRepro.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

let base: string;
let repo: string;
const shas: Record<string, string> = {};
const g = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, env: GIT_ENV, encoding: "utf8" }).trim();

function commitAll(name: string): void {
  g("add", "-A");
  g("commit", "-qm", name);
  shas[name] = g("rev-parse", "HEAD");
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "aggregate-repro-test-"));
  repo = join(base, "repo");
  mkdirSync(repo);
  g("init", "-q", "--initial-branch=develop");
  for (const f of ["lineage-quality-policy-v1.json"]) {
    mkdirSync(join(repo, "data/config"), { recursive: true });
    writeFileSync(join(repo, "data/config", f), readFileSync(join(REPO, "data/config", f)));
  }
  writeFileSync(join(repo, "data/config/lineage-audit-fixtures-v1.json"), '{"collections": []}\n');
  const themes = join(repo, "data/published/themes");
  for (const slug of ["flash-attention", "mixture-of-experts"]) {
    mkdirSync(join(themes, slug), { recursive: true });
    writeFileSync(
      join(themes, slug, "lineage.json"),
      readFileSync(join(REPO, "data/published/themes", slug, "lineage.json")),
    );
  }
  writeFileSync(join(repo, "data/published/conferences.json"), "[]\n");
  // 1. A writer that pinned _quality.json to as_of (the PR2 rule).
  const built = rebuildAggregates(repo, "2026-12-01T00:00:00Z");
  writeFileSync(join(repo, LINEAGE_QUALITY_PATH), built[LINEAGE_QUALITY_PATH] as Buffer);
  commitAll("pinned");
  // "PR2" boundary for the test = this first commit.
  // 2. A writer that stamped _quality.json with its wall clock (before PR2).
  const q = JSON.parse(readFileSync(join(repo, THEME_QUALITY_PATH), "utf8"));
  q.generated_at = "2026-12-01T00:00:37.123+00:00";
  writeFileSync(join(repo, THEME_QUALITY_PATH), `${JSON.stringify(q, null, 2)}\n`);
  commitAll("wall-clock");
  // 3. A manifest that does not match its tree.
  const m = JSON.parse(readFileSync(join(repo, MANIFEST_PATH), "utf8"));
  m[0].paper_count += 1;
  writeFileSync(join(repo, MANIFEST_PATH), `${JSON.stringify(m, null, 2)}\n`);
  commitAll("bad-manifest");
  // 4. A commit that touches no aggregate is not a data commit.
  writeFileSync(join(repo, "README.md"), "x\n");
  commitAll("no-aggregate");
  // 5. #966 item 6 (off develop's first-parent line, so listDataCommits is unaffected):
  // a stamp with microseconds a JS Date cannot hold, and a real content difference.
  g("checkout", "-q", "-b", "pin", shas.pinned as string);
  // Text edits keep the writer's own number formatting (0.0), unlike JSON.stringify.
  const stamp = (text: string, at: string) =>
    text.replace(/"generated_at": "[^"]*"/, `"generated_at": "${at}"`);
  const pinned = readFileSync(join(repo, THEME_QUALITY_PATH), "utf8");
  writeFileSync(join(repo, THEME_QUALITY_PATH), stamp(pinned, "2026-12-01T00:00:37.123000+00:00")); // what pyIsoformat writes
  commitAll("ms-stamp");
  const micro = stamp(pinned, "2026-12-01T00:00:37.123456+00:00");
  writeFileSync(join(repo, THEME_QUALITY_PATH), micro);
  commitAll("micro-stamp");
  writeFileSync(
    join(repo, THEME_QUALITY_PATH),
    micro.replace(/"node_count": (\d+)/, (_m, n) => `"node_count": ${Number(n) + 1}`),
  );
  commitAll("micro-and-content");
  g("checkout", "-q", "develop");
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("aggregate reproducibility (current code)", () => {
  it("lists only first-parent commits that changed an aggregate, oldest first", () => {
    expect(listDataCommits(repo, "develop")).toEqual([
      shas.pinned,
      shas["wall-clock"],
      shas["bad-manifest"],
    ]);
  });

  it("a writer that pinned as_of rebuilds byte-identical (all three)", () => {
    const r = measureCommit({ repo, sha: shas.pinned as string, pr2: shas.pinned as string });
    expect(r.error).toBeUndefined();
    expect(r.as_of).toBe("2026-12-01T00:00:00Z");
    expect(r.after_pr2).toBe(true);
    expect(r.files).toEqual({
      [MANIFEST_PATH]: "match",
      [THEME_QUALITY_PATH]: "match",
      [LINEAGE_QUALITY_PATH]: "match",
    });
  });

  it("a wall-clock _quality.json differs only in generated_at (masked match)", () => {
    const r = measureCommit({
      repo,
      sha: shas["wall-clock"] as string,
      pr2: shas.pinned as string,
    });
    expect(r.files[THEME_QUALITY_PATH]).toBe("mismatch");
    expect(r.theme_quality_masked).toBe("match");
    expect(r.diffs?.[THEME_QUALITY_PATH]).toEqual(["$.generated_at"]);
    expect(r.files[MANIFEST_PATH]).toBe("match");
  });

  describe("#966 item 6: _quality.json pinned to its own generated_at", () => {
    const pin = (name: string) =>
      measureCommit({
        repo,
        sha: shas[name] as string,
        pr2: shas.pinned as string,
        pinQualityToCommitted: true,
      });

    it("a stamp that round-trips (ms precision, not as_of) is a byte-exact match", () => {
      const r = pin("ms-stamp");
      expect(r.files[THEME_QUALITY_PATH]).toBe("match");
      expect(r.diffs?.[THEME_QUALITY_PATH]).toBeUndefined();
    });

    it("without the option the same commit is still a mismatch (default unchanged)", () => {
      expect(
        measureCommit({ repo, sha: shas["ms-stamp"] as string }).files[THEME_QUALITY_PATH],
      ).toBe("mismatch");
    });

    it("a generated_at-only difference that cannot round-trip is match_masked, not match", () => {
      const r = pin("micro-stamp");
      expect(r.files[THEME_QUALITY_PATH]).toBe("match_masked");
      expect(r.files[MANIFEST_PATH]).toBe("match");
    });

    it("any other field differing is a mismatch, even with a stamp that differs too", () => {
      const r = pin("micro-and-content");
      expect(r.files[THEME_QUALITY_PATH]).toBe("mismatch");
      expect(r.diffs?.[THEME_QUALITY_PATH]?.some((d) => d.includes("node_count"))).toBe(true);
    });
  });

  it("a manifest out of step with its tree is a mismatch, with the differing path", () => {
    const r = measureCommit({
      repo,
      sha: shas["bad-manifest"] as string,
      pr2: shas.pinned as string,
    });
    expect(r.files[MANIFEST_PATH]).toBe("mismatch");
    expect(r.diffs?.[MANIFEST_PATH]?.[0]).toMatch(/^\$\[[a-z-]+\]\.paper_count$/);
  });

  it("before/after PR2 and the cause table", () => {
    const rows = ["pinned", "wall-clock", "bad-manifest"].map((n) =>
      measureCommit({ repo, sha: shas[n] as string, pr2: shas["wall-clock"] as string }),
    );
    const s = summarize(rows);
    expect(s.commits).toBe(3);
    expect(s.before_pr2.commits).toBe(1); // only "pinned" lacks the "PR2" commit
    expect(s.before_pr2.match_excluding_theme_quality).toBe(1);
    expect(s.after_pr2).toEqual({ commits: 2, all_three_match: 0 });
    expect(s.causes.map((c) => c.file)).toContain(MANIFEST_PATH);
  });

  it("jsonDiffPaths names rows by collection_id / slug", () => {
    expect(
      jsonDiffPaths(
        { collections: [{ collection_id: "theme:a", x: 1 }] },
        { collections: [{ collection_id: "theme:a", x: 2 }] },
      ),
    ).toEqual(["$.collections[theme:a].x"]);
    expect(jsonDiffPaths({ a: 1 }, { a: 1, b: 2 })).toEqual(["$.b(+)"]);
  });
});
