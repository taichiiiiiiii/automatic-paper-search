/**
 * #1073 (design 57 §19.8.1, D-57-41): the first prod publishes are limited to
 * themes develop does not have yet. An existing theme has bytes to go back
 * to, and nothing can restore a single one yet (#1070); a new one is taken
 * down by a human PR.
 *
 * Read from GitHub's git trees, never from the Container's word (V's
 * manifest or theme sizes). Fails closed: a listing that is truncated,
 * malformed or lacks a directory on the way refuses instead of answering
 * "not there", and an API error propagates.
 */

import type { GitHubReader } from "./commit-client.js";

const THEMES_DIR = ["data", "published", "themes"] as const;
const SHA1_RE = /^[0-9a-f]{40}$/;

export class ThemeTreeRefusal extends Error {
  readonly code = "theme_tree_unreadable";
  constructor(readonly detail: string) {
    super(`theme_tree_unreadable: ${detail}`);
    this.name = "ThemeTreeRefusal";
  }
}

async function entries(client: GitHubReader, sha: string) {
  const { body } = await client.get(`/git/trees/${sha}`);
  const b = body as { tree?: unknown; truncated?: unknown } | null;
  if (b?.truncated === true || !Array.isArray(b?.tree)) throw new ThemeTreeRefusal("listing");
  return (b.tree as unknown[]).map((raw) => {
    const e = raw as { path?: unknown; type?: unknown; sha?: unknown } | null;
    if (typeof e?.path !== "string" || typeof e.sha !== "string" || !SHA1_RE.test(e.sha))
      throw new ThemeTreeRefusal("entry");
    return { path: e.path, type: e.type, sha: e.sha };
  });
}

/** Whether `commit` has anything (a directory or a file) at the theme's path. */
export async function themeInTree(
  client: GitHubReader,
  commit: string,
  slug: string,
): Promise<boolean> {
  let sha = (await client.commit(commit)).tree;
  for (const name of THEMES_DIR) {
    const dir = (await entries(client, sha)).find((e) => e.path === name && e.type === "tree");
    if (dir === undefined) throw new ThemeTreeRefusal(`no ${name}`);
    sha = dir.sha;
  }
  return (await entries(client, sha)).some((e) => e.path === slug);
}
