/**
 * Promote a validated generated-data candidate from a fresh `develop` tip —
 * TS port of `.github/scripts/promote-generated.sh`.
 *
 * Implements PUB-01..15 of `docs/migration/safety-contracts.md`: candidate
 * unpack + allowlist validation, the CAS (compare-and-swap) check against a
 * fresh `origin/develop`, a bounded force-push-free retry loop, and the
 * refresh + validate hooks that run against the promoted tree before it is
 * staged.
 *
 * `refreshSharedOutputs` / `validatePromotedTree` are injected so this
 * library does not hard-code a dependency on the catalog/lineage builders
 * or shell out to Python. Both default hooks throw for every kind except
 * `test-only` (matching the shell's `test-only) ;;` no-op branch) — a
 * caller that has the real builders wired (TS ports or the Python CLIs,
 * shelled out) must pass its own `refreshSharedOutputs` /
 * `validatePromotedTree`.
 *
 * `defaultRefreshSharedOutputs` previously ran two of the several
 * `conference`-kind shared-output refreshers for real (identity-lite +
 * search index, leaving `build_pages.py`, `build_lineage_quality.py`,
 * `sync_asset_versions.py`, and `build_sitemap.py` un-run) and only threw
 * for `themes`. That let a `conference` promotion appear to succeed —
 * "refresh" returned normally — while silently skipping most of what the
 * shell script's `conference)` branch actually refreshes, so a promoted
 * tree could ship a stale `conferences.json` / lineage-quality / sitemap /
 * asset-versions with no error at all. Throwing unconditionally here (for
 * every kind other than `test-only`) turns that silent partial success
 * into a loud, correct failure until every refresher for a given kind is
 * wired (tracked in docs/migration/p4-followups.md #3).
 */

import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { LAYOUT_MODE, type LayoutMode, relLayout } from "@paperpilot/core/layout";
import { isDirPermitted, isFilePermitted, validateAllowlistEntry } from "@paperpilot/core/paths";
import {
  manifestThemeSlugs,
  parseThemeSuppressions,
  ThemeNamesError,
  themeSuppression,
} from "@paperpilot/core/theme-names";
import { walkCandidateFiles } from "./candidateWalk.js";
import { gitDataOnlyVerdict } from "./dataOnly.js";
import { type GitAdapter, git, gitOk } from "./git/gitAdapter.js";
import {
  type AsOfInputs,
  asOfNow,
  epochSecond,
  FutureEventTimeError,
  resolveAsOf,
  tipAsOfFromQualityManifest,
} from "./version/asOf.js";
import { writeBuildManifest } from "./webArtifact.js";

export type PromotionKind = "themes" | "conference" | "test-only";

const AS_OF_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const BASE_SHA_RE = /^[0-9a-f]{40}$/;

/**
 * p5-plan.md §3 "SHARED_PATHS (p5)": built from `relLayout()` so the
 * data-move commit (B) only has to flip `LAYOUT_MODE`, never edit this
 * table. The legacy entries are untouched byte-for-byte (same strings as
 * before this changeset) — only *how* they're built changed. The p5 list
 * additionally drops `assets/versions.json` / `sitemap.xml` (no longer
 * generated/promoted; see §3) and `search-index.json` v1 (follow-up #5).
 */
