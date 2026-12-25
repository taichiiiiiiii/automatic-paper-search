// #966 (5): the CLI's digest and the Worker's digest, on the SAME git tree.
// The writer (apps/pipeline ingestShadowCli.ts `servedBlobs`, `git ls-tree -r`
// on a checkout) and the Worker (shadow-build.ts `servedBlobsAt`, the GitHub
// trees API) compute `served_blobs_sha256` independently; the match rate is
// only meaningful while both walk P the same way. Here a real git repository
// is read by both: the CLI directly, the Worker through a fake GitHubReader
// that answers the trees/commits API from `git ls-tree` / `git cat-file`.
//
// Paths are built from SERVED_REPO_PREFIX (this test reads no repo file, so
// it stays out of the gate's data-only test selection, G8).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getRepoRoot } from "@paperpilot/core";
import {
  SERVED_EXACT_PATHS,
  SERVED_REPO_PREFIX,
  servedFilesDigestText,
} from "@paperpilot/core/served-paths";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GitHubReader } from "../../src/publisher/commit-client.js";
import { servedBlobsAt } from "../../src/publisher/shadow-build.js";

// The CLI is loaded by file URL (not a static import): the pipeline's sources
// need Node's types, which clash with this package's Workers types in `tsc`.
type ServedBlobs = (repo: string, commit: string) => Record<string, string>;
let servedBlobs: ServedBlobs;
let repo: string;
let commit: string;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const sha256 = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

/** A GitHubReader that answers the two calls servedBlobsAt makes, from real git. */
function gitReader(truncated = false): GitHubReader {
  return {
    async commit(sha: string) {
      const tree = git("rev-parse", `${sha}^{tree}`).trim();
      return { sha, tree, parents: [] };
    },
    async get(path: string) {
      const m = /^\/git\/trees\/([0-9a-f]{40})(\?recursive=1)?$/.exec(path);
      if (!m) throw new Error(`unexpected GitHub read ${path}`);
      const args = m[2] ? ["ls-tree", "-r", "-t", "-z", m[1]!] : ["ls-tree", "-z", m[1]!];
      const rows = git(...args)
        .split("\0")
        .filter(Boolean)
        .map((e) => {
          const tab = e.indexOf("\t");
          const [mode, type, sha] = e.slice(0, tab).split(" ");
          return { path: e.slice(tab + 1), mode, type, sha };
        });
      return { status: 200, body: { tree: rows, truncated } };
    },
  } as unknown as GitHubReader;
}

beforeAll(async () => {
  servedBlobs = (
    (await import(
      /* @vite-ignore */ pathToFileURL(
        join(getRepoRoot(), "apps/pipeline/src/release/ingestShadowCli.ts"),
      ).href
    )) as { servedBlobs: ServedBlobs }
  ).servedBlobs;
  repo = mkdtempSync(join(tmpdir(), "i966-cross-"));
  git("init", "-q", "-b", "develop");
  const files: Record<string, string> = {
    [`${SERVED_REPO_PREFIX}themes/alpha/lineage.json`]: '{"theme":"alpha"}\n',
    [`${SERVED_REPO_PREFIX}themes/alpha/feed.xml`]: "<feed/>\n",
    [`${SERVED_REPO_PREFIX}themes/beta/nested/lineage.json`]: '{"theme":"beta"}\n',
    [`${SERVED_REPO_PREFIX}cvpr-2026/lineage.json`]: '{"conf":1}\n',
    // In `data/published` but not served, and outside `data` altogether.
    [`${SERVED_REPO_PREFIX}search-index-v2.json`]: "[]\n",
    [`${SERVED_REPO_PREFIX}themes/alpha/notes.txt`]: "not served\n",
    "README.md": "readme\n",
    "apps/web/app/page.tsx": "page\n",
  };
  for (const p of SERVED_EXACT_PATHS) files[p] = `{"agg":"${p}"}\n`;
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, p)), { recursive: true });
    writeFileSync(join(repo, p), c);
  }
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "c");
  commit = git("rev-parse", "HEAD").trim();
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe("#966 5: the CLI and the Worker digest the same git tree identically", () => {
  it("servedBlobs (CLI) and servedBlobsAt (Worker) give the same {path: blob id} and digest", async () => {
    const cli = servedBlobs(repo, commit);
    const worker = await servedBlobsAt(gitReader(), commit);
    const workerByPath = Object.fromEntries([...worker].map(([p, b]) => [p, b.sha]));
    expect(workerByPath).toEqual(cli);
    expect(Object.keys(cli)).toEqual(
      expect.arrayContaining([
        ...SERVED_EXACT_PATHS,
        `${SERVED_REPO_PREFIX}themes/alpha/lineage.json`,
        `${SERVED_REPO_PREFIX}themes/alpha/feed.xml`,
      ]),
    );
    expect(Object.keys(cli)).not.toContain(`${SERVED_REPO_PREFIX}search-index-v2.json`);
    expect(sha256(servedFilesDigestText(workerByPath))).toBe(sha256(servedFilesDigestText(cli)));
  });

  it("a changed served byte changes both digests the same way", async () => {
    const before = sha256(servedFilesDigestText(servedBlobs(repo, commit)));
    const p = `${SERVED_REPO_PREFIX}themes/alpha/feed.xml`;
    writeFileSync(join(repo, p), "<feed>2</feed>\n");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "c2");
    const next = git("rev-parse", "HEAD").trim();
    const cli = sha256(servedFilesDigestText(servedBlobs(repo, next)));
    const w = await servedBlobsAt(gitReader(), next);
    const worker = sha256(
      servedFilesDigestText(Object.fromEntries([...w].map(([k, b]) => [k, b.sha]))),
    );
    expect(cli).not.toBe(before);
    expect(worker).toBe(cli);
  });

  it("a truncated tree listing is refused (fail-closed, never a partial digest)", async () => {
    await expect(servedBlobsAt(gitReader(true), commit)).rejects.toMatchObject({
      name: "ShadowBuildRefusal",
      code: "tree_truncated",
    });
  });
});
