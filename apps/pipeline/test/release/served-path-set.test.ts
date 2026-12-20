/**
 * Design 57 §3.1 (#784, stage 3 PR1): the served-path set P has exactly ONE
 * definition, `@paperpilot/core/served-paths`. Everything that needs P --
 * today the data-only fast path (PUB-70), later the Pages Function
 * `_routes.json` `include` (PR7), the Publisher commit allow-list (PR6) and
 * the release manifest `files` (PR2/PR4) -- must import it, never restate
 * it. When those consumers land, add a case below that builds each one and
 * compares it with P (the three-way equality of §3.1). The Publisher commit
 * allow-list (#799) is compared with P over every tracked file in
 * apps/api/test/publisher/commit-client.test.ts (it lives in the Worker
 * package, whose sources this package does not compile).
 * The Pages Function
 * `_routes.json` include (#800) is built by `servedRouteIncludes` in the
 * definition module and checked below; the Function itself answers only
 * `servedRepoPathForUrl` paths (apps/api/test/pages-function).
 */
import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  SERVED_FILE_MODE,
  SERVED_MAX_FILE_BYTES,
  SERVED_REPO_PREFIX,
  servedRepoPathForUrl,
  servedRouteIncludes,
  servedThemeSlug,
  servedUrlPath,
} from "@paperpilot/core/served-paths";
import { describe, expect, it } from "vitest";
import {
  changedThemeSlugs,
  DATA_ONLY_EXACT_PATHS,
  DATA_ONLY_MAX_FILE_BYTES,
  isDataOnlyPath,
} from "../../src/release/dataOnly.js";

const ROOT = getRepoRoot();
const DEFINITION = "packages/core/src/served-paths/index.ts";

describe("P: membership (design 57 §3.1)", () => {
  it("contains theme JSON files, theme feeds and the three shared projections", () => {
    for (const p of [
      "data/published/themes/prompt-tuning/lineage.json",
      "data/published/themes/x1/code-links.json",
      "data/published/themes/brand-new-field/feed.xml",
      "data/published/themes/themes-manifest.json",
      "data/published/themes/_quality.json",
      "data/published/lineage-quality-v1.json",
    ]) {
      expect(isServedRepoPath(p), p).toBe(true);
    }
  });

  it("excludes conference data, indexes, config, state, code and odd theme paths", () => {
    for (const p of [
      "data/published/cvpr-2026/papers.json",
      "data/published/cvpr-2026/lineage.json",
      "data/published/search-index-v2.json",
      "data/published/paper-details-v1/abc.json",
      "data/config/lineage-audit-fixtures-v1.json",
      "data/state/lineage-cache/x.json",
      "apps/web/app/page.tsx",
      "data/published/themes/Bad_Slug/lineage.json",
      "data/published/themes/x/sub/lineage.json",
      "data/published/themes/x/notes.md",
      "data/published/themes/x/.hidden.json",
      "data/published/themes/../lineage-quality-v1.json",
      "themes/x/lineage.json",
    ]) {
      expect(isServedRepoPath(p), p).toBe(false);
    }
  });

  it("pins the file constraints (mode 100644, 20 MiB)", () => {
    expect(SERVED_FILE_MODE).toBe("100644");
    expect(SERVED_MAX_FILE_BYTES).toBe(20 * 1024 * 1024);
    expect(Object.isFrozen(SERVED_EXACT_PATHS)).toBe(true);
  });

  it("maps repo paths to URL paths by dropping data/published/ (copy-data.ts) and back", () => {
    expect(SERVED_REPO_PREFIX).toBe("data/published/");
    expect(servedUrlPath("data/published/themes/x/lineage.json")).toBe("themes/x/lineage.json");
    expect(servedUrlPath("data/published/lineage-quality-v1.json")).toBe("lineage-quality-v1.json");
    expect(servedUrlPath("data/published/cvpr-2026/papers.json")).toBeNull();
    expect(servedRepoPathForUrl("/themes/x/feed.xml")).toBe("data/published/themes/x/feed.xml");
    expect(servedRepoPathForUrl("themes/_quality.json")).toBe(
      "data/published/themes/_quality.json",
    );
    for (const u of ["/cvpr-2026/papers.json", "/themes/../x.json", "/themes/x/a/b.json", "/"]) {
      expect(servedRepoPathForUrl(u), u).toBeNull();
    }
    for (const p of [...SERVED_EXACT_PATHS, "data/published/themes/abc/lineage.json"]) {
      const url = servedUrlPath(p);
      expect(url, p).not.toBeNull();
      expect(servedRepoPathForUrl(`/${url}`)).toBe(p);
    }
  });

  it("reads the slug of theme-directory files only", () => {
    expect(servedThemeSlug("data/published/themes/abc-1/lineage.json")).toBe("abc-1");
    expect(servedThemeSlug("data/published/themes/_quality.json")).toBeNull();
    expect(servedThemeSlug("data/published/themes/themes-manifest.json")).toBeNull();
    expect(servedThemeSlug("data/published/cvpr-2026/lineage.json")).toBeNull();
  });
});

