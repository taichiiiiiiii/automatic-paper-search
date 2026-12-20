/**
 * #570 PR-A (#601): the web build that promote validated is reused by the
 * release instead of being rebuilt.
 *
 * promote builds `apps/web/out` from exactly the tree it validates (the
 * staged tree is hashed before and after validation). {@link writeBuildManifest}
 * stamps that output with the promoted commit and its tree id before the
 * push, and the workflow uploads it as a run artifact.
 *
 * pages-release's `build` job (contents: read, a fresh runner, the exact
 * SHA checked out from git) then runs {@link verifyWebArtifact} before it
 * writes the deployment marker: the stamped tree and commit must equal the
 * checkout's, and every published data file the site serves must be a
 * byte-identical copy of the file in that checkout (both directions: no
 * data file missing, none added or altered). This is the independent part
 * of PUB-40 for the data a reader sees. The code-derived pages (HTML/JS)
 * are covered by `validate local` here and, after the deploy, by the
 * independent rebuild that `full-validation` compares with this artifact
 * ({@link compareRebuild}).
 *
 * The data-file rule mirrors `apps/web/scripts/copy-data.ts` (`shouldCopy`):
 * every `*.json` under the published root (except the excluded top-level
 * docs directories and `*_IMPLEMENTER.md`) plus `themes/<slug>/feed.xml`,
 * and the head assets copied to `assets/`.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { layoutFor } from "@paperpilot/core/layout";
import { servedRepoPathForUrl } from "@paperpilot/core/served-paths";

export const BUILD_MANIFEST_NAME = "_paperpilot-build.json";
export const BUILD_MANIFEST_SCHEMA = "paperpilot-web-build-v1";

const SHA_RE = /^[0-9a-f]{40}$/;
const EXCLUDED_TOP_LEVEL_DIRS = new Set(["design", "research", "migration"]);
/** P's feed shape (64-char slug; was 80, the same as copy-data.ts, #800). */
const isThemeFeed = (relPath: string) =>
  relPath.endsWith("/feed.xml") && servedRepoPathForUrl(relPath) !== null;
export const HEAD_ASSET_FILES = ["favicon.svg", "favicon-32.png", "og-image.png"] as const;

export class WebArtifactError extends Error {}

export interface BuildManifest {
  schema: typeof BUILD_MANIFEST_SCHEMA;
  source_sha: string;
  tree: string;
}

/** Same decision as copy-data.ts's `shouldCopy` (published-root relative, POSIX). */
export function isPublishedDataFile(relPath: string): boolean {
  const segments = relPath.split("/");
  const top = segments.length > 1 ? segments[0] : undefined;
  if (top !== undefined && EXCLUDED_TOP_LEVEL_DIRS.has(top)) return false;
  const base = segments[segments.length - 1] ?? "";
  if (base.endsWith("_IMPLEMENTER.md")) return false;
  if (isThemeFeed(relPath)) return true;
  return base.endsWith(".json");
}

/** A file in the built site that must come from the published data. */
function isServedDataFile(relPath: string): boolean {
  if (relPath.startsWith("_next/")) return false;
  const base = relPath.split("/").pop() ?? "";
  if (base.startsWith("_paperpilot-")) return false;
  return isThemeFeed(relPath) || base.endsWith(".json");
}

function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join("/"));
  }
  return out;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** promote: stamp the validated build with the commit and tree it was built from. */
