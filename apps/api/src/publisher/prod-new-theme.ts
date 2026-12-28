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
 * Read from GitHub's git objects, never from the Container's word (V's
 * manifest or theme sizes). Fails closed: a listing or a file that is
 * truncated, malformed or missing refuses instead of answering "not there",
 * and an API error propagates.
 */

import { SLUG_RE, themeSlug } from "@paperpilot/core/slug";
import type { GitHubReader } from "./commit-client.js";
import { githubBlobBytes } from "./replay-verdict.js";

const MANIFEST = "themes-manifest.json";
const ALIASES = "theme_aliases.json";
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

/** The slugs of the manifest's rows. */
function manifestSlugs(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new ThemeTreeRefusal(MANIFEST);
  return raw.map((row) => {
    const slug = (row as { slug?: unknown } | null)?.slug;
    if (typeof slug !== "string" || !SLUG_RE.test(slug)) throw new ThemeTreeRefusal(MANIFEST);
    return slug;
  });
}

/** One spelling for a slug written together, with hyphens or in the plural. */
const spelling = (slug: string): string => slug.replace(/-/g, "").replace(/s$/, "");

/** Each alias entry's names as one group. `_…` keys are notes and topic words, not names. */
function aliasGroups(raw: unknown): string[][] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ThemeTreeRefusal(ALIASES);
  return Object.entries(raw)
    .filter(([key]) => !key.startsWith("_"))
    .map(([key, names]) => {
      if (!Array.isArray(names) || names.some((n) => typeof n !== "string"))
        throw new ThemeTreeRefusal(ALIASES);
      return [key, ...(names as string[])].flatMap((name) => {
        try {
          return [spelling(themeSlug(name))];
        } catch {
          return []; // no ASCII form: no slug can equal it
        }
      });
    });
}

export interface ThemeLook {
  /** Every theme the commit has (by path or by manifest row), sorted. */
  themes: string[];
  /** Why the slug is not new there (`detail`: the theme it is), or null. */
  problem: { code: "theme_not_new" | "theme_alias_published"; detail: string } | null;
}

/** Whether `slug` is a new theme at `commit`. */
export async function lookForTheme(
  client: GitHubReader,
  commit: string,
  slug: string,
): Promise<ThemeLook> {
  const root = await entries(client, (await client.commit(commit)).tree);
  const data = await entries(client, shaOf(root, "data", "tree"));
  const published = await entries(client, shaOf(data, "published", "tree"));
  const dir = await entries(client, shaOf(published, "themes", "tree"));
  const config = await entries(client, shaOf(data, "config", "tree"));
  // Anything at the path counts: a directory or a file.
  const paths = dir.map((e) => e.path).filter((p) => SLUG_RE.test(p));
  const listed = manifestSlugs(await jsonFile(client, dir, MANIFEST));
  const aliases = aliasGroups(await jsonFile(client, config, ALIASES));

  const themes = [...new Set([...paths, ...listed])].sort();
  if (themes.includes(slug)) return { themes, problem: { code: "theme_not_new", detail: slug } };
  const own = spelling(slug);
  const names = new Set([own, ...aliases.filter((g) => g.includes(own)).flat()]);
  const other = themes.find((t) => names.has(spelling(t)));
  return {
    themes,
    problem: other === undefined ? null : { code: "theme_alias_published", detail: other },
  };
}
