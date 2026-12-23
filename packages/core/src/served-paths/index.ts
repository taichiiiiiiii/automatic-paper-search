/**
 * The served-path set P (design 57 §3.1, #784): the ONE definition of the
 * repo paths whose bytes the theme publication serves.
 *
 *   data/published/themes/<slug>/<name>.json   (new themes included)
 *   data/published/themes/<slug>/feed.xml
 *   data/published/themes/themes-manifest.json
 *   data/published/themes/_quality.json
 *   data/published/lineage-quality-v1.json
 *
 * Each such file must also be a regular non-executable git blob (mode
 * 100644) of at most {@link SERVED_MAX_FILE_BYTES}. The URL of a served
 * path is the repo path without the `data/published/` prefix (the same
 * mapping as `apps/web/scripts/copy-data.ts`).
 *
 * Today the data-only fast path (PUB-70, `apps/pipeline/src/release/
 * dataOnly.ts` `isDataOnlyPath`) is exactly this predicate. The stage-3
 * consumers -- the Pages Function `_routes.json` `include`, the Publisher
 * commit allow-list and the release manifest `files` -- must be built from
 * this module too; `apps/pipeline/test/release/served-path-set.test.ts`
 * fails when another source file defines the set again.
 *
 * Pure string logic (no `node:*`), safe for the browser/Worker subpath
 * export `@paperpilot/core/served-paths`.
 */

/** Repo prefix of every served path; stripped to form the URL path. */
export const SERVED_REPO_PREFIX = "data/published/";

/** Theme slug shape of a served theme directory. */
const SERVED_SLUG = "[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?";

/** A file directly inside a theme directory: `*.json` side files and the Atom feed. */
const SERVED_THEME_FILE_RE = new RegExp(
  `^data/published/themes/(${SERVED_SLUG})/(?:[A-Za-z0-9][A-Za-z0-9._-]*\\.json|feed\\.xml)$`,
);

/** The shared theme projections outside the theme directories. */
export const SERVED_EXACT_PATHS: readonly string[] = Object.freeze([
  "data/published/themes/themes-manifest.json",
  "data/published/themes/_quality.json",
  "data/published/lineage-quality-v1.json",
]);

/** Per-file size cap of a served file (the largest theme file is far below). */
export const SERVED_MAX_FILE_BYTES = 20 * 1024 * 1024;

/** The only git mode a served file may have (no symlink/gitlink/executable). */
export const SERVED_FILE_MODE = "100644";

/** True when `path` (repo-relative, POSIX) belongs to the served-path set P. */
export function isServedRepoPath(path: string): boolean {
  return SERVED_EXACT_PATHS.includes(path) || SERVED_THEME_FILE_RE.test(path);
}

/** The theme slug of a served theme-directory file, or null (shared projections included). */
export function servedThemeSlug(path: string): string | null {
  const m = SERVED_THEME_FILE_RE.exec(path);
  return m?.[1] ?? null;
}

/** The site URL path (no leading slash) of a served repo path, or null when the path is not in P. */
export function servedUrlPath(repoPath: string): string | null {
  return isServedRepoPath(repoPath) ? repoPath.slice(SERVED_REPO_PREFIX.length) : null;
}

/** The repo path of a site URL path (with or without a leading slash), or null when it is not in P. */
export function servedRepoPathForUrl(urlPath: string): string | null {
  const rel = urlPath.startsWith("/") ? urlPath.slice(1) : urlPath;
  const repoPath = `${SERVED_REPO_PREFIX}${rel}`;
  return isServedRepoPath(repoPath) ? repoPath : null;
}

/** URL directory of every served theme file and of the two theme projections. */
const SERVED_THEMES_URL_DIR = "/themes/";

/**
 * The Pages Function `_routes.json` `include` built from P (design 57 §3.1,
 * design 56 §6.1, #800): `/themes/*` for every theme-directory file and the
 * projections under it, plus the exact URL of each projection outside it.
 * A superset of P's URLs (Pages globs cannot express the slug shape): the
 * Function answers only paths for which `servedRepoPathForUrl` is non-null
 * and hands every other matched request to the static assets.
 */
export function servedRouteIncludes(): string[] {
  const out = [`${SERVED_THEMES_URL_DIR}*`];
  for (const p of SERVED_EXACT_PATHS) {
    const url = `/${p.slice(SERVED_REPO_PREFIX.length)}`;
    if (!url.startsWith(SERVED_THEMES_URL_DIR)) out.push(url);
  }
  return out;
}

/**
 * #884 (design 57 §12 PR8c): the text whose sha256 binds a gate verdict to
 * the bytes a release serves (`files_sha256` of the verdict, compared by the
 * Publisher DO with the release manifest's `files` at `prepare_commit`).
 * One line per served path, sorted by path (UTF-16 code unit order, plain
 * `Array.prototype.sort`): `<sha256 hex> <path>\n`. Paths and sha256 values
 * are taken as given; the callers check their shape.
 *
 * Pure (no hashing here): the gate hashes it with `node:crypto`, the Worker
 * with `crypto.subtle`, so both sides agree on the same bytes.
 */
export function servedFilesDigestText(files: Readonly<Record<string, string>>): string {
  return Object.keys(files)
    .sort()
    .map((path) => `${files[path]} ${path}\n`)
    .join("");
}
