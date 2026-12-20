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
 * Every changed path must also be a regular non-executable file (git mode
 * 100644: no symlink 120000, gitlink 160000 or executable 100755) of at most
 * {@link DATA_ONLY_MAX_FILE_BYTES}, and a theme directory may only hold
 * `*.json` files and `feed.xml`.
 *
 * Every failure to establish the base (no record, API error, not an
 * ancestor) is "not data-only" (fail-closed).
 */

import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  SERVED_FILE_MODE,
  SERVED_MAX_FILE_BYTES,
  servedThemeSlug,
} from "@paperpilot/core/served-paths";

// The served-path set P (design 57 §3.1) has exactly one definition, in
// `@paperpilot/core/served-paths`; the data-only set IS that set
// (served-path-set.test.ts pins it).
/** Per-file size cap of a data-only change (the largest theme file is far below). */
export const DATA_ONLY_MAX_FILE_BYTES = SERVED_MAX_FILE_BYTES;
const REGULAR_FILE_MODE = SERVED_FILE_MODE;
const ABSENT_MODE = "000000";
export const DATA_ONLY_EXACT_PATHS: readonly string[] = SERVED_EXACT_PATHS;
const SHA_RE = /^[0-9a-f]{40}$/;

/** True when `path` (repo-relative, POSIX) may change in a data-only release. */
export const isDataOnlyPath: (path: string) => boolean = isServedRepoPath;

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

/** One line of `git diff --raw --no-abbrev --no-renames`. */
export interface RawDiffEntry {
  srcMode: string;
  dstMode: string;
  dstBlob: string;
  status: string;
  path: string;
}

const RAW_LINE_RE = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])[0-9]*\t(.+)$/;

/** Parse `git diff --raw --no-abbrev --no-renames` output; null when any line does not parse. */
export function parseRawDiff(text: string): RawDiffEntry[] | null {
  const out: RawDiffEntry[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const m = RAW_LINE_RE.exec(line);
    if (!m) return null;
    out.push({
      srcMode: m[1] as string,
      dstMode: m[2] as string,
      dstBlob: m[4] as string,
      status: m[5] as string,
      path: m[6] as string,
    });
  }
  return out;
}

/**
 * Classify a raw diff: the path rule of {@link classifyDataOnly}, plus every
 * side of every change must be a regular 100644 file (a deletion has mode
 * 000000 on the new side) and every new blob at most
 * {@link DATA_ONLY_MAX_FILE_BYTES}. `sizeOf` returns the blob size or null
 * when it cannot be read (= not data-only).
 */
export function classifyDataOnlyRaw(
  entries: readonly RawDiffEntry[],
  sizeOf: (blob: string) => number | null,
): DataOnlyVerdict {
  const base = classifyDataOnly(entries.map((e) => e.path));
  const offending = [...base.offending];
  for (const e of entries) {
    const deleted = e.status === "D";
    const srcOk =
      e.srcMode === REGULAR_FILE_MODE || (e.status === "A" && e.srcMode === ABSENT_MODE);
    const dstOk = e.dstMode === REGULAR_FILE_MODE || (deleted && e.dstMode === ABSENT_MODE);
    if (!srcOk || !dstOk) {
      offending.push(`${e.path} (mode ${e.srcMode} -> ${e.dstMode}; only 100644 files)`);
      continue;
    }
    if (!deleted) {
      const size = sizeOf(e.dstBlob);
      if (size === null) offending.push(`${e.path} (size unknown)`);
      else if (size > DATA_ONLY_MAX_FILE_BYTES) {
        offending.push(`${e.path} (${size} bytes > ${DATA_ONLY_MAX_FILE_BYTES})`);
      }
    }
  }
  return {
    dataOnly: base.changed.length > 0 && offending.length === 0,
    offending: offending.slice(0, 20),
    changed: base.changed,
  };
}

/**
 * Run the raw diff with `runGit` (args -> stdout, or null on a non-zero
 * exit) and classify it. `diffArgs` are the revision arguments, e.g.
 * `["--cached", base]` or `[base, "HEAD"]`. Any git failure is not data-only.
 */