export function sharedPathsForMode(mode: LayoutMode): Record<PromotionKind, string[]> {
  const rel = relLayout(mode);
  if (mode === "p5") {
    return {
      themes: [
        `${rel.published}/themes/themes-manifest.json`,
        `${rel.published}/themes/_quality.json`,
        `${rel.published}/lineage-quality-v1.json`,
      ],
      conference: [
        `${rel.published}/conferences.json`,
        `${rel.published}/identity-aliases-v1.json`,
        `${rel.published}/lineage-quality-v1.json`,
        `${rel.published}/paper-details-v1`,
        `${rel.published}/search-index-v2.json`,
        `${rel.published}/search-paper-ids-v1`,
        `${rel.state}/identity-coverage-v1.json`,
      ],
      "test-only": [],
    };
  }
  return {
    themes: [
      `${rel.published}/themes/themes-manifest.json`,
      `${rel.published}/themes/_quality.json`,
      `${rel.published}/lineage-quality-v1.json`,
      `${rel.published}/assets/versions.json`,
      `${rel.published}/sitemap.xml`,
    ],
    conference: [
      `${rel.published}/conferences.json`,
      `${rel.published}/identity-aliases-v1.json`,
      `${rel.published}/lineage-quality-v1.json`,
      `${rel.published}/paper-details-v1`,
      `${rel.published}/search-index.json`,
      `${rel.published}/search-index-v2.json`,
      `${rel.published}/search-paper-ids-v1`,
      `${rel.published}/assets/versions.json`,
      `${rel.published}/sitemap.xml`,
      `${rel.state}/identity-coverage-v1.json`,
    ],
    "test-only": [],
  };
}

const SHARED_PATHS: Record<PromotionKind, string[]> = sharedPathsForMode(LAYOUT_MODE);

export interface RefreshContext {
  tree: string;
  kind: PromotionKind;
  /** design 57 §3.4: max(event time, this attempt's tip as_of). */
  asOf: string;
}

export interface ValidateContext {
  tree: string;
  kind: PromotionKind;
}

export type RefreshSharedOutputsFn = (ctx: RefreshContext) => void | Promise<void>;
export type ValidatePromotedTreeFn = (ctx: ValidateContext) => void | Promise<void>;

export class PromotionError extends Error {}

/**
 * Default `refreshSharedOutputs`: throws for every kind other than
 * `test-only` (which is a no-op, matching the shell's `test-only) ;;`
 * branch). Neither the `conference` refresher set (`build_pages.py`,
 * `build_identity_lite`, `build_search_index`, `build_lineage_quality.py`,
 * `sync_asset_versions.py`, `build_sitemap.py`) nor the `themes` set
 * (`generate_themes_manifest.py`, `compute_theme_quality.py`,
 * `build_lineage_quality.py`) is run here, even though TS ports exist for
 * some of them — running a subset without the rest would (again) look
 * like success while shipping a stale tree. See the module doc comment.
 */
export const defaultRefreshSharedOutputs: RefreshSharedOutputsFn = ({ kind }) => {
  if (kind === "test-only") return;
  throw new PromotionError(
    `refreshSharedOutputs for kind "${kind}" is not wired (build_pages / identity-lite / search-index / ` +
      "themes-manifest / theme-quality / lineage-quality / sync_asset_versions / build_sitemap have no " +
      "complete TS wiring here — see docs/migration/p4-followups.md #3)",
  );
};

/**
 * Default `validatePromotedTree`: a no-op for `test-only` (matching the
 * shell's early `return` for that kind); throws for every other kind,
 * since lint/pytest/audit equivalents (Biome + Vitest + Node audits) have
 * no TS port in this change.
 */
export const defaultValidatePromotedTree: ValidatePromotedTreeFn = ({ kind }) => {
  if (kind === "test-only") return;
  throw new PromotionError(
    `validatePromotedTree for kind "${kind}" is not wired until apps/pipeline/src/catalog lands ` +
      "(no TS port of ruff/pytest/audit_theme_seeds/audit_lineage_quality equivalents in this change)",
  );
};