export function writeBuildManifest(outDir: string, sourceSha: string, tree: string): void {
  if (!SHA_RE.test(sourceSha) || !SHA_RE.test(tree)) {
    throw new WebArtifactError("build manifest needs a 40-hex source sha and tree id");
  }
  const manifest: BuildManifest = { schema: BUILD_MANIFEST_SCHEMA, source_sha: sourceSha, tree };
  writeFileSync(join(outDir, BUILD_MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
}

export interface VerifyWebArtifactOptions {
  /** The downloaded build (apps/web/out of the promoter). */
  outDir: string;
  /** The checkout of the exact source SHA (repo root). */
  repoRoot: string;
  expectedSha: string;
  expectedTree: string;
}

export interface VerifyWebArtifactResult {
  dataFiles: number;
}

/**
 * release/build: refuse the artifact unless it was built from the checked
 * out commit and serves exactly the checkout's published data.
 */
export function verifyWebArtifact(opts: VerifyWebArtifactOptions): VerifyWebArtifactResult {
  const { outDir, repoRoot, expectedSha, expectedTree } = opts;
  if (!SHA_RE.test(expectedSha) || !SHA_RE.test(expectedTree)) {
    throw new WebArtifactError("expected sha and tree must be 40 lowercase hex");
  }
  const manifestPath = join(outDir, BUILD_MANIFEST_NAME);
  if (!existsSync(manifestPath)) {
    throw new WebArtifactError(`${BUILD_MANIFEST_NAME} is missing from the web artifact`);
  }
  let manifest: Partial<BuildManifest>;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Partial<BuildManifest>;
  } catch (e) {
    throw new WebArtifactError(`${BUILD_MANIFEST_NAME} is not JSON: ${String(e)}`);
  }
  if (manifest.schema !== BUILD_MANIFEST_SCHEMA) {
    throw new WebArtifactError(`unexpected build manifest schema ${String(manifest.schema)}`);
  }
  if (manifest.tree !== expectedTree) {
    throw new WebArtifactError(
      `web artifact was built from tree ${String(manifest.tree)}, expected ${expectedTree}`,
    );
  }
  if (manifest.source_sha !== expectedSha) {
    throw new WebArtifactError(
      `web artifact was built for ${String(manifest.source_sha)}, expected ${expectedSha}`,
    );
  }

  const layout = layoutFor(repoRoot);
  const problems: string[] = [];
  const expected = new Map<string, string>();
  for (const rel of listFiles(layout.published)) {
    if (isPublishedDataFile(rel)) expected.set(rel, join(layout.published, rel));
  }
  for (const name of HEAD_ASSET_FILES) {
    expected.set(`assets/${name}`, join(layout.headAssets, name));
  }
  for (const [rel, src] of expected) {
    const built = join(outDir, rel);
    if (!existsSync(built)) problems.push(`missing in artifact: ${rel}`);
    else if (sha256(built) !== sha256(src)) problems.push(`differs from the checkout: ${rel}`);
  }
  for (const rel of listFiles(outDir)) {
    if (isServedDataFile(rel) && !expected.has(rel)) {
      problems.push(`data file not in the checkout: ${rel}`);
    }
  }
  if (problems.length > 0) {
    const shown = problems.slice(0, 20).join("; ");
    throw new WebArtifactError(
      `web artifact does not match the checkout (${problems.length} problem(s)): ${shown}`,
    );
  }
  return { dataFiles: expected.size };
}

/** Removes the promoter's stamp so the deployed bundle has the usual shape. */
export function dropBuildManifest(outDir: string): void {
  rmSync(join(outDir, BUILD_MANIFEST_NAME), { force: true });
}

/** Path set of a build, without the per-build `_next/static/<buildId>/` noise and markers. */
function routeSet(outDir: string): Set<string> {
  const set = new Set<string>();
  for (const rel of listFiles(outDir)) {
    if (rel.startsWith("_next/")) continue;
    if ((rel.split("/").pop() ?? "").startsWith("_paperpilot-")) continue;
    set.add(rel);
  }
  return set;
}

/**
 * full-validation (after the deploy): an independent rebuild from git must
 * produce the same set of pages and files and byte-identical data files
 * as the artifact that was deployed.
 */
export function compareRebuild(deployedDir: string, rebuiltDir: string): string[] {
  const a = routeSet(deployedDir);
  const b = routeSet(rebuiltDir);
  const problems: string[] = [];
  for (const rel of a) if (!b.has(rel)) problems.push(`only in the deployed artifact: ${rel}`);
  for (const rel of b) if (!a.has(rel)) problems.push(`only in the rebuild: ${rel}`);
  for (const rel of a) {
    if (b.has(rel) && isServedDataFile(rel)) {
      if (sha256(join(deployedDir, rel)) !== sha256(join(rebuiltDir, rel))) {
        problems.push(`data differs: ${rel}`);
      }
    }
  }
  return problems;
}