export function gitDataOnlyVerdict(
  runGit: (args: string[]) => string | null,
  diffArgs: readonly string[],
): DataOnlyVerdict {
  const raw = runGit(["diff", "--raw", "--no-abbrev", "--no-renames", ...diffArgs]);
  const entries = raw === null ? null : parseRawDiff(raw);
  if (entries === null) return { dataOnly: false, offending: ["(git diff failed)"], changed: [] };
  return classifyDataOnlyRaw(entries, (blob) => {
    const out = runGit(["cat-file", "-s", blob]);
    const n = out === null ? Number.NaN : Number(out.trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  });
}

/** Theme slugs whose directory the change touches. */
export function changedThemeSlugs(paths: readonly string[]): string[] {
  const slugs = new Set<string>();
  for (const p of paths) {
    const slug = servedThemeSlug(p);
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
/** Header tag for a test that reads the built site in a way the patterns below miss. */
export const READS_BUILT_SITE_TAG = "@reads-built-site";
// A test is a data test when it reads the published layout, or the built
// site: apps/web/out or apps/web/public, however the path is spelled
// (`OUT_DIR`, `join(TEST_DIR, "..", "..", "out")`, `resolve(WEB, 'public')`,
// "apps/web/out/...", or the explicit header tag).
// design 57 D-56-13 ★a / PUB-CF-2 (PR5): the two halves of that pattern.
// A test that reads the built site (or says so with the header tag) runs
// before the `pages.yml` deploy; one that only reads the published layout
// runs in the Container gate (G8). Both halves together are exactly the
// data-only selection, so nothing can fall between them.
const PUBLISHED_DATA_PATTERNS: readonly string[] = ["layoutFor\\(", "data/published"];
const BUILT_SITE_PATTERNS: readonly string[] = [
  "OUT_DIR",
  "PUBLIC_DIR",
  "apps/web/(?:out|public)\\b",
  "\\b(?:join|resolve)\\([^)]*[\"'`](?:out|public)[\"'`]",
  READS_BUILT_SITE_TAG,
];
const DATA_TEST_RE = new RegExp([...PUBLISHED_DATA_PATTERNS, ...BUILT_SITE_PATTERNS].join("|"));
const BUILT_SITE_RE = new RegExp(BUILT_SITE_PATTERNS.join("|"));

/** Where a selected data test runs from stage 3 on (null = not a data test). */
export type DataTestPlace = "gate" | "pages-predeploy";

/** design 57 G8 / PUB-CF-2: classify one test file's source. */
export function dataTestPlace(source: string): DataTestPlace | null {
  if (!DATA_TEST_RE.test(source)) return null;
  return BUILT_SITE_RE.test(source) ? "pages-predeploy" : "gate";
}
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
 * source mentions the published layout or the build output (`out/`,
 * `public/`, or the `@reads-built-site` header tag). Selected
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

/**
 * design 57 G8 (PR5): the part of {@link selectDataOnlyTests} the Container
 * gate runs -- the tests that read the published data but not the built
 * site (those need `apps/web/out` and run before the `pages.yml` deploy).
 */
export function selectGateDataTests(tree: string): Array<{ pkg: string; files: string[] }> {
  const result: Array<{ pkg: string; files: string[] }> = [];
  for (const { pkg, files } of selectDataOnlyTests(tree)) {
    const kept = files.filter(
      (f) => dataTestPlace(readFileSync(join(tree, pkg, f), "utf-8")) === "gate",
    );
    if (kept.length > 0) result.push({ pkg, files: kept });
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

/** The only actor that writes release records (`gh-record` with the workflow's GITHUB_TOKEN). */
export const KNOWN_GOOD_CREATOR = "github-actions[bot]";
const KNOWN_GOOD_ENVIRONMENT = "cloudflare-pages-production";
const CF_DEPLOYMENT_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * True when a listed deployment has exactly the shape `gh-record`
 * (`github/deploymentRecord.ts`) writes: created by the Actions bot, in the
 * production environment, `ref`/`sha` = `payload.source_sha`, a Cloudflare
 * deployment id, `release_kind` normal (artifact `cf-pages-<sha>`) or
 * rollback (no artifact, or that same name). Anything else -- a deployment made by a person,
 * another app or token, another environment, a missing field -- is ignored,
 * so a forged record cannot become the data-only base.
 */
export function isRecordedRelease(d: Record<string, unknown>): string | null {
  const creator = d.creator as { login?: unknown } | null | undefined;
  if (creator?.login !== KNOWN_GOOD_CREATOR) return null;
  if (d.environment !== KNOWN_GOOD_ENVIRONMENT) return null;
  if (d.production_environment !== true) return null;
  const payload = d.payload as Record<string, unknown> | null | undefined;
  if (!payload || typeof payload !== "object") return null;
  const sha = payload.source_sha;
  if (typeof sha !== "string" || !SHA_RE.test(sha)) return null;
  if (d.sha !== sha) return null;
  if (typeof payload.cf_deployment_id !== "string") return null;
  if (!CF_DEPLOYMENT_ID_RE.test(payload.cf_deployment_id)) return null;
  const rid = payload.request_id;
  if (rid !== null && (typeof rid !== "string" || !REQUEST_ID_RE.test(rid))) return null;
  if (payload.release_kind === "normal") {
    if (payload.artifact_name !== `cf-pages-${sha}`) return null;
  } else if (payload.release_kind === "rollback") {
    // pages-rollback.yml passes no ARTIFACT_NAME (null); allow the same name if one is set.
    if (payload.artifact_name !== null && payload.artifact_name !== `cf-pages-${sha}`) return null;
  } else {
    return null;
  }
  return sha;
}

/**
 * The source SHA of the newest success deployment in
 * `cloudflare-pages-production` recorded by `gh-record` (see
 * {@link isRecordedRelease}), or null.
 */
export async function latestKnownGoodSha(deps: KnownGoodDeps): Promise<string | null> {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${deps.token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const api = `https://api.github.com/repos/${deps.repository}`;
  const listed = await deps.fetchImpl(
    `${api}/deployments?environment=${KNOWN_GOOD_ENVIRONMENT}&per_page=30`,
    { headers },
  );
  if (listed.status !== 200) return null;
  const deployments = await listed.json();
  if (!Array.isArray(deployments)) return null;
  for (const d of deployments as Array<Record<string, unknown>>) {
    if (!d || typeof d !== "object") continue;
    const id = d.id;
    if (typeof id !== "number") continue;
    const sha = isRecordedRelease(d);
    if (sha === null) continue; // not a release record (forged or foreign)
    const st = await deps.fetchImpl(`${api}/deployments/${id}/statuses?per_page=1`, { headers });
    if (st.status !== 200) return null;
    const statuses = await st.json();
    const latest = Array.isArray(statuses) ? (statuses[0] as Record<string, unknown>) : null;
    if (latest?.state !== "success") continue;
    const by = latest.creator as { login?: unknown } | null | undefined;
    if (by?.login !== KNOWN_GOOD_CREATOR) continue;
    return sha;
  }
  return null;
}