export interface PromoteOptions {
  kind: PromotionKind;
  /** Directory holding the unpacked candidate (equivalent to the shell's `candidate-dir` argument). */
  candidateDir: string;
  commitMessage: string;
  allowedPaths: string[];
  git: GitAdapter;
  /** The checkout whose `origin` remote is promoted into (equivalent to running the shell script with this as `cwd`). */
  cwd: string;
  promoteAsOf?: string;
  promoteBaseSha?: string;
  promoteMaxAttempts?: number;
  promoteNoSleep?: boolean;
  /** Required (and checked) for `kind: "test-only"`, mirroring `PAPERPILOT_PROMOTION_TEST_MODE=1`. */
  promotionTestMode?: boolean;
  refreshSharedOutputs?: RefreshSharedOutputsFn;
  validatePromotedTree?: ValidatePromotedTreeFn;
  sleep?: (ms: number) => Promise<void>;
  tmpDir?: string;
  /**
   * #601 (#570 PR-A): absolute directory outside the repository. When set
   * and a commit is pushed, the validated tree's `apps/web/out` (built by
   * the validate hook from exactly the validated tree) is copied there and
   * stamped with the promoted commit and tree id, BEFORE the push, so the
   * release can reuse it instead of rebuilding (it re-verifies it).
   */
  exportWebOutDir?: string;
  /**
   * #603 (#570 PR-C): the last known-good release SHA. When set and the
   * staged tree differs from it only in data-only paths (`dataOnly.ts`)
   * and it is an ancestor of the develop tip, `validateDataOnly` runs
   * instead of `validatePromotedTree` and the result says `dataOnly`.
   * Anything else (unset, not an ancestor, a code path) = the full table.
   */
  dataOnlyBase?: string;
  validateDataOnly?: ValidatePromotedTreeFn;
  /**
   * #1108 (design 57 §19.9.4): publish only a theme the develop tip does not
   * have. When it has it (looked up again on every attempt), nothing is
   * written and the result is `changed: false`. `kind: "themes"` with one theme.
   */
  newOnly?: boolean;
  /**
   * #1108: the workflow run's attempt (default 1). From 2 on, `newOnly` throws
   * when the tip has the theme: it may be the commit an earlier attempt of this
   * run pushed and never released, and a green end would hide that.
   */
  runAttempt?: number;
  /** Injectable wall clock (tests); only used for the default event time and the skew check. */
  now?: () => Date;
  /** Progress lines (the as_of decision of each attempt); default stderr. */
  log?: (line: string) => void;
}

export interface PromoteResult {
  sourceSha: string;
  changed: boolean;
  /**
   * #570: the git tree object id of the promoted commit — exactly the tree
   * `validatePromotedTree` ran on (the staged tree is hashed before and
   * after validation and must be identical). Set only when a commit was
   * pushed; release compares it with its own checkout's tree.
   */
  validatedTree?: string;
  /** #603: the pushed tree was validated with the data-only table against this base. */
  dataOnlyBase?: string;
  /**
   * design 57 §3.4 (#785): the as_of the shared outputs of the LAST attempt
   * were refreshed with = max(event time, that attempt's tip as_of).
   */
  asOf: string;
  asOfInputs: AsOfInputs;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateUsage(options: PromoteOptions): { allowedParts: string[][] } {
  if (options.allowedPaths.length === 0) {
    throw new PromotionError("usage: at least one allowed path is required");
  }
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(options.candidateDir);
  } catch {
    throw new PromotionError(`candidate directory does not exist: ${options.candidateDir}`);
  }
  if (!stat.isDirectory()) {
    throw new PromotionError(`candidate directory does not exist: ${options.candidateDir}`);
  }
  const allowedParts = options.allowedPaths.map((raw) => validateAllowlistEntry(raw));
  return { allowedParts };
}

function validateKindAndBaseSha(options: PromoteOptions): void {
  if (options.kind === "themes" || options.kind === "conference") {
    if (!options.promoteBaseSha || !BASE_SHA_RE.test(options.promoteBaseSha)) {
      throw new PromotionError("PROMOTE_BASE_SHA must identify the 40-character generation base");
    }
  } else if (options.kind === "test-only") {
    if (!options.promotionTestMode) {
      throw new PromotionError("test-only mode is disabled");
    }
    const originUrl = git(options.git, options.cwd, ["remote", "get-url", "origin"]);
    if (!(originUrl.startsWith("/") || originUrl.startsWith("file://"))) {
      throw new PromotionError("test-only mode requires a local filesystem remote");
    }
  } else {
    throw new PromotionError(`unknown promotion kind: ${options.kind as string}`);
  }
}

