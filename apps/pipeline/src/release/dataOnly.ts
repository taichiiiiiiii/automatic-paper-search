/**
 * #603 (#570 PR-C, user decision D1 2026-12-02): the data-only fast path.
 *
 * A release is "data-only" when everything that differs between the last
 * known-good production release (the newest success deployment recorded in
 * the `cloudflare-pages-production` environment by `gh-record`) and the
 * promoted commit is theme data:
 *
 *   data/published/themes/<slug>/**            (new themes included)
 *   data/published/themes/themes-manifest.json
 *   data/published/themes/_quality.json
 *   data/published/lineage-quality-v1.json
 *
 * Any other path (apps/, packages/, .github/, schemas/, data/config/,
 * pnpm-lock.yaml, the search index, ...) means the old, fully validated
 * path. The code, the schemas and the dependencies of such a release are
 * byte-identical to a release that already passed the full validation, so
 * only the data has to be checked before it is published; the full suite
 * runs after the deploy (PUB-70..72 in docs/migration/safety-contracts.md).
 *
 * Every failure to establish the base (no record, API error, not an
 * ancestor) is "not data-only" (fail-closed).
 */

import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const SLUG = "[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?";
const THEME_DIR_FILE_RE = new RegExp(`^data/published/themes/${SLUG}/[A-Za-z0-9._-]+$`);
export const DATA_ONLY_EXACT_PATHS: readonly string[] = [
  "data/published/themes/themes-manifest.json",
  "data/published/themes/_quality.json",
  "data/published/lineage-quality-v1.json",
];
const SHA_RE = /^[0-9a-f]{40}$/;

/** True when `path` (repo-relative, POSIX) may change in a data-only release. */
export function isDataOnlyPath(path: string): boolean {
  return DATA_ONLY_EXACT_PATHS.includes(path) || THEME_DIR_FILE_RE.test(path);
}

export interface DataOnlyVerdict {
  dataOnly: boolean;
  /** Paths outside the data-only set (at most 20, for the log). */
  offending: string[];
  changed: string[];
}

/** Classify a `git diff --name-only` list. An empty list is not data-only. */
export function classifyDataOnly(paths: readonly string[]): DataOnlyVerdict {
  const changed = paths.map((p) => p.trim()).filter((p) => p !== "");
  const offending = changed.filter((p) => !isDataOnlyPath(p));
  return {
    dataOnly: changed.length > 0 && offending.length === 0,
    offending: offending.slice(0, 20),
    changed,
  };
}

/** Theme slugs whose directory the change touches. */
export function changedThemeSlugs(paths: readonly string[]): string[] {
  const slugs = new Set<string>();
  for (const p of paths) {
    if (!THEME_DIR_FILE_RE.test(p)) continue;
    const slug = p.split("/")[3];
    if (slug) slugs.add(slug);
  }
  return [...slugs].sort();
}

/** The test packages, in the order `pnpm -r` lists them. */
export const DATA_ONLY_TEST_PACKAGES: readonly string[] = [
  "packages/core",
  "apps/api",
  "apps/web",
  "apps/pipeline",
];
const DATA_TEST_RE = /layoutFor\(|data\/published|OUT_DIR|PUBLIC_DIR/;
const SKIP_DIRS = new Set(["system", "workflows", "dataMove", "fixtures", "node_modules"]);

function walkTests(dir: string, base: string, out: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walkTests(full, base, out);
    } else if (e.isFile() && /\.test\.tsx?$/.test(e.name)) {
      out.push(relative(base, full).split(sep).join("/"));
    }
  }
}

/**
 * The tests that read the published data or the built site: every test
 * file under `<package>/test` (not system/workflow/data-move tests) whose
 * source mentions the published layout or the build output. Selected
 * mechanically on the promoted tree, so a new data test is picked up
 * without editing a list.
 */
export function selectDataOnlyTests(tree: string): Array<{ pkg: string; files: string[] }> {
  const result: Array<{ pkg: string; files: string[] }> = [];
  for (const pkg of DATA_ONLY_TEST_PACKAGES) {
    const pkgDir = join(tree, pkg);
    const files: string[] = [];
    walkTests(join(pkgDir, "test"), pkgDir, files);
    const picked = files
      .filter((f) => DATA_TEST_RE.test(readFileSync(join(pkgDir, f), "utf-8")))
      .sort();
    if (picked.length > 0) result.push({ pkg, files: picked });
  }
  return result;
}

export interface KnownGoodDeps {
  token: string;
  repository: string;
  fetchImpl: (
    url: string,
    init: { headers: Record<string, string> },
  ) => Promise<{ status: number; json(): Promise<unknown> }>;
}

/**
 * The source SHA of the newest success deployment in
 * `cloudflare-pages-production` (what `gh-record` writes), or null.
 */
export async function latestKnownGoodSha(deps: KnownGoodDeps): Promise<string | null> {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${deps.token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const api = `https://api.github.com/repos/${deps.repository}`;
  const listed = await deps.fetchImpl(
    `${api}/deployments?environment=cloudflare-pages-production&per_page=10`,
    { headers },
  );
  if (listed.status !== 200) return null;
  const deployments = await listed.json();
  if (!Array.isArray(deployments)) return null;
  for (const d of deployments as Array<Record<string, unknown>>) {
    const id = d.id;
    if (typeof id !== "number") continue;
    const st = await deps.fetchImpl(`${api}/deployments/${id}/statuses?per_page=1`, { headers });
    if (st.status !== 200) return null;
    const statuses = await st.json();
    const state = Array.isArray(statuses) ? (statuses[0] as { state?: unknown })?.state : null;
    if (state !== "success") continue;
    const payload = d.payload as { source_sha?: unknown } | undefined;
    const sha = typeof payload?.source_sha === "string" ? payload.source_sha : d.sha;
    return typeof sha === "string" && SHA_RE.test(sha) ? sha : null;
  }
  return null;
}
