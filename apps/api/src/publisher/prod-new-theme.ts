/**
 * #1073 (design 57 §19.8.1, D-57-41): the first prod publishes are limited to
 * themes develop does not have yet. An existing theme has bytes to go back
 * to, and nothing can restore a single one yet (#1070); a new one is taken
 * down by a human PR.
 *
 * "Has" (the #1075 review): anything at the theme's path, or a row of
 * `themes-manifest.json`. Another name of such a theme is refused too:
 *  - the names one entry of the pipeline's alias file (`theme_aliases.json`,
 *    the repo's one source of theme aliases) puts together;
 *  - the same name written together or in the plural (`flashattention`,
 *    `diffusion-model`).
 * The alias file lists search words, not every short name (it has no NeRF,
 * LoRA or RLHF), so the operator still compares the name with the published
 * themes by eye (runbook); the dry run lists them.
 *
 * #1108 (design 57 §19.9.10): a theme on the block list
 * (`theme_suppressions.json`), or another name of one, is refused as well.
 *
 * Read from GitHub's git objects, never from the Container's word (V's
 * manifest or theme sizes). Fails closed: a listing or a file that is
 * truncated, malformed or missing refuses instead of answering "not there",
 * and an API error propagates.
 */

import { SLUG_RE } from "@paperpilot/core/slug";
import {
  manifestThemeSlugs,
  parseThemeSuppressions,
  sameThemeSlugs,
  ThemeNamesError,
  themeAliasGroups,
  themeSpelling,
  themeSuppression,
} from "@paperpilot/core/theme-names";
import type { GitHubReader } from "./commit-client.js";
import { together } from "./reads.js";
import { githubBlobBytes } from "./replay-verdict.js";

const MANIFEST = "themes-manifest.json";
const ALIASES = "theme_aliases.json";
const SUPPRESSIONS = "theme_suppressions.json";
const QUALITY = "lineage-quality-v1.json";
const SHA1_RE = /^[0-9a-f]{40}$/;

export class ThemeTreeRefusal extends Error {
  readonly code = "theme_tree_unreadable";
  constructor(readonly detail: string) {
    super(`theme_tree_unreadable: ${detail}`);
    this.name = "ThemeTreeRefusal";
  }
}

interface Entry {
  path: string;
  type: unknown;
  sha: string;
}

async function entries(client: GitHubReader, sha: string): Promise<Entry[]> {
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

function shaOf(list: readonly Entry[], name: string, type: "tree" | "blob"): string {
  const e = list.find((x) => x.path === name && x.type === type);
  if (e === undefined) throw new ThemeTreeRefusal(`no ${name}`);
  return e.sha;
}

async function jsonFile(
  client: GitHubReader,
  list: readonly Entry[],
  name: string,
): Promise<unknown> {
  const bytes = await githubBlobBytes(client, shaOf(list, name, "blob"));
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw new ThemeTreeRefusal(name);
  }
}

/** Runs a shared parser; its refusal becomes this module's, naming the file only. */
function inShape<T>(name: string, parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    if (err instanceof ThemeNamesError) throw new ThemeTreeRefusal(name);
    throw err;
  }
}

export interface ThemeLook {
  /** Every theme the commit has (by path or by manifest row), sorted. */
  themes: string[];
  /** Why the slug may not be published there (`detail`: the theme it is, or the block list's file), or null. */
  problem: {
    code: "theme_not_new" | "theme_suppressed" | "theme_alias_published";
    detail: string;
  } | null;
}

