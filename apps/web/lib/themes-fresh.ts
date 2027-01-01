/**
 * "Show first" (#1163, design 57 §19.10): reads a theme that is published but
 * not on the static site yet from the theme-request Worker.
 *
 * Used only when the site itself does not have the theme, so the static copy
 * always wins. Nothing here is trusted more than the static data: the four
 * files must have the hashes the lookup named and then pass the same gate
 * (strict quality table, published tier, `input_sha256` of the lineage, the
 * 8 MB bound, strict artifact parse). Only this theme's own rows are used --
 * the other rows may name themes that are not on the site.
 *
 * Every failure is "not there" (`null`), whatever the cause; the caller then
 * shows what it showed before. Nothing is stored or cached.
 */
import { fetchThemesManifest, gatedThemeArtifact } from "./data-themes";
import type { ThemeManifestEntry, ThemeQualityRollup } from "./themes-gallery";
import { eligibleThemeManifest, safeDisplayCount } from "./themes-gallery";
import type { FetchedJson, LineageArtifact } from "./themes-quality";
import { fetchJsonWithSha256, MAX_JSON_BYTES, parseQualityManifest } from "./themes-quality";
import { SLUG_RE } from "./themes-slug";

/** The lookup is one small answer; the fallback never waits for it. */
export const FRESH_LOOKUP_TIMEOUT_MS = 3_000;
/** The four files together (the largest lineage is about 1 MB). */
export const FRESH_FILES_TIMEOUT_MS = 15_000;
/** The page asks once more, this much later, when it got no usable answer. */
export const FRESH_RETRY_MS = 1_000;
/** Between the two "not there" answers that take a shown theme away. */
export const FRESH_CONFIRM_MS = 4_000;
/** The Worker knows no longer slug. */
const MAX_SLUG_LENGTH = 64;

const FILE_NAMES = ["manifest", "rollup", "quality", "lineage"] as const;
type FreshFileName = (typeof FILE_NAMES)[number];

/** The hash each file must have. */
export type FreshFiles = Record<FreshFileName, string>;

/** `none`: the Worker answered that it is not there. `unknown`: no usable
 * answer. Both show nothing; only `none` may take a shown theme away. */
export type FreshLookup =
  | { kind: "fresh"; files: FreshFiles }
  | { kind: "none" }
  | { kind: "unknown" };