describe("P: the Pages Function routes (#800)", () => {
  /** Pages route globs: `*` matches any characters, `/` included. */
  const matches = (rule: string, url: string) =>
    new RegExp(
      `^${rule
        .split("*")
        .map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`,
    ).test(url);

  it("the include covers every served URL (a superset: the Function filters by P)", () => {
    const include = servedRouteIncludes();
    expect(include).toEqual(["/themes/*", "/lineage-quality-v1.json"]);
    const urls = [
      ...SERVED_EXACT_PATHS,
      "data/published/themes/abc/lineage.json",
      "data/published/themes/abc/feed.xml",
    ].map((p) => `/${servedUrlPath(p)}`);
    for (const url of urls)
      expect(
        include.some((r) => matches(r, url)),
        url,
      ).toBe(true);
    for (const url of ["/cvpr-2026/papers.json", "/search-index-v2.json", "/conferences.json"]) {
      expect(
        include.some((r) => matches(r, url)),
        url,
      ).toBe(false);
    }
  });
});

describe("P: one definition, used everywhere", () => {
  it("the data-only set (PUB-70) IS P: same function, same constants", () => {
    expect(isDataOnlyPath).toBe(isServedRepoPath);
    expect(DATA_ONLY_EXACT_PATHS).toBe(SERVED_EXACT_PATHS);
    expect(DATA_ONLY_MAX_FILE_BYTES).toBe(SERVED_MAX_FILE_BYTES);
    expect(
      changedThemeSlugs([
        "data/published/themes/b/lineage.json",
        "data/published/themes/a/feed.xml",
        "data/published/themes/_quality.json",
        "data/published/cvpr-2026/lineage.json",
      ]),
    ).toEqual(["a", "b"]);
  });

  /**
   * A source text restates P when it spells the theme-directory pattern
   * as a regular expression (`data/published/themes` and an escaped
   * `feed\\.xml` on one line) or lists all three shared projections as
   * string literals. Paths in comments and shell globs (the feed writer,
   * theme-feeds.yml) name files, not the set. URL-side copies (`themes/<slug>/feed.xml`
   * without the repo prefix, e.g. copy-data.ts's copy filter, which copies a
   * superset of P) are not definitions of P.
   */
  const THEME_PATTERN_RE = /data\\?\/published\\?\/themes[^\n]{0,200}feed\\{1,2}\.xml/;
  function restatesP(text: string): boolean {
    if (THEME_PATTERN_RE.test(text)) return true;
    return SERVED_EXACT_PATHS.every((p) => text.includes(`"${p}"`) || text.includes(`'${p}'`));
  }

  it("the detector flags the pre-#784 inline definition and accepts an import", () => {
    const before = [
      "const THEME_DIR_FILE_RE = new RegExp(",
      "  `^data/published/themes/${SLUG}/(?:[A-Za-z0-9][A-Za-z0-9._-]*\\\\.json|feed\\\\.xml)$`,",
      ");",
    ].join("\n");
    expect(restatesP(before)).toBe(true);
    expect(restatesP(`const RE = /^data\\/published\\/themes\\/[a-z]+\\/feed\\.xml$/;`)).toBe(true);
    expect(restatesP(SERVED_EXACT_PATHS.map((p) => `"${p}",`).join("\n"))).toBe(true);
    expect(restatesP(`import { isServedRepoPath } from "@paperpilot/core/served-paths";`)).toBe(
      false,
    );
    expect(restatesP(" *   data/published/themes/<slug>/feed.xml   (Atom 1.0)")).toBe(false);
  });

  /**
   * Copies GitHub needs as literals (a workflow cannot import the module),
   * each pinned to `isServedRepoPath` over every tracked file by its own
   * test: tests.yml's push `paths-ignore` (design 57 D-57-6, #788) in
   * test/workflows/d57-stage3-pr3a.test.ts.
   */
  const PINNED_COPIES: readonly string[] = [".github/workflows/tests.yml"];

  /**
   * A heuristic, not a proof: it catches the two ways P has been restated
   * before (a theme-directory regex, a list of the three projections), not
   * every conceivable spelling. #782 review: it scans every app and package
   * (sources, scripts, functions, configs and `.json`), not a hand-picked
   * list of roots, so a new app or directory is covered without editing it.
   * Tests, fixtures, build output and dependencies are not definitions.
   */
  const SKIP_DIRS = new Set([
    "node_modules",
    "test",
    "tests",
    "e2e",
    "fixtures",
    "out",
    ".next",
    ".wrangler",
    "dist",
    "coverage",
  ]);

  it("no source file outside the definition restates P", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name)) walk(full);
        } else if (/\.(?:ts|tsx|mts|js|mjs|ya?ml|json)$/.test(e.name)) {
          files.push(relative(ROOT, full).split(sep).join("/"));
        }
      }
    };
    for (const group of ["apps", "packages"]) {
      for (const e of readdirSync(join(ROOT, group), { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(ROOT, group, e.name));
      }
    }
    walk(join(ROOT, ".github/workflows"));
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain(DEFINITION);
    expect(files.some((f) => f.endsWith(".json"))).toBe(true);
    for (const dir of [
      "apps/api/src/",
      "apps/web/app/",
      "apps/pipeline/src/",
      "packages/core/src/",
    ]) {
      expect(
        files.some((f) => f.startsWith(dir)),
        dir,
      ).toBe(true);
    }
    const offenders = files
      .filter((f) => f !== DEFINITION && !PINNED_COPIES.includes(f))
      .filter((f) => restatesP(readFileSync(join(ROOT, f), "utf-8")));
    expect(offenders).toEqual([]);
  });
});