/** Whether `slug` is a new theme at `commit`. */
export async function lookForTheme(
  client: GitHubReader,
  commit: string,
  slug: string,
): Promise<ThemeLook> {
  const root = await entries(client, (await client.commit(commit)).tree);
  const data = await entries(client, shaOf(root, "data", "tree"));
  const [dir, config] = await together(
    async () => {
      const published = await entries(client, shaOf(data, "published", "tree"));
      return entries(client, shaOf(published, "themes", "tree"));
    },
    async () => entries(client, shaOf(data, "config", "tree")),
  );
  // Anything at the path counts: a directory or a file.
  const paths = dir.map((e) => e.path).filter((p) => SLUG_RE.test(p));
  const [listed, { aliasFile, aliases }, suppressed] = await together(
    async () => {
      const manifest = await jsonFile(client, dir, MANIFEST);
      return inShape(MANIFEST, () => manifestThemeSlugs(manifest));
    },
    async () => {
      const aliasFile = await jsonFile(client, config, ALIASES);
      return { aliasFile, aliases: inShape(ALIASES, () => themeAliasGroups(aliasFile)) };
    },
    async () => {
      const blockList = await jsonFile(client, config, SUPPRESSIONS);
      return inShape(SUPPRESSIONS, () => parseThemeSuppressions(blockList));
    },
  );

  const themes = [...new Set([...paths, ...listed])].sort();
  if (themes.includes(slug)) return { themes, problem: { code: "theme_not_new", detail: slug } };
  if ((await themeSuppression(slug, suppressed, () => aliasFile)) !== null)
    return { themes, problem: { code: "theme_suppressed", detail: SUPPRESSIONS } };
  const names = new Set(sameThemeSlugs(slug, aliases).map(themeSpelling));
  const other = themes.find((t) => names.has(themeSpelling(t)));
  return {
    themes,
    problem: other === undefined ? null : { code: "theme_alias_published", detail: other },
  };
}

export interface DevelopTheme {
  /** Path -> blob id: the theme's `lineage.json` and the three shared files, where there. */
  blobs: Record<string, string>;
  /** `themes-manifest.json` has the theme's row. */
  listed: boolean;
  /** The commit's own block list has the theme, or another name of it. */
  suppressed: boolean;
}

/**
 * #1171: what the quality table (a blob of `lineage-quality-v1.json`) lets a page
 * do with the theme, as one comparable text; null without exactly one row. Hiding
 * a theme by the policy (docs/policy/takedown.md) changes this table only.
 */
export async function themeQualityAt(
  client: GitHubReader,
  blob: string,
  slug: string,
): Promise<string | null> {
  const bytes = await githubBlobBytes(client, blob);
  let rows: unknown;
  try {
    rows = (JSON.parse(new TextDecoder().decode(bytes)) as { collections?: unknown }).collections;
  } catch {
    throw new ThemeTreeRefusal(QUALITY);
  }
  if (!Array.isArray(rows)) throw new ThemeTreeRefusal(QUALITY);
  const own = (rows as (Record<string, unknown> | null)[]).filter(
    (r) => r?.kind === "theme" && r.slug === slug && r.path === `themes/${slug}/lineage.json`,
  );
  const [row] = own;
  if (row == null || own.length !== 1) return null;
  const { availability, publication_tier, input_sha256 } = row;
  return JSON.stringify([availability, publication_tier, input_sha256]);
}

/**
 * #1158 (design 57 §19.10.4): a published theme as `commit` has it. Not
 * {@link lookForTheme}, which answers `theme_not_new` before it looks at the
 * block list. The same rules: what is truncated or malformed throws.
 */
export async function themeAtCommit(
  client: GitHubReader,
  commit: string,
  slug: string,
): Promise<DevelopTheme> {
  const root = await entries(client, (await client.commit(commit)).tree);
  const data = await entries(client, shaOf(root, "data", "tree"));
  const [published, config] = await together(
    () => entries(client, shaOf(data, "published", "tree")),
    () => entries(client, shaOf(data, "config", "tree")),
  );
  const themes = await entries(client, shaOf(published, "themes", "tree"));
  const own = themes.find((e) => e.path === slug && e.type === "tree");
  const [files, listed, suppressed] = await together(
    async () => (own === undefined ? [] : entries(client, own.sha)),
    async () => {
      const manifest = await jsonFile(client, themes, MANIFEST);
      return inShape(MANIFEST, () => manifestThemeSlugs(manifest)).includes(slug);
    },
    async () => {
      const blockList = await jsonFile(client, config, SUPPRESSIONS);
      const hashes = inShape(SUPPRESSIONS, () => parseThemeSuppressions(blockList));
      return (
        (await themeSuppression(slug, hashes, () => jsonFile(client, config, ALIASES))) !== null
      );
    },
  );
  const blobs: Record<string, string> = {};
  const add = (dir: string, list: readonly Entry[], names: readonly string[]) => {
    for (const e of list)
      if (e.type === "blob" && names.includes(e.path)) blobs[dir + e.path] = e.sha;
  };
  add("data/published/", published, [QUALITY]);
  add("data/published/themes/", themes, [MANIFEST, "_quality.json"]);
  add(`data/published/themes/${slug}/`, files, ["lineage.json"]);
  return { blobs, listed, suppressed };
}