export interface FreshTheme {
  /** This theme's own manifest row, with its published tier. */
  entry: ThemeManifestEntry;
  /** This theme's own telemetry row (empty when there is none). */
  rollup: ThemeQualityRollup;
  artifact: LineageArtifact;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;

/** Simple GETs: no custom header, so no CORS preflight. */
function requestInit(signal: AbortSignal): RequestInit {
  return { cache: "no-store", credentials: "omit", signal };
}

/** Runs `work` for at most `ms`; late, aborted or thrown is `fallback`. */
async function within<T>(
  ms: number,
  fallback: T,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      resolve(fallback);
      controller.abort();
    }, ms);
  });
  try {
    return await Promise.race([work(controller.signal).catch(() => fallback), late]);
  } finally {
    clearTimeout(timer);
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Strict read of the lookup answer. */
export function parseFreshLookup(body: unknown, slug: string): FreshLookup {
  const answer = object(body);
  if (answer?.ok !== true) return { kind: "unknown" };
  if (answer.fresh === null) return { kind: "none" };
  const fresh = object(answer.fresh);
  const listed = object(fresh?.files);
  if (!fresh || !listed || fresh.slug !== slug) return { kind: "unknown" };
  if (typeof fresh.commit !== "string" || !COMMIT_RE.test(fresh.commit)) return { kind: "unknown" };
  const files: Partial<FreshFiles> = {};
  for (const name of FILE_NAMES) {
    const file = object(listed[name]);
    const size = file?.size;
    if (typeof file?.sha256 !== "string" || !SHA256_RE.test(file.sha256)) {
      return { kind: "unknown" };
    }
    if (!Number.isSafeInteger(size) || (size as number) < 1 || (size as number) > MAX_JSON_BYTES) {
      return { kind: "unknown" };
    }
    files[name] = file.sha256;
  }
  return { kind: "fresh", files: files as FreshFiles };
}

/** Asks once whether `slug` can be read from the Worker now. Never throws. */
export async function lookUpFreshTheme(
  apiBase: string | null | undefined,
  slug: string,
): Promise<FreshLookup> {
  if (!apiBase || !SLUG_RE.test(slug) || slug.length > MAX_SLUG_LENGTH) return { kind: "unknown" };
  return within<FreshLookup>(FRESH_LOOKUP_TIMEOUT_MS, { kind: "unknown" }, async (signal) => {
    const res = await fetch(`${apiBase}/api/themes/fresh?slug=${slug}`, requestInit(signal));
    if (res.status !== 200) return { kind: "unknown" };
    return parseFreshLookup(await res.json(), slug);
  });
}

/** This theme's manifest row with known fields only: the side-file marks are
 * left out, because those files are not on the site yet. */
function ownEntry(manifest: unknown, slug: string): ThemeManifestEntry | null {
  if (!Array.isArray(manifest)) return null;
  const rows = manifest.filter((row) => object(row)?.slug === slug);
  if (rows.length !== 1) return null;
  const row = rows[0] as Record<string, unknown>;
  const years = row.year_range;
  return {
    slug,
    theme: typeof row.theme === "string" && row.theme ? row.theme : slug,
    generated_at: typeof row.generated_at === "string" ? row.generated_at : null,
    paper_count: safeDisplayCount(row.paper_count),
    ...(Array.isArray(years) && years.length === 2 && years.every(Number.isSafeInteger)
      ? { year_range: years as [number, number] }
      : {}),
  };
}

function ownRollup(rollup: unknown, slug: string): ThemeQualityRollup {
  const themes = object(object(rollup)?.themes);
  const row = themes && Object.hasOwn(themes, slug) ? object(themes[slug]) : null;
  return row ? { [slug]: row } : {};
}

/** Loads the four files the lookup named and applies the gate. */
export async function fetchFreshTheme(
  apiBase: string,
  slug: string,
  files: FreshFiles,
): Promise<FreshTheme | null> {
  return within<FreshTheme | null>(FRESH_FILES_TIMEOUT_MS, null, async (signal) => {
    const load = (name: FreshFileName): Promise<FetchedJson | null> =>
      fetchJsonWithSha256(
        `${apiBase}/api/themes/fresh/file?slug=${slug}&name=${name}`,
        requestInit(signal),
        { expectedSha256: files[name] },
      );
    const [manifest, rollup, quality, lineage] = await Promise.all(FILE_NAMES.map(load));
    if (!manifest || !rollup || !quality || !lineage) return null;
    const table = parseQualityManifest(quality.data);
    const [entry] = eligibleThemeManifest([ownEntry(manifest.data, slug)], table);
    const artifact = gatedThemeArtifact(slug, table, lineage);
    return entry && artifact ? { entry, rollup: ownRollup(rollup.data, slug), artifact } : null;
  });
}

/** Lookup, files and gate in one step (the waiting page). */
export async function loadFreshTheme(
  apiBase: string | null | undefined,
  slug: string,
): Promise<FreshTheme | null> {
  const found = await lookUpFreshTheme(apiBase, slug);
  return apiBase && found.kind === "fresh" ? fetchFreshTheme(apiBase, slug, found.files) : null;
}

/**
 * For a tab that shows a theme from the Worker:
 * - `on_site`: the site lists it by now (the Worker is not asked at all),
 * - `gone`: the site does not, and the Worker said "not there" twice. It says
 *   the same for a short failure of its own, so one answer is not enough to
 *   take the page away from the reader,
 * - `keep`: anything else, including no answer.
 */
export async function recheckFreshTheme(
  apiBase: string | null | undefined,
  slug: string,
): Promise<"on_site" | "gone" | "keep"> {
  const site = await fetchThemesManifest({ cache: "no-store" });
  if (site.status !== "ok") return "keep";
  if (site.data.some((entry) => entry.slug === slug)) return "on_site";
  if ((await lookUpFreshTheme(apiBase, slug)).kind !== "none") return "keep";
  await new Promise((resolve) => setTimeout(resolve, FRESH_CONFIRM_MS));
  return (await lookUpFreshTheme(apiBase, slug)).kind === "none" ? "gone" : "keep";
}
