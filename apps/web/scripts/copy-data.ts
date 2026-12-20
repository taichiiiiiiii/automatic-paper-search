#!/usr/bin/env -S npx tsx
/**
 * Prebuild step: copies the published JSON data files from `layout.published`
 * (legacy `docs/`, still the data's source of truth pre-P5 -- design doc
 * §7.3; p5 `data/published`, once the A9 data-move commit flips
 * `LAYOUT_MODE`) into apps/web/public/, so pages can fetch them at runtime
 * from the same paths as today (e.g. /cvpr-2026/papers.json,
 * /conferences.json).
 *
 * `layout.published` is READ-ONLY from apps/web's perspective: this script
 * only ever reads under it and only ever writes under apps/web/public/.
 * public/ is gitignored (apps/web/.gitignore) -- its contents are build
 * artifacts this script regenerates, not something to commit.
 *
 * Only *.json files (and the per-theme Atom feeds `themes/<slug>/feed.xml`) are copied, plus a short list of head-metadata assets
 * (favicon/OG image -- see HEAD_ASSET_FILES), read from `layout.headAssets`
 * (legacy `docs/assets`; p5 `apps/web/static/assets`, since the A9 data
 * move relocates just those three tracked files there -- `public/` itself
 * is wiped and regenerated on every build, so it cannot hold a tracked
 * source file in p5 mode either). Everything else the current site
 * contains -- *.html, the rest of `docs/assets/**` (css/js),
 * `docs/design/**`, `docs/research/**`, `docs/migration/**`, and any
 * `*_IMPLEMENTER.md` -- is excluded (design doc §4.3 "公開対象":
 * design/research/implementer/migration-planning docs are never
 * published, and this app only needs the JSON a page fetches plus those
 * few head assets).
 *
 * `public/` is wiped and recreated on every run before copying (not
 * merely overwritten): it is a pure build artifact (see the gitignore
 * note above), so a file removed from -- or renamed in -- the source
 * since the last run must not linger here as stale, no-longer-published
 * data.
 */
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { layoutFor } from "@paperpilot/core/layout";
import { servedRepoPathForUrl } from "@paperpilot/core/served-paths";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
// apps/web/scripts -> repo root (3 levels up).
const REPO_ROOT = resolve(SCRIPT_DIR, "..", "..", "..");
const LAYOUT = layoutFor(REPO_ROOT);
const DOCS_DIR = LAYOUT.published;
const PUBLIC_DIR = join(SCRIPT_DIR, "..", "public");

const EXCLUDED_TOP_LEVEL_DIRS = new Set(["design", "research", "migration"]);

/** Non-JSON `docs/assets/` files pages' head metadata reference
 * (apps/web/lib/metadata.ts, apps/web/app/layout.tsx): the favicon and
 * the site-wide Open Graph / Twitter Card image, at the same
 * `/assets/<name>` path the current docs/ site serves them from. */
const HEAD_ASSET_FILES = ["favicon.svg", "favicon-32.png", "og-image.png"];

/** R4-3 (design 48 P1-1): the per-theme Atom feed
 * (`themes/<slug>/feed.xml`) is the one non-JSON data file the site
 * serves. Only that exact shape is copied: the served-path set P's (design
 * 57 §3.1, 64-char theme slugs like every slug generator; this used to
 * allow 80, so the static site and the stage-3 Function could disagree on
 * a 65–80-char slug, #800). */
function isThemeFeed(relPath: string): boolean {
  return relPath.endsWith("/feed.xml") && servedRepoPathForUrl(relPath) !== null;
}

/** Decides whether one docs/-relative path (POSIX-style, e.g.
 * "cvpr-2026/papers.json") should be copied into public/. */
function shouldCopy(relPath: string): boolean {
  const segments = relPath.split("/");
  const topLevelDir = segments.length > 1 ? segments[0] : undefined;
  if (topLevelDir !== undefined && EXCLUDED_TOP_LEVEL_DIRS.has(topLevelDir)) {
    return false;
  }
  const basename = segments[segments.length - 1] ?? "";
  if (basename.endsWith("_IMPLEMENTER.md")) {
    return false;
  }
  if (isThemeFeed(relPath)) return true;
  return basename.endsWith(".json");
}

async function listFiles(dir: string, base: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(full, base)));
    } else if (entry.isFile()) {
      // Normalize to "/" so shouldCopy's split("/") is platform-independent.
      files.push(relative(base, full).split(sep).join("/"));
    }
  }
  return files;
}

async function main(): Promise<void> {
  // Clean dir first (see the doc comment above): a stale file from a
  // removed/renamed docs/ entry must not survive into this run's public/.
  await rm(PUBLIC_DIR, { recursive: true, force: true });
  await mkdir(PUBLIC_DIR, { recursive: true });

  const allFiles = await listFiles(DOCS_DIR, DOCS_DIR);
  const toCopy = allFiles.filter(shouldCopy);
  for (const rel of toCopy) {
    const src = join(DOCS_DIR, rel);
    const dest = join(PUBLIC_DIR, rel);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(src, dest);
  }

  for (const name of HEAD_ASSET_FILES) {
    const src = join(LAYOUT.headAssets, name);
    const dest = join(PUBLIC_DIR, "assets", name);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(src, dest);
  }

  console.log(
    `copy-data: copied ${toCopy.length} JSON file(s) + ${HEAD_ASSET_FILES.length} head asset(s) from ${DOCS_DIR} to ${PUBLIC_DIR}`,
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