function assertCandidateAllowlisted(candidateDir: string, allowedParts: string[][]): void {
  const realCandidateDir = realpathSync(candidateDir);
  const { foundFile } = walkCandidateFiles(realCandidateDir, (relPosixParts, isDir) => {
    const permitted = isDir
      ? isDirPermitted(relPosixParts, allowedParts)
      : isFilePermitted(relPosixParts, allowedParts);
    if (!permitted) {
      throw new PromotionError(`candidate path is outside allowlist: ${relPosixParts.join("/")}`);
    }
  });
  if (!foundFile) {
    throw new PromotionError("candidate contains no files");
  }
}

/**
 * #603: data-only when the base is a 40-hex ancestor of the develop tip and
 * every path the staged tree changes relative to it is a data-only path
 * (a regular 100644 file within the size cap).
 */
function isDataOnlyAgainst(
  adapter: GitAdapter,
  tree: string,
  remoteSha: string,
  options: PromoteOptions,
): boolean {
  const base = options.dataOnlyBase;
  if (!base || !BASE_SHA_RE.test(base) || !options.validateDataOnly) return false;
  if (!gitOk(adapter, tree, ["cat-file", "-e", `${base}^{commit}`])) return false;
  if (!gitOk(adapter, tree, ["merge-base", "--is-ancestor", base, remoteSha])) return false;
  // Modes (100644 only) and blob sizes are checked too (`gitDataOnlyVerdict`).
  return gitDataOnlyVerdict(
    (args) => {
      const r = adapter.run(tree, args);
      return r.exitCode === 0 ? r.stdout : null;
    },
    ["--cached", base],
  ).dataOnly;
}

/** #601: copy the validated web build out of the attempt worktree (before the push). */
function exportWebOut(tree: string, dest: string, sourceSha: string, validatedTree: string): void {
  if (!isAbsolute(dest)) {
    throw new PromotionError("exportWebOutDir must be an absolute path");
  }
  const built = join(tree, "apps", "web", "out");
  if (!existsSync(built)) {
    throw new PromotionError("validated tree has no apps/web/out to export");
  }
  rmSync(dest, { recursive: true, force: true });
  cpSync(built, dest, { recursive: true, dereference: false, preserveTimestamps: true });
  writeBuildManifest(dest, sourceSha, validatedTree);
}

/** Repo path of the quality manifest whose `as_of` is the tip's (design 57 §3.4). */
export const QUALITY_MANIFEST_PATH = `${relLayout(LAYOUT_MODE).published}/lineage-quality-v1.json`;

/**
 * design 57 §3.4: the `as_of` of `sha`'s quality manifest, or null when the
 * commit has none. A present but unreadable value is reported and ignored
 * (null), which degrades to the pre-#785 rule (as_of = event time) instead of
 * blocking every promote until develop is repaired.
 */
export function readTipAsOf(
  adapter: GitAdapter,
  cwd: string,
  sha: string,
  log: (line: string) => void,
): string | null {
  const spec = `${sha}:${QUALITY_MANIFEST_PATH}`;
  if (!gitOk(adapter, cwd, ["cat-file", "-e", spec])) return null;
  try {
    return tipAsOfFromQualityManifest(git(adapter, cwd, ["show", spec]));
  } catch (e) {
    // #787 review: an ::error:: annotation (not a failure) — the run stays
    // green with the pre-#785 rule, but the broken tip is loud in the log.
    log(
      `::error::promote: ignoring the tip's unreadable ${QUALITY_MANIFEST_PATH} as_of (${(e as Error).message}); as_of falls back to the freeze time`,
    );
    return null;
  }
}

/** A candidate lineage artifact and its `generated_at` (as the quality table reads it). */
export interface CandidateGeneratedAt {
  path: string;
  generatedAt: string;
}

