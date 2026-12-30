/**
 * Theme names: which slugs mean the same theme, and which themes may not be
 * published again (#1108, design 57 §19.9.10, D-57-57).
 *
 * The ONE definition for the three places that ask: the request route and the
 * prod publish job (apps/api), and the GitHub promoter (apps/pipeline).
 *
 * Pure (no `node:*`; Web Crypto only), safe in the Worker. No error of this
 * module quotes its input: a file that is not in shape may hold a theme name.
 */

import { SLUG_RE, themeSlug } from "../slug/index.js";

/** A file that is not in the expected shape (`file`: what it was meant to be). */
export class ThemeNamesError extends Error {
  constructor(readonly file: "manifest" | "aliases" | "suppressions") {
    super(`theme ${file} file is not in the expected shape`);
    this.name = "ThemeNamesError";
  }
}

/** One spelling for a slug written together, with hyphens or in the plural. */
export const themeSpelling = (slug: string): string => slug.replace(/-/g, "").replace(/s$/, "");

/** The slugs of the rows of `themes-manifest.json`. */
export function manifestThemeSlugs(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new ThemeNamesError("manifest");
  return raw.map((row) => {
    const slug = (row as { slug?: unknown } | null)?.slug;
    if (typeof slug !== "string" || !SLUG_RE.test(slug)) throw new ThemeNamesError("manifest");
    return slug;
  });
}

/**
 * `theme_aliases.json`: each entry's names as one group of slugs. `_…` keys
 * are notes and topic words, not names.
 */
export function themeAliasGroups(raw: unknown): string[][] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ThemeNamesError("aliases");
  return Object.entries(raw)
    .filter(([key]) => !key.startsWith("_"))
    .map(([key, names]) => {
      if (!Array.isArray(names) || names.some((n) => typeof n !== "string"))
        throw new ThemeNamesError("aliases");
      return [key, ...(names as string[])].flatMap((name) => {
        try {
          return [themeSlug(name)];
        } catch {
          return []; // no ASCII form: no slug can equal it
        }
      });
    });
}

/** `slug` and every slug the alias groups put together with it (compare by {@link themeSpelling}). */
export function sameThemeSlugs(slug: string, groups: readonly string[][]): string[] {
  const own = themeSpelling(slug);
  return [slug, ...groups.filter((g) => g.some((s) => themeSpelling(s) === own)).flat()];
}

// ---- The block list (`theme_suppressions.json`) ----------------------------

export const THEME_SUPPRESSIONS_SCHEMA = "paperpilot-theme-suppressions-v1";
const SHA256_RE = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const keysAre = (o: object, keys: readonly string[]): boolean =>
  Object.keys(o).sort().join() === [...keys].sort().join();

/**
 * The hashes of the list. A row is `{slug_sha256, date}` and nothing else, so
 * a name or a reason can never be written there; any other shape throws.
 */
export function parseThemeSuppressions(raw: unknown): ReadonlySet<string> {
  const bad = () => new ThemeNamesError("suppressions");
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw bad();
  const { schema, suppressions } = raw as { schema?: unknown; suppressions?: unknown };
  if (!keysAre(raw, ["schema", "suppressions"]) || schema !== THEME_SUPPRESSIONS_SCHEMA)
    throw bad();
  if (!Array.isArray(suppressions)) throw bad();
  const hashes = new Set<string>();
  for (const row of suppressions as unknown[]) {
    if (typeof row !== "object" || row === null) throw bad();
    const { slug_sha256, date } = row as { slug_sha256?: unknown; date?: unknown };
    if (!keysAre(row, ["slug_sha256", "date"])) throw bad();
    if (typeof slug_sha256 !== "string" || !SHA256_RE.test(slug_sha256)) throw bad();
    if (typeof date !== "string" || !DATE_RE.test(date)) throw bad();
    hashes.add(slug_sha256);
  }
  return hashes;
}

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The forms of one slug that can be derived from it: written together, singular, plural. */
function forms(slug: string): string[] {
  return [slug, slug.replace(/-/g, "")].flatMap((s) => {
    const stem = s.replace(/s$/, "");
    return [s, stem, `${stem}s`];
  });
}

/**
 * Whether the list blocks `slug`: `exact` = the slug itself is listed, `alias`
 * = another name of the same theme is, null = not blocked. An empty list
 * answers null without reading the aliases.
 *
 * A hash cannot be split into words again, so a listed `a-b` blocks `a-b`,
 * `a-bs` and its aliases but not `ab`. The hash of the form written together
 * (`ab`) blocks every hyphenation: list both (data/README.md).
 */
export async function themeSuppression(
  slug: string,
  suppressed: ReadonlySet<string>,
  aliases: () => unknown | Promise<unknown>,
): Promise<"exact" | "alias" | null> {
  if (suppressed.size === 0) return null;
  if (suppressed.has(await sha256Hex(slug))) return "exact";
  const names = sameThemeSlugs(slug, themeAliasGroups(await aliases()));
  for (const form of new Set(names.flatMap(forms)))
    if (suppressed.has(await sha256Hex(form))) return "alias";
  return null;
}
