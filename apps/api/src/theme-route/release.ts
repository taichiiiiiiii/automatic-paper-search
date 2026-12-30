// #1108 (design 57 §19.9.8 condition 1): is this GitHub run a full, successful
// test of exactly the version a held canary would publish? The operator made the
// tested commit by hand (runbook step 5-2), so nothing about it is believed:
//
//  - the run: tests.yml, started by hand, green, with `test` and `system` green;
//  - its commit: one parent, the T the version was built on;
//  - its tree: T's, with the version's own files in it and no other change. That
//    is the tree the publish makes.

import type { GitHubReader } from "../publisher/commit-client.js";
import type { ReleaseBucket } from "../publisher/shadow-build.js";
import { Unreadable } from "./github.js";

export interface HeldVersion {
  t: string;
  version_id: string;
  manifest_key: string;
}
const JOBS = ["system", "test"];

/** null = yes; else a code. Throws when something can not be read (github.ts `readCode`). */
export async function releaseProblem(
  deps: { github: GitHubReader; bucket: Pick<ReleaseBucket, "get"> },
  version: HeldVersion,
  runId: number,
): Promise<string | null> {
  const { github } = deps;
  const read = async (path: string) => (await github.get(path)).body as Record<string, unknown>;

  const run = await read(`/actions/runs/${runId}`);
  if (run.path !== ".github/workflows/tests.yml" || run.event !== "workflow_dispatch")
    return "not_a_full_test_run";
  if (run.status !== "completed") return "tests_not_finished";
  if (run.conclusion !== "success") return "tests_not_green";
  const { jobs } = await read(`/actions/runs/${runId}/jobs?per_page=100`);
  const green = (jobs as { name?: unknown; conclusion?: unknown }[])
    .filter((j) => j.conclusion === "success")
    .map((j) => j.name);
  if (!JOBS.every((name) => green.includes(name))) return "tests_not_green";

  const commit = await github.commit(String(run.head_sha));
  if (commit.parents.join() !== version.t) return "tests_other_base";

  const object = await deps.bucket.get(version.manifest_key);
  if (object === null) throw new Unreadable("manifest_missing");
  const manifest = JSON.parse(await object.text()) as {
    version_id?: unknown;
    base_tip?: unknown;
    files?: Record<string, { git_blob?: unknown }>;
  };
  if (manifest.version_id !== version.version_id || manifest.base_tip !== version.t)
    throw new Unreadable("manifest_of_another");
  const expected = await blobsOf(read, (await github.commit(version.t)).tree);
  for (const [path, file] of Object.entries(manifest.files ?? {}))
    expected.set(path, `100644 ${file.git_blob}`);
  const tested = await blobsOf(read, commit.tree);
  const same =
    tested.size === expected.size && [...expected].every(([path, id]) => tested.get(path) === id);
  return same ? null : "tests_other_files";
}

/** Every file of a tree: path -> mode and blob. */
export async function blobsOf(
  read: (path: string) => Promise<Record<string, unknown>>,
  tree: string,
): Promise<Map<string, string>> {
  const { tree: items, truncated } = await read(`/git/trees/${tree}?recursive=1`);
  if (!Array.isArray(items) || truncated === true) throw new Unreadable("tree_incomplete");
  return new Map(
    (items as { path: string; type: string; mode: string; sha: string }[])
      .filter((i) => i.type !== "tree")
      .map((i) => [i.path, `${i.mode} ${i.sha}`]),
  );
}