/**
 * Every `lineage.json` the candidate carries under the published root
 * (`themes/<slug>/lineage.json`, `<conference>/lineage.json`) with the
 * `generated_at` the quality table uses (`meta.generated_at`, else the
 * top-level one). Unreadable files and non-string values are skipped: the
 * quality table's own `timestamp_not_future` already fails those rows.
 */
export function candidateGeneratedAts(candidateDir: string): CandidateGeneratedAt[] {
  const published = relLayout(LAYOUT_MODE).published;
  const prefix = `${published}/`;
  const found: CandidateGeneratedAt[] = [];
  walkCandidateFiles(candidateDir, (parts, isDir) => {
    if (isDir) return;
    const path = parts.join("/");
    if (!path.startsWith(prefix) || parts[parts.length - 1] !== "lineage.json") return;
    const rest = path.slice(prefix.length).split("/");
    const isTheme = rest.length === 3 && rest[0] === "themes";
    const isConference = rest.length === 2 && rest[0] !== "themes";
    if (!isTheme && !isConference) return;
    try {
      const doc = JSON.parse(readFileSync(join(candidateDir, path), "utf8")) as {
        meta?: { generated_at?: unknown };
        generated_at?: unknown;
      };
      const value = doc?.meta?.generated_at || doc?.generated_at;
      if (typeof value === "string") found.push({ path, generatedAt: value });
    } catch {
      // left to the quality table (see the doc comment)
    }
  });
  return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * #787 review (design 57 §3.4 G7): when the tip's as_of lifts as_of above the
 * freeze time (overlapping runs), a candidate whose `generated_at` lies after
 * its OWN freeze time but not after as_of would pass `timestamp_not_future`
 * although the same candidate fails it without the overlap. Refuse exactly
 * that case (the publish job's G7: the theme is not published, the run
 * fails). Outside that window nothing changes: without overlap the quality
 * table still blocks such a row, and `generated_at` > as_of still fails there.
 * Comparison at second precision, like the quality table.
 */
export function assertCandidateNotMaskedByOverlap(
  candidates: readonly CandidateGeneratedAt[],
  eventTime: string,
  asOf: string,
): void {
  const event = epochSecond(eventTime);
  const effective = epochSecond(asOf);
  if (effective <= event) return;
  const masked: string[] = [];
  for (const c of candidates) {
    let sec: number;
    try {
      sec = epochSecond(c.generatedAt);
    } catch {
      continue; // unparseable: the quality table fails the row itself
    }
    if (sec > event && sec <= effective) masked.push(`${c.path} (generated_at ${c.generatedAt})`);
  }
  if (masked.length > 0) {
    throw new PromotionError(
      `candidate generated after its freeze time ${eventTime}; as_of ${asOf} (the tip's) would hide ` +
        `that from timestamp_not_future (design 57 G7): ${masked.slice(0, 5).join(", ")}`,
    );
  }
}

const THEMES_ROOT = `${relLayout(LAYOUT_MODE).published}/themes`;
const CONFIG_ROOT = relLayout(LAYOUT_MODE).config;

/** The themes whose files the candidate carries (`<published>/themes/<slug>/...`), sorted. */
function candidateThemeSlugs(candidateDir: string): string[] {
  const slugs = new Set<string>();
  walkCandidateFiles(candidateDir, (parts, isDir) => {
    const path = parts.join("/");
    if (isDir || !path.startsWith(`${THEMES_ROOT}/`)) return;
    const [slug, ...rest] = path.slice(THEMES_ROOT.length + 1).split("/");
    if (slug && rest.length > 0) slugs.add(slug);
  });
  return [...slugs].sort();
}

/** A JSON file of commit `sha`. Missing or malformed throws: never read as "nothing there". */
function tipJson(adapter: GitAdapter, cwd: string, sha: string, path: string): unknown {
  const r = adapter.run(cwd, ["show", `${sha}:${path}`]);
  if (r.exitCode === 0) {
    try {
      return JSON.parse(r.stdout);
    } catch {
      // below: a parse error would quote the file
    }
  }
  throw new PromotionError(`${path} is unreadable at the develop tip; nothing is published`);
}

/** Runs a shared parser of `path`; its refusal becomes a {@link PromotionError}. */
async function inShape<T>(path: string, parse: () => T | Promise<T>): Promise<T> {
  try {
    return await parse();
  } catch (e) {
    if (!(e instanceof ThemeNamesError)) throw e;
    throw new PromotionError(
      `${path} is unreadable at the develop tip (${e.file} file); nothing is published`,
    );
  }
}

/** Whether commit `sha` has the theme: anything at its path, or a row of the manifest. */
async function tipHasTheme(
  adapter: GitAdapter,
  cwd: string,
  sha: string,
  slug: string,
): Promise<boolean> {
  const ls = adapter.run(cwd, [
    "ls-tree",
    "--full-tree",
    "--name-only",
    sha,
    "--",
    `${THEMES_ROOT}/${slug}`,
  ]);
  if (ls.exitCode !== 0) {
    throw new PromotionError("cannot list the develop tip's themes; nothing is published");
  }
  if (ls.stdout.trim() !== "") return true;
  const path = `${THEMES_ROOT}/themes-manifest.json`;
  const raw = tipJson(adapter, cwd, sha, path);
  return (await inShape(path, () => manifestThemeSlugs(raw))).includes(slug);
}

/**
 * #1108 (design 57 §19.9.10): refuse a theme the tip's block list names, also
 * under another name. A theme the tip has is published under that name, so an
 * update of it is refused only when the list names that very slug. The errors
 * name no theme.
 */
async function assertNotSuppressed(
  adapter: GitAdapter,
  cwd: string,
  sha: string,
  slugs: readonly string[],
): Promise<void> {
  if (slugs.length === 0) return;
  const listPath = `${CONFIG_ROOT}/theme_suppressions.json`;
  const aliasPath = `${CONFIG_ROOT}/theme_aliases.json`;
  const raw = tipJson(adapter, cwd, sha, listPath);
  const suppressed = await inShape(listPath, () => parseThemeSuppressions(raw));
  for (const slug of slugs) {
    const hit = await inShape(aliasPath, () =>
      themeSuppression(slug, suppressed, () => tipJson(adapter, cwd, sha, aliasPath)),
    );
    if (hit === null) continue;
    if (hit === "alias" && (await tipHasTheme(adapter, cwd, sha, slug))) continue;
    throw new PromotionError(
      `a candidate theme is on the block list (${listPath}); nothing is published`,
    );
  }
}

/** Promote `options.candidateDir` into `origin/develop` with a bounded CAS retry loop. */
export async function promote(options: PromoteOptions): Promise<PromoteResult> {
  const { allowedParts } = validateUsage(options);
  validateKindAndBaseSha(options);

  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  // design 57 §3.4: the event time is the candidate freeze time
  // (PROMOTE_AS_OF); the as_of each attempt refreshes with is
  // max(event time, that attempt's tip as_of), re-read on every retry.
  const eventTime = options.promoteAsOf ?? asOfNow(now());
  if (!AS_OF_RE.test(eventTime)) {
    throw new PromotionError("PROMOTE_AS_OF must be a UTC timestamp such as 2026-08-30T00:00:00Z");
  }
  const resolveForTip = (tipAsOf: string | null) => {
    try {
      return resolveAsOf({ kind: "publish", eventTime, tipAsOf, now: now() });
    } catch (e) {
      if (e instanceof FutureEventTimeError) {
        throw new PromotionError(`PROMOTE_AS_OF is in the future: ${e.message}`);
      }
      throw e;
    }
  };
  // Refuse a future freeze time before touching anything.
  resolveForTip(null);

  const candidateDir = realpathSync(options.candidateDir);
  assertCandidateAllowlisted(candidateDir, allowedParts);
  const candidateTimes = candidateGeneratedAts(candidateDir);
  const themeSlugs = candidateThemeSlugs(candidateDir);
  if (options.newOnly && (options.kind !== "themes" || themeSlugs.length !== 1)) {
    throw new PromotionError("new_only needs a themes candidate with exactly one theme");
  }

  const maxAttempts = options.promoteMaxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new PromotionError("PROMOTE_MAX_ATTEMPTS must be positive");
  }

  const refreshSharedOutputs = options.refreshSharedOutputs ?? defaultRefreshSharedOutputs;
  const validatePromotedTree = options.validatePromotedTree ?? defaultValidatePromotedTree;
  const sleep = options.sleep ?? defaultSleep;
  const base = options.tmpDir ?? tmpdir();
  const sharedPaths = SHARED_PATHS[options.kind];
  const adapter = options.git;

  let attemptDir: string | undefined;
  /** The commit of an attempt whose push was answered with a failure. */
  let pushedSha: string | undefined;
  const cleanupAttempt = (): void => {
    if (attemptDir) {
      try {
        rmSync(attemptDir, { recursive: true, force: true });
      } catch {
        // best-effort, matching the shell's own cleanup
      }
      gitOk(adapter, options.cwd, ["worktree", "prune"]);
      attemptDir = undefined;
    }
  };

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      cleanupAttempt();

      git(adapter, options.cwd, ["fetch", "--no-tags", "origin", "develop"]);
      const remoteSha = git(adapter, options.cwd, ["rev-parse", "refs/remotes/origin/develop"]);

      // #1108: both look at THIS attempt's tip, before anything else. The push
      // below is a fast-forward of that same tip, so no theme can land between.
      // An own push that landed although git said it failed is not "somebody
      // else published it": it goes on to the path check below and fails there
      // (red, as without new_only), because nobody released that commit.
      const ownLanded =
        pushedSha !== undefined &&
        gitOk(adapter, options.cwd, ["merge-base", "--is-ancestor", pushedSha, remoteSha]);
      if (
        options.newOnly &&
        !ownLanded &&
        (await tipHasTheme(adapter, options.cwd, remoteSha, themeSlugs[0]!))
      ) {
        if ((options.runAttempt ?? 1) > 1) {
          throw new PromotionError(
            "new_only (#1108): develop already has this theme and this is a re-run; check the site, or run pages.yml",
          );
        }
        log("::notice::promote: new_only: develop already has this theme; nothing is published");
        const { asOf, inputs } = resolveForTip(null);
        return { sourceSha: remoteSha, changed: false, asOf, asOfInputs: inputs };
      }
      await assertNotSuppressed(adapter, options.cwd, remoteSha, themeSlugs);

      if (options.promoteBaseSha) {
        if (
          !gitOk(adapter, options.cwd, ["cat-file", "-e", `${options.promoteBaseSha}^{commit}`])
        ) {
          throw new PromotionError(`generation base is not available: ${options.promoteBaseSha}`);
        }
        if (
          !gitOk(adapter, options.cwd, [
            "merge-base",
            "--is-ancestor",
            options.promoteBaseSha,
            remoteSha,
          ])
        ) {
          throw new PromotionError("generation base is not an ancestor of the current develop tip");
        }
        if (
          !gitOk(adapter, options.cwd, [
            "diff",
            "--quiet",
            options.promoteBaseSha,
            remoteSha,
            "--",
            ...options.allowedPaths,
          ])
        ) {
          throw new PromotionError(
            "candidate paths changed on develop after generation; regenerate instead of overwriting",
          );
        }
      }

      // design 57 §3.4 / review suggestion 3: read THIS attempt's tip, so a
      // run that lost a race never rebuilds with an older tip's as_of.
      const resolution = resolveForTip(readTipAsOf(adapter, options.cwd, remoteSha, log));
      for (const notice of resolution.notices) log(`::warning::promote: ${notice}`);
      const asOf = resolution.asOf;
      assertCandidateNotMaskedByOverlap(candidateTimes, eventTime, asOf);
      log(
        `promote attempt ${attempt}: as_of=${asOf} (event_time=${eventTime}, tip_as_of=${resolution.inputs.tip_as_of ?? "none"}, tip=${remoteSha})`,
      );

      attemptDir = mkdtempSync(join(base, "paperpilot-promote."));
      const tree = join(attemptDir, "tree");
      git(adapter, options.cwd, ["worktree", "add", "--detach", tree, remoteSha]);
      cpSync(candidateDir, tree, { recursive: true, dereference: false, preserveTimestamps: true });

      await refreshSharedOutputs({ tree, kind: options.kind, asOf });

      git(adapter, tree, ["config", "user.email", "actions@users.noreply.github.com"]);
      git(adapter, tree, ["config", "user.name", "github-actions[bot]"]);
      const stage = (): void => {
        git(adapter, tree, ["add", "-A", "--", ...options.allowedPaths]);
        if (sharedPaths.length > 0) {
          git(adapter, tree, ["add", "-A", "--", ...sharedPaths]);
        }
      };
      // #570: hash the tree that is about to be validated, validate it, then
      // stage again and compare (only changes inside the allowlist and shared
      // paths; tracked changes elsewhere and untracked files are rejected by
      // the checks below). A validate step that rewrote a promoted
      // file would otherwise be committed although the tests read other bytes.
      stage();
      const treeBeforeValidate = git(adapter, tree, ["write-tree"]);
      const dataOnly = isDataOnlyAgainst(adapter, tree, remoteSha, options);
      if (dataOnly && options.validateDataOnly) {
        await options.validateDataOnly({ tree, kind: options.kind });
      } else {
        await validatePromotedTree({ tree, kind: options.kind });
      }
      stage();
      const treeAfterValidate = git(adapter, tree, ["write-tree"]);
      if (treeAfterValidate !== treeBeforeValidate) {
        throw new PromotionError(
          "validation changed the promoted tree (tree hash before and after differ)",
        );
      }
      if (!gitOk(adapter, tree, ["diff", "--quiet"])) {
        throw new PromotionError(
          "refresh produced tracked changes outside the promotion allowlist",
        );
      }
      const untracked = git(adapter, tree, ["ls-files", "--others", "--exclude-standard"]);
      if (untracked.trim() !== "") {
        const listed = untracked.trim().split("\n").slice(0, 20).join(", ");
        throw new PromotionError(
          `refresh produced untracked files outside the promotion allowlist: ${listed}`,
        );
      }

      if (gitOk(adapter, tree, ["diff", "--cached", "--quiet"])) {
        return {
          sourceSha: remoteSha,
          changed: false,
          asOf: resolution.asOf,
          asOfInputs: resolution.inputs,
        };
      }

      git(adapter, tree, ["commit", "-m", options.commitMessage]);
      const promotedSha = git(adapter, tree, ["rev-parse", "HEAD"]);
      // Computed before the push so nothing can throw after develop moved.
      const validatedTree = git(adapter, tree, ["rev-parse", `${promotedSha}^{tree}`]);
      if (validatedTree !== treeAfterValidate) {
        throw new PromotionError("committed tree differs from the validated tree");
      }
      if (options.exportWebOutDir) {
        exportWebOut(tree, options.exportWebOutDir, promotedSha, validatedTree);
      }
      if (gitOk(adapter, tree, ["push", "origin", "HEAD:develop"])) {
        return {
          sourceSha: promotedSha,
          changed: true,
          validatedTree,
          asOf: resolution.asOf,
          asOfInputs: resolution.inputs,
          ...(dataOnly && options.validateDataOnly ? { dataOnlyBase: options.dataOnlyBase } : {}),
        };
      }

      pushedSha = promotedSha;
      if (attempt < maxAttempts && !options.promoteNoSleep) {
        await sleep(attempt * 2000);
      }
    }
  } finally {
    cleanupAttempt();
  }

  throw new PromotionError(`promotion failed after ${maxAttempts} compare-and-swap attempts`);
}
