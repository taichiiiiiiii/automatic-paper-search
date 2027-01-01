/**
 * CLI entry point for `buildThemeLineage` — TS port of
 * `paperpilot/scripts/build_theme_lineage.py`'s `_build_arg_parser`,
 * `SPARSE_NODES`/`SPARSE_EDGES`, `_expand_params`, `main`.
 *
 * Safety contracts: LIN-18 (auto-expand retry keeps the first result on
 * a worse/failed retry), LIN-19 (exit 2 for bad input / unreadable
 * just-written file, exit 3 for zero edges — decided here from the same
 * condition the builder's write-order gate already enforced BEFORE any
 * write, per `ZeroEdgeBuildError`'s doc comment).
 *
 * R2-6 (design 41 D3): exit 5 ({@link EXIT_DEGRADED_CLASSIFICATION}) when
 * fewer than `--min-classified-rate` (default:
 * `theme_min_evidence_classified_rate` in `lineage-quality-policy-v1.json`,
 * else 0.8) of the edges carry an evidence-backed relation (LLM, S2
 * intents, citation context, …; only year/citation guesses are
 * unclassified) — nothing is written and a `::error::` line names the
 * rate, the evidence mix, every LLM provider's usage and whether a daily
 * quota was hit. `--result-json <path>` records the outcome of every run for the
 * regen workflow's pending-retry state (`regenPending.ts`).
 *
 * R2-37: exit 6 (`EXIT_REGRESSION_REFUSED`, `publishGuard.ts`) when the
 * build would replace a published (audited/unaudited) theme with one the
 * release's quality table would mark `blocked`, or with under half of its
 * nodes (`--allow-shrink` accepts that; `--allow-reaudit` accepts an
 * audited theme going blocked until re-audited). Nothing is written.
 * `--auto-expand` (on-demand) rebuilds larger when the first pass is sparse
 * OR would not pass the publication gate; `--match-published` (regen)
 * rebuilds at the published build's parameters and expands only on a gate
 * failure. The on-demand quick step passes both (#606): a theme already
 * published at depth 2 is rebuilt at depth 2 directly instead of building
 * a depth-1 pass first.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  auditFixtures,
  classificationsCache,
  LAYOUT_MODE,
  type LayoutMode,
  layoutFor,
  lineageCacheDir,
  qualityPolicy,
} from "@paperpilot/core/layout";
import type { CliTiming } from "@paperpilot/core/run-timing";
import { loadEnv, parseDotenv } from "../../collect/config/env.js";
import { installOpenAlexGate, isOpenAlexUrl } from "../../collect/http/openalexGate.js";
import type { FetchInit, HttpResponseLike } from "../../collect/http/requestWithRetry.js";
import { atomicWriteText } from "../../collect/state/atomic.js";
import { CliUsageError, parseArgs as parseFlags } from "../../shared/cli/argparse.js";
import { isMain } from "../../shared/cli/isMain.js";
import { IncompleteBuildError } from "../fetch-state/completeness.js";
import { LINEAGE_LLM_ENV, type LineageLlmMode, resolveLineageLlm } from "../shared/lineageLlm.js";
import {
  EXIT_OFFLINE_MISS,
  failClosedEmbedder,
  OFFLINE_CAPTURE_ENV,
  OFFLINE_CREDENTIAL_ENVS,
  OFFLINE_REPLAY_ENV,
  type OfflineDepsOverrides,
  type OfflineSession,
  resolveGitSha,
  startOfflineSession,
} from "../shared/offlineReplay.js";
import { buildProvider } from "../shared/providerFactory.js";
import {
  ARXIV_HTML_FILENAME,
  type ArxivHtmlStats,
  DEFAULT_MAX_FETCHES,
  type FetchTextLike,
} from "./arxivHtmlSource.js";
import { processArxivPacer } from "./arxivPacer.js";
import { type BuildThemeLineageDeps, buildThemeLineage, ZeroEdgeBuildError } from "./build.js";
import {
  DEFAULT_MIN_CLASSIFIED_RATE,
  DegradedClassificationError,
  EXIT_DEGRADED_CLASSIFICATION,
} from "./classificationGate.js";
import { CROSSREF_DEFAULT_MAX_REQUESTS, CROSSREF_FILENAME } from "./crossrefReferences.js";
import { DBLP_DEFAULT_MAX_QUERIES, DBLP_FILENAME } from "./dblpVenues.js";
import { EMBEDDING_TRACE_ENV, EmbeddingTraceRecorder } from "./embeddingDrift.js";
import { classicsArxivMaxFetches, influentialClassicsEnabled } from "./influentialClassics.js";
import { openalexPrefetchFromEnv } from "./openalexPrefetch.js";
import {
  EXIT_REGRESSION_REFUSED,
  evaluateTheme,
  loadGuardContext,
  publishedTheme,
  RegressionRefusedError,
  regressionRefusal,
} from "./publishGuard.js";
import { type ArxivRequestRow, RunTimingCollector } from "./runTiming.js";
import { s2AbstractPrefetchEnabled } from "./s2AbstractFallback.js";
import { S2_COUNT_FILENAME, S2_COUNT_RETRY, type S2CountRetryOptions } from "./s2CitationCounts.js";
import {
  S2_REFERENCES_FILENAME,
  s2ReadAheadEarlyEnabled,
  s2ReadAheadEnabled,
} from "./s2Citations.js";
import { DEFAULT_DESCENDANT_CANDIDATES } from "./s2Expansion.js";
import { HttpS2RefStore, s2RefStoreEnabled } from "./s2RefStore.js";
import { seedsOverlapEnabled } from "./seedsOverlap.js";
import { sanitizeTheme, themeLineagePath, themeSlug } from "./slug.js";
import { CachedTopicEmbedder, createTransformersEmbedder } from "./topicEmbedding.js";
import { DEFAULT_TOPIC_SCOPE_OPTIONS, setTopicGateDecisionObserver } from "./topicScope.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/** R2-20: `PAPERPILOT_CONTEXT_BATCH_SIZE` (pairs per context-LLM request, 1-20); unset/invalid -> build default. */
export function contextBatchSizeFromEnv(raw: string | undefined): number | undefined {
  const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : undefined;
}
// apps/pipeline/src/lineage/theme -> repo root (5 levels up).
const DEFAULT_REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");

export interface ThemeCliArgs {
  theme: string;
  depth: number;
  seedsCount: number;
  width: number;
  sinceYear: number | null;
  output: string | null;
  useOpenalexFallback: boolean;
  llmStrict: "off" | "ambiguous" | "all";
  primarySource: "s2" | "openalex";
  allowIncomplete: boolean;
  /** #916: `--allow-left-out` — skip only the #618 left-out gate (the
   * expansion gate stays); regen-themes' `allow_left_out` input. */
  allowLeftOut: boolean;
  autoExpand: boolean;
  deferSparseExpansion: boolean;
  /** R2-2b: BFS admission gate on/off (`--no-topic-gate`). */
  topicGate: boolean;
  /** R2-2b: on-topic links needed to admit a candidate without a theme
   * match (`--topic-min-support`; default 0 = support admission off,
   * R2-11). */
  topicMinSupport: number;
  /** R2-11: embedding topic gate on/off (`--no-topic-embedding`). */
  topicEmbedding: boolean;
  /** R2-6: `--min-classified-rate` (0..1); `null` = take the policy/default. */
  minClassifiedRate: number | null;
  /** R2-6: `--result-json` path for the machine-readable outcome. */
  resultJson: string | null;
  /** #849: `--now` — the pinned clock of an offline capture / replay. */
  now?: string | null;
  /** R2-24: `--lineage-llm on|off`; `null` = `PAPERPILOT_LINEAGE_LLM`, else off. */
  lineageLlm: "on" | "off" | null;
  /** R2-37: `--match-published` — rebuild with the published build's
   * parameters (auto-expanded when its `meta.depth` is above `--depth`) and
   * retry expanded when the result would be blocked. regen-themes.yml. */
  matchPublished: boolean;
  /** R2-37: `--allow-shrink` — accept a rebuild under half the published nodes. */
  allowShrink: boolean;
  /** R2-37: `--allow-reaudit` — accept that a rebuilt audited theme is
   * blocked (hidden) until its new bytes are re-audited. */
  allowReaudit: boolean;
}

export class CliArgError extends Error {}

const THEME_CLI_SPEC = {
  theme: { type: "string" as const, required: true },
  depth: { type: "int" as const, default: 2 },
  seeds: { type: "int" as const, default: 8 },
  width: { type: "int" as const, default: 8 },
  "since-year": { type: "int" as const },
  output: { type: "string" as const },
  "no-openalex-fallback": { type: "boolean" as const },
  "llm-strict": {
    type: "string" as const,
    choices: ["off", "ambiguous", "all"] as const,
    default: "off",
  },
  "primary-source": {
    type: "string" as const,
    choices: ["s2", "openalex"] as const,
    default: "s2",
  },
  "allow-incomplete": { type: "boolean" as const },
  "allow-left-out": { type: "boolean" as const },
  "auto-expand": { type: "boolean" as const },
  // R2-50: skip the in-run sparse trigger (the workflow's upgrade job rebuilds
  // a sparse result expanded AFTER the quick one is published).
  "defer-sparse-expansion": { type: "boolean" as const },
  "no-topic-gate": { type: "boolean" as const },
  "no-topic-embedding": { type: "boolean" as const },
  "topic-min-support": { type: "int" as const, default: DEFAULT_TOPIC_SCOPE_OPTIONS.minSupport },
  "min-classified-rate": { type: "float" as const },
  "result-json": { type: "string" as const },
  "lineage-llm": { type: "string" as const, choices: ["on", "off"] as const },
  "match-published": { type: "boolean" as const },
  "allow-shrink": { type: "boolean" as const },
  "allow-reaudit": { type: "boolean" as const },
  // #849: the pinned wall clock of an offline capture / replay (ISO UTC);
  // refused without PAPERPILOT_OFFLINE_CAPTURE / _REPLAY.
  now: { type: "string" as const },
};

/**
 * Parse CLI argv into `ThemeCliArgs` — M3 of the P4 review: mirrors
 * `_build_arg_parser`'s flag set through the shared strict parser
 * (unique-prefix abbreviation, `--flag=value`, `--depth x` exiting
 * instead of becoming `NaN`) instead of a hand-rolled `switch`.
 * `--theme` is required. `CliArgError` (this file's own public error
 * type, pinned by existing tests) now wraps the shared parser's
 * {@link CliUsageError}.
 */
export function parseArgs(argv: readonly string[]): ThemeCliArgs {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseFlags(argv, THEME_CLI_SPEC);
  } catch (e) {
    if (e instanceof CliUsageError) throw new CliArgError(e.message);
    throw e;
  }
  return {
    theme: parsed.theme as string,
    depth: parsed.depth as number,
    seedsCount: parsed.seeds as number,
    width: parsed.width as number,
    sinceYear: (parsed["since-year"] as number | undefined) ?? null,
    output: (parsed.output as string | undefined) ?? null,
    useOpenalexFallback: !(parsed["no-openalex-fallback"] as boolean),
    llmStrict: parsed["llm-strict"] as "off" | "ambiguous" | "all",
    primarySource: parsed["primary-source"] as "s2" | "openalex",
    allowIncomplete: parsed["allow-incomplete"] as boolean,
    allowLeftOut: parsed["allow-left-out"] === true,
    autoExpand: parsed["auto-expand"] as boolean,
    deferSparseExpansion: parsed["defer-sparse-expansion"] === true,
    topicGate: !(parsed["no-topic-gate"] as boolean),
    topicMinSupport: parsed["topic-min-support"] as number,
    topicEmbedding: !(parsed["no-topic-embedding"] as boolean),
    minClassifiedRate: (parsed["min-classified-rate"] as number | undefined) ?? null,
    resultJson: (parsed["result-json"] as string | undefined) ?? null,
    lineageLlm: (parsed["lineage-llm"] as "on" | "off" | undefined) ?? null,
    matchPublished: parsed["match-published"] as boolean,
    allowShrink: parsed["allow-shrink"] as boolean,
    allowReaudit: parsed["allow-reaudit"] as boolean,
    now: (parsed.now as string | undefined) ?? null,
  };
}

/** #849: `--now` must be an ISO UTC instant (`YYYY-MM-DDTHH:MM:SS[.mmm]Z`). */
const NOW_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/** The `--now` instant, or a CliArgError. */
export function parseNowArg(text: string): Date {
  const d = new Date(text);
  if (!NOW_RE.test(text) || Number.isNaN(d.getTime()))
    throw new CliArgError(
      `--now must be an ISO UTC instant like 2026-12-24T00:00:00Z, got ${JSON.stringify(text.slice(0, 40))}`,
    );
  return d;
}

/**
 * R2-24 (design 41): theme generation uses no LLM unless asked
 * (`--lineage-llm on` or `PAPERPILOT_LINEAGE_LLM=on`): relations come
 * from Semantic Scholar citation contexts/intents, OpenAlex/S2 reference
 * lists, title versions and the allowlist.
 */
export const THEME_LINEAGE_LLM_DEFAULT: LineageLlmMode = "off";

/** Policy key holding the default `--min-classified-rate`. */
export const POLICY_MIN_CLASSIFIED_RATE_KEY = "theme_min_evidence_classified_rate";

/**
 * The classification-rate threshold: the flag, else the policy file's
 * {@link POLICY_MIN_CLASSIFIED_RATE_KEY}, else 0.8. A missing/unreadable policy
 * falls back to the default; a present but out-of-range value is an error
 * (a typo must not silently disable the gate).
 */
export function resolveMinClassifiedRate(flag: number | null, policyPath: string | null): number {
  const check = (v: number, where: string): number => {
    if (!(Number.isFinite(v) && v >= 0 && v <= 1)) {
      throw new CliArgError(`${where} must be a number in [0, 1], got ${v}`);
    }
    return v;
  };
  if (flag !== null) return check(flag, "--min-classified-rate");
  if (policyPath !== null) {
    let policy: unknown;
    try {
      policy = JSON.parse(readFileSync(policyPath, "utf-8"));
    } catch {
      policy = null;
    }
    if (policy !== null && typeof policy === "object" && POLICY_MIN_CLASSIFIED_RATE_KEY in policy) {
      const raw = (policy as Record<string, unknown>)[POLICY_MIN_CLASSIFIED_RATE_KEY];
      return check(typeof raw === "number" ? raw : Number.NaN, `${POLICY_MIN_CLASSIFIED_RATE_KEY}`);
    }
  }
  return DEFAULT_MIN_CLASSIFIED_RATE;
}

/** Machine-readable outcome of one CLI run (`--result-json`). */
export interface ThemeRunResult {
  schema_version: "theme-run-result-v1";
  theme: string;
  exit_code: number;
  status:
    | "ok"
    | "degraded_classification"
    | "zero_edges"
    | "incomplete"
    | "regression_refused"
    | "error";
  /** Degraded runs only: did any LLM provider report its daily quota exhausted? */
  daily_limit_hit: boolean;
  /** R2-24: whether the run could use an LLM (`off` runs never hit an LLM quota). */
  lineage_llm: "on" | "off";
  classified_rate: number | null;
  classified_edges: number | null;
  total_edges: number | null;
  threshold: number | null;
  /** #702 (#605 D6a): the run's arXiv HTML demand was truncated by the fetch
   * budget (`budgetSkips > 0` in any build attempt). theme-on-demand.yml
   * dispatches one background budget-40 rebuild when a capped new-field run
   * sets this. Lives only here (runner-temp), never in the published lineage,
   * so audited bytes are untouched. */
  arxiv_html_truncated: boolean;
  /** Pages fetched across build attempts (null when arXiv HTML was off). */
  arxiv_html_fetches: number | null;
  /** Pair lookups skipped to the budget across attempts (null when off). */
  arxiv_html_budget_skips: number | null;
  message: string;
  /** #570: where the run's time went (numbers only); absent when no build ran. */
  timing?: CliTiming;
  /** #1152: when each arXiv request held its slot, was sent and finished, and
   * whether the walk used it. Here only: the run summary does not carry it. */
  arxiv_requests?: ArxivRequestRow[];
}

function writeResult(path: string | null, result: ThemeRunResult): void {
  if (path === null) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`, "utf-8");
  } catch (e) {
    process.stderr.write(`warning: cannot write --result-json ${path}: ${(e as Error).message}\n`);
  }
}

/** `--auto-expand` thresholds: fewer than `SPARSE_NODES` nodes OR fewer
 * than `SPARSE_EDGES` edges triggers the retry. */
export const SPARSE_NODES = 15;
export const SPARSE_EDGES = 5;

/** Compute the larger BFS parameters used on the auto-expand retry.
 * Each axis bumps independently: depth never exceeds 3, seeds at least
 * doubles but caps at 12, width adds +4 with a 12 cap. */
export function expandParams(
  depth: number,
  seedsCount: number,
  width: number,
): [number, number, number] {
  return [
    Math.min(3, depth + 1),
    Math.min(12, Math.max(10, seedsCount * 2)),
    Math.min(12, width + 4),
  ];
}

/**
 * Where `.env` lives, as a function of the layout mode — p5-plan.md §2
 * A2 follow-up #19 ("load .env from layout.config"), L10 of the P5
 * tier-A review. Mirrors `layoutFor`'s own `collectConfig()` quirk for
 * `config.yaml` (`packages/core/src/layout/index.ts`): under
 * `"legacy"` it lives one level ABOVE `layout.config`
 * (`paperpilot/.env`, parallel to `paperpilot/data` — byte-identical to
 * this CLI's old hard-coded `join(repoRoot, "paperpilot", ".env")`, so
 * tier A stays inert), and only moves INSIDE `layout.config` under
 * `"p5"` (`data/config/.env`, alongside `config.yaml`). Kept as a local
 * helper (not a new `layoutFor` export) per this task's edit-scope
 * limits; duplicated from `lineage/conference/buildLineageCli.ts`'s own
 * `envFilePath` for the same "each CLI's wiring stays independently
 * readable" reason that module's own doc comment gives.
 */
export function envFilePath(repoRoot: string, mode: LayoutMode = LAYOUT_MODE): string {
  if (mode === "legacy") {
    return join(repoRoot, "paperpilot", ".env");
  }
  return join(layoutFor(repoRoot, mode).config, ".env");
}

/** R2-28 env switches: `on` enables, unset / `off` disables; anything
 * else disables with a warning (these sources only ADD evidence). */
export const ARXIV_HTML_ENV = "PAPERPILOT_ARXIV_HTML";
export const ARXIV_HTML_MAX_ENV = "PAPERPILOT_ARXIV_HTML_MAX_FETCHES";
/** #605: `off` turns the seed-page prefetch off (default on). */
export const ARXIV_HTML_PREFETCH_ENV = "PAPERPILOT_ARXIV_HTML_PREFETCH";
export const CROSSREF_ENV = "PAPERPILOT_CROSSREF_REFERENCES";
export const CROSSREF_MAX_ENV = "PAPERPILOT_CROSSREF_MAX_REQUESTS";
export const DBLP_ENV = "PAPERPILOT_DBLP_VENUES";
export const DBLP_MAX_ENV = "PAPERPILOT_DBLP_MAX_QUERIES";
/** R2-35: ranked descendant search (S2 bulk search + reference check). */
export const S2_DESCENDANT_SEARCH_ENV = "PAPERPILOT_S2_DESCENDANT_SEARCH";
export const S2_DESCENDANT_CANDIDATES_ENV = "PAPERPILOT_S2_DESCENDANT_CANDIDATES";

function switchOn(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  warn: (msg: string) => void,
): boolean {
  const v = (env[name] ?? "").trim().toLowerCase();
  if (v === "" || v === "off") return false;
  if (v === "on") return true;
  warn(`warning: ${name}=${JSON.stringify(env[name])} is not on/off; treated as off`);
  return false;
}

function positiveInt(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
): number {
  const n = Number.parseInt(env[name] ?? "", 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Plain-text GET with the timeout covering the body read (arXiv HTML). */
export const fetchTextImpl: FetchTextLike = async (url, init) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs);
  // A caller that never reads the body (404, 403, 5xx) never clears the
  // timer; unref so it cannot keep the process alive for timeoutMs.
  timer.unref?.();
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: init.method,
      headers: init.headers,
      redirect: "follow",
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
  return {
    status: resp.status,
    headers: resp.headers,
    text: async () => {
      try {
        return await resp.text();
      } finally {
        clearTimeout(timer);
      }
    },
  };
};

const S2_COUNT_RETRY_ENV = "PAPERPILOT_S2_COUNT_RETRY";
/** #562: the `/paper/batch` count retry, on unless `PAPERPILOT_S2_COUNT_RETRY=off`. */
export function s2CountRetryFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): S2CountRetryOptions | null {
  return env[S2_COUNT_RETRY_ENV]?.trim().toLowerCase() === "off" ? null : S2_COUNT_RETRY;
}

/** #854: an offline capture or replay (`PAPERPILOT_OFFLINE_CAPTURE` /
 * `PAPERPILOT_OFFLINE_REPLAY` set and non-empty). */
export function offlineRun(env: Readonly<Record<string, string | undefined>>): boolean {
  return (
    (env[OFFLINE_CAPTURE_ENV] ?? "").trim() !== "" || (env[OFFLINE_REPLAY_ENV] ?? "").trim() !== ""
  );
}

/**
 * #868: the S2 reference-list read-ahead (#669) of this run — on unless
 * `PAPERPILOT_S2_READAHEAD=off`, and never in an offline capture / replay.
 * The read-ahead sends only inside idle windows of the walk measured on the
 * clock (arXiv pacer waits, 429 backoff sleeps; `noteWalkIdle`,
 * `S2_READ_AHEAD_MARGIN_MS`), and which queued papers it reaches before the
 * walk takes them over depends on how long those windows really last. A
 * replay answers at once and waits differently from the networked capture,
 * so it sent read-ahead requests the capture never sent (mixture-of-experts
 * and vision-transformer in snapshot `acc5-20261223`, many S2 429s = many
 * backoff windows: exit 7). Without it the walk sends each list itself; the
 * output is the same (a read-ahead answer only stands in for the walk's own
 * request, #669), only slower.
 */
export function s2ReadAheadForRun(env: Readonly<Record<string, string | undefined>>): boolean {
  return s2ReadAheadEnabled({ ...env }) && !offlineRun(env);
}

/**
 * #1152: read the seeds stage's surveys ahead (`seedsOverlap.ts`) — on unless
 * `PAPERPILOT_SEEDS_OVERLAP=off`, and never in an offline capture / replay
 * (it needs the S2 read-ahead, which is off there: {@link s2ReadAheadForRun}).
 */
export function seedsOverlapForRun(env: Readonly<Record<string, string | undefined>>): boolean {
  return s2ReadAheadForRun(env) && seedsOverlapEnabled(env);
}

/**
 * #1037: hand the descendants' pairs to the S2 read-ahead before the
 * ancestors walk — only with `PAPERPILOT_S2_READAHEAD_EARLY_DESCENDANTS=on`
 * (default off; no workflow sets it, a shadow Container run sets it with
 * the start body feature `s2_readahead_early`), only while the read-ahead
 * itself runs, and never in an offline capture / replay (same reason as
 * {@link s2ReadAheadForRun}: which requests it sends depends on the clock).
 */
export function s2EarlyDescendantsForRun(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return s2ReadAheadForRun(env) && s2ReadAheadEarlyEnabled(env);
}

/**
 * #1161: the night-time store of S2 reference lists — only with
 * `PAPERPILOT_S2_STORE=on` (default off; no workflow sets it, a shadow
 * Container run sets it with the start body feature `s2_store`), and never in
 * an offline capture / replay, whose answers are the frozen ones.
 */
export function s2RefStoreForRun(
  env: Readonly<Record<string, string | undefined>>,
): HttpS2RefStore | null {
  if (!s2RefStoreEnabled(env) || offlineRun(env)) return null;
  return new HttpS2RefStore({ logger: { warn: (msg) => process.stderr.write(`${msg}\n`) } });
}

/**
 * R2-28: the opt-in evidence sources of {@link BuildThemeLineageDeps}
 * (arXiv HTML contexts, Crossref reference lists, DBLP venues) from the
 * environment. All default to off; each is bounded per run.
 */
const S2_EXPANSION_RETRY_ENV = "PAPERPILOT_S2_EXPANSION_RETRY";
/** 45 s then 90 s per unanswered expansion, 8 min of waiting per build. */
export const S2_EXPANSION_RETRY = {
  delaysMs: [45_000, 90_000],
  budgetMs: 8 * 60_000,
} as const;

export function optInEvidenceDeps(
  env: Readonly<Record<string, string | undefined>>,
  cacheDir: string,
  contact: string | null,
  warn: (msg: string) => void = (m) => process.stderr.write(`${m}\n`),
): Pick<
  BuildThemeLineageDeps,
  "arxivHtml" | "crossref" | "dblpVenues" | "s2DescendantSearch" | "s2ExpansionRetry"
> {
  return {
    // R2-52: on by default (the keyless S2 429 storms are what fail an
    // expansion); `PAPERPILOT_S2_EXPANSION_RETRY=off` disables it.
    s2ExpansionRetry:
      env[S2_EXPANSION_RETRY_ENV]?.trim().toLowerCase() === "off" ? null : S2_EXPANSION_RETRY,
    s2DescendantSearch: switchOn(env, S2_DESCENDANT_SEARCH_ENV, warn)
      ? {
          candidates: positiveInt(env, S2_DESCENDANT_CANDIDATES_ENV, DEFAULT_DESCENDANT_CANDIDATES),
        }
      : null,
    arxivHtml: switchOn(env, ARXIV_HTML_ENV, warn)
      ? {
          cachePath: join(cacheDir, ARXIV_HTML_FILENAME),
          fetchText: fetchTextImpl,
          maxFetches: positiveInt(env, ARXIV_HTML_MAX_ENV, DEFAULT_MAX_FETCHES),
          contact,
          // #605: one 15 s pacer for every arxiv.org request of the process
          // (the auto-expand retry builds a second source), and the seeds'
          // pages requested in idle slots (`=off` disables the prefetch).
          // #854: never in an offline capture / replay — how far the
          // prefetch gets before the walk overtakes it depends on timing,
          // so a replay could ask for a page the capture never fetched
          // (exit 7). Without it the requests follow the walk alone; the
          // output is the same (a prefetched page only stands in for the
          // walk's own request of it).
          pacer: processArxivPacer(),
          prefetchSeeds:
            env[ARXIV_HTML_PREFETCH_ENV]?.trim().toLowerCase() !== "off" && !offlineRun(env),
        }
      : null,
    crossref: switchOn(env, CROSSREF_ENV, warn)
      ? {
          cachePath: join(cacheDir, CROSSREF_FILENAME),
          mailto: contact,
          maxRequests: positiveInt(env, CROSSREF_MAX_ENV, CROSSREF_DEFAULT_MAX_REQUESTS),
        }
      : null,
    dblpVenues: switchOn(env, DBLP_ENV, warn)
      ? {
          cachePath: join(cacheDir, DBLP_FILENAME),
          maxQueries: positiveInt(env, DBLP_MAX_ENV, DBLP_DEFAULT_MAX_QUERIES),
          contact,
        }
      : null,
  };
}

/** Exported for tests (the M6 fetch-timeout-covers-body-read fix lives in
 * the `fetchImpl` this builds); production callers rely on the
 * `runThemeCli` default. */
export function defaultDeps(
  repoRoot: string = DEFAULT_REPO_ROOT,
  offline: OfflineDepsOverrides | null = null,
): BuildThemeLineageDeps {
  const layout = layoutFor(repoRoot);
  const docsRoot = layout.published;
  // #758: an offline capture/replay session may redirect the cache (a
  // replay works on a temp copy of the snapshot) and fixes the wall clock.
  const cacheDir = offline?.cacheDir ?? lineageCacheDir(layout);
  const env = loadEnv(envFilePath(repoRoot));
  const rawFetchImpl: (url: string, init: FetchInit) => Promise<HttpResponseLike> = async (
    url,
    init,
  ) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), init.timeoutMs);
    // A caller that never reads the body (404, 403, 5xx) never clears the
    // timer; unref so it cannot keep the process alive for timeoutMs.
    timer.unref?.();
    let resp: Response;
    try {
      resp = await fetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      throw e;
    }
    // M6 (review, LOW): `json()` is lazy — the caller reads the body
    // AFTER this function returns. Clearing the abort timer here (right
    // after the response HEADERS arrive, in a `finally` around only the
    // `fetch()` call above) would leave the body read with no timeout at
    // all: a server that sends headers promptly and then stalls the body
    // stream could hang the build forever. The timer must stay armed —
    // and the same `AbortController` still cover — the body read too, so
    // it's cleared from INSIDE the `json()` thunk once that read settles,
    // not before the caller even gets a chance to call it.
    return {
      status: resp.status,
      // Exposed so 429 handling can honour Retry-After / x-ratelimit-reset-*.
      headers: resp.headers,
      json: async () => {
        try {
          return await resp.json();
        } finally {
          clearTimeout(timer);
        }
      },
    };
  };
  // R2-19: OpenAlex key + daily-budget breaker; one summary line on exit.
  // #626: OpenAlex read-ahead UNDER the gate (budget, memo and counters
  // still see every request in walk order). PAPERPILOT_OPENALEX_PREFETCH=off
  // sends each request when it is consumed, as before.
  const prefetch = openalexPrefetchFromEnv(process.env, rawFetchImpl);
  const { fetchImpl, gate } = installOpenAlexGate(prefetch?.fetchImpl ?? rawFetchImpl, {
    apiKey: env.openalexApiKey,
  });
  prefetch?.attachGate(gate);
  // #570: how long the run waited on OpenAlex (send to response headers,
  // summed over requests) and on the embedding model.
  let openalexMs = 0;
  const timedFetchImpl: typeof fetchImpl = async (url, init) => {
    if (!isOpenAlexUrl(url)) return fetchImpl(url, init);
    const startedAt = performance.now();
    try {
      return await fetchImpl(url, init);
    } finally {
      openalexMs += performance.now() - startedAt;
    }
  };
  const topicEmbedder = new CachedTopicEmbedder(
    ((inner) =>
      // #758: in a replay an unreadable model fails the run (exit 7)
      // instead of quietly switching the topic gate to the term rule.
      offline?.onModelUnavailable ? failClosedEmbedder(inner, offline.onModelUnavailable) : inner)(
      createTransformersEmbedder({
        modelCacheDir: offline?.modelCacheDir ?? join(cacheDir, "models"),
        ...(offline !== null && !offline.allowRemoteModels ? { allowRemoteModels: false } : {}),
        // #776: the model runs in a worker thread; say so if it falls
        // back to the main thread.
        logger: { warn: (msg) => process.stderr.write(`${msg}\n`) },
      }),
    ),
    join(cacheDir, "embeddings"),
  );
  return {
    fetchImpl: timedFetchImpl,
    timingProbes: [
      () => ({
        openalex_calls: gate.stats.calls,
        openalex_429: gate.stats.status429,
        openalex_ms: openalexMs,
        embedding_texts: topicEmbedder.misses,
        embedding_ms: topicEmbedder.modelMs,
      }),
    ],
    openalexPrefetch: prefetch,
    // #1152: PAPERPILOT_SEEDS_OVERLAP=off reads the surveys one by one.
    seedsOverlap: seedsOverlapForRun(process.env),
    // #644: the topic-gate pool's S2 abstract fallback in one batch ahead.
    // PAPERPILOT_S2_ABSTRACT_PREFETCH=off asks per list, as before.
    s2AbstractPrefetch: s2AbstractPrefetchEnabled(process.env),
    // R2-77 (#674): influential classics the citation ceiling kept out.
    // PAPERPILOT_INFLUENTIAL_CLASSICS=off disables the pass.
    influentialClassics: influentialClassicsEnabled(process.env),
    // #689: no arXiv HTML for the classics' citing-node pairs by default.
    influentialClassicsArxivMaxFetches: classicsArxivMaxFetches(process.env),
    cacheDir,
    ...(offline !== null ? { wallClockNow: offline.wallClockNow } : {}),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    email: env.openalexEmail,
    docsRoot,
    identityAliasesPath: join(docsRoot, "identity-aliases-v1.json"),
    githubCachePath: join(cacheDir, "github_stars.json"),
    githubToken: env.githubToken,
    classificationCachePath:
      offline !== null ? join(cacheDir, "classifications.json") : classificationsCache(layout),
    githubApiDeps: { fetchImpl: timedFetchImpl },
    // R2-36: publish max(OpenAlex, Semantic Scholar) citation counts.
    // PAPERPILOT_S2_CITATION_COUNTS=off keeps OpenAlex counts only.
    s2CitationCounts:
      (process.env.PAPERPILOT_S2_CITATION_COUNTS ?? "").toLowerCase() === "off"
        ? null
        : {
            cachePath: join(cacheDir, S2_COUNT_FILENAME),
            // #562: refetch a failed chunk once after 30 s (<= 60 s per build);
            // PAPERPILOT_S2_COUNT_RETRY=off disables it.
            retry: s2CountRetryFromEnv(process.env),
          },
    // R2-10 (design 41 D6): Semantic Scholar citation contexts first.
    // PAPERPILOT_S2_RELATIONS=off restores the pre-R2-10 path.
    s2Citations:
      (process.env.PAPERPILOT_S2_RELATIONS ?? "").toLowerCase() === "off"
        ? null
        : {
            cachePath: join(cacheDir, S2_REFERENCES_FILENAME),
            // #669: PAPERPILOT_S2_READAHEAD=off sends each list when the walk asks.
            // #868: never in an offline capture / replay (s2ReadAheadForRun).
            readAhead: s2ReadAheadForRun(process.env),
            // #1037: default off; never offline (s2EarlyDescendantsForRun).
            earlyDescendants: s2EarlyDescendantsForRun(process.env),
            // #1161: default off; never offline (s2RefStoreForRun).
            refStore: s2RefStoreForRun(process.env),
            apiKey: env.s2ApiKey,
          },
    // R2-28: arXiv HTML contexts / Crossref lists / DBLP venues (opt-in).
    ...optInEvidenceDeps(
      process.env,
      cacheDir,
      (process.env.PAPERPILOT_CONTACT_EMAIL ?? "").trim() || env.openalexEmail || null,
    ),
    // R2-11: vectors and model files live under the (git-ignored) lineage
    // cache; CI keeps both in the Actions cache (regen-themes.yml,
    // theme-on-demand.yml).
    topicEmbedder,
    buildProvider: () =>
      buildProvider(
        {
          env,
          ambientEnv: process.env,
          fetchImpl,
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          // Surface why an LLM call failed (status code) in the CI log;
          // without it every failure silently falls back to the heuristic.
          logger: { warn: (msg) => process.stderr.write(`${msg}\n`) },
        },
        // R2-6 (design 41 D2): Groq first, Gemini when Groq latches or
        // returns nothing for a pair — whichever keys are configured.
        // R2-20: the citation-context prompt asks the cheaper Groq context
        // model first (PAPERPILOT_GROQ_CONTEXT_MODEL, default gpt-oss-20b).
        { fallback: true, contextModelRouting: true },
      ),
    logger: {
      warn: (msg) => process.stderr.write(`${msg}\n`),
      info: (msg) => process.stderr.write(`${msg}\n`),
    },
  };
}

export interface RunThemeCliOptions {
  deps?: BuildThemeLineageDeps;
  /** Test-only override for `buildThemeLineage` itself (mirrors the
   * Python test suite's `monkeypatch.setattr(build_theme_lineage,
   * "build_theme_lineage", fake_build)` — lets auto-expand/retry tests
   * control exactly what each of the (up to two) build attempts
   * returns/throws without driving the full pipeline through fake
   * network fixtures). Defaults to the real `buildThemeLineage`. */
  buildFn?: typeof buildThemeLineage;
  /** Policy file holding the default `--min-classified-rate` and the
   * publication gate (R2-37 guard / auto-expand trigger); `null` = built-in
   * defaults. Defaults to the repo's `lineage-quality-policy-v1.json`. */
  policyPath?: string | null;
  /** R2-37: golden fixtures for the published theme's tier; `null` = none.
   * Defaults to the repo's `lineage-audit-fixtures-v1.json`. */
  fixturesPath?: string | null;
}

function readBytesOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

/** The CLI's `.env` file variables (`{}` when absent or unreadable). */
export function envFileVars(repoRoot: string = DEFAULT_REPO_ROOT): Record<string, string> {
  try {
    const p = envFilePath(repoRoot);
    return existsSync(p) ? parseDotenv(readFileSync(p, "utf-8")) : {};
  } catch {
    return {};
  }
}

/** #758: which credential/contact variables the effective environment
 * sets — `process.env` over the CLI's `.env` file, as `loadEnv` merges them.
 * Presence only; the capture manifest never sees a value. */
export function credentialPresence(
  repoRoot: string = DEFAULT_REPO_ROOT,
): (name: string) => boolean {
  let fileVars: Record<string, string> | null = null;
  return (name) => {
    const fromEnv = process.env[name];
    if (fromEnv !== undefined) return fromEnv.trim() !== "";
    if (fileVars === null) fileVars = envFileVars(repoRoot);
    return (fileVars[name] ?? "").trim() !== "";
  };
}

/** #758 hardening: the credentials of the effective environment
 * (`process.env` over `.env`) — every {@link OFFLINE_CREDENTIAL_ENVS} name
 * plus any name that looks like a credential — as name + value. Held in
 * memory only, so a capture can prove none of them was written into its
 * snapshot; a hit is reported by NAME (#763 review), never by value. */
export function credentialValues(
  repoRoot: string = DEFAULT_REPO_ROOT,
): () => { name: string; value: string }[] {
  return () => {
    const fileVars = envFileVars(repoRoot);
    const looksSecret = /(KEY|TOKEN|SECRET|PASSWORD|EMAIL|MAILTO)/i;
    const out = new Map<string, { name: string; value: string }>();
    for (const src of [fileVars, process.env]) {
      for (const [name, value] of Object.entries(src)) {
        if (typeof value !== "string" || value.trim() === "") continue;
        if (
          (OFFLINE_CREDENTIAL_ENVS as readonly string[]).includes(name) ||
          looksSecret.test(name)
        ) {
          out.set(`${name}\u0000${value.trim()}`, { name, value: value.trim() });
        }
      }
    }
    return [...out.values()];
  };
}

/** #758 hardening: argv as recorded in a snapshot manifest — the parsed
 * options with the per-machine paths (`--output`, `--result-json`) dropped,
 * so a runner and a Container replaying the same build compare equal. */
export function normalizeThemeArgv(argv: readonly string[]): unknown {
  const { now, allowLeftOut, ...args } = parseArgs(argv);
  // #849: `now` only when given, so snapshots captured before `--now`
  // existed still compare equal to a replay without it. #916: the same for
  // `allowLeftOut` — a key that is always present would refuse (argv
  // differs, exit 2) every snapshot captured before `--allow-left-out`.
  // A field added to ThemeCliArgs later must follow this rule too (pinned
  // by allowLeftOutArgv916.test.ts against a pre-#916 manifest argv).
  return {
    ...args,
    output: null,
    resultJson: null,
    ...(now == null ? {} : { now }),
    ...(allowLeftOut ? { allowLeftOut: true } : {}),
  };
}

/** #758: a replay that missed the snapshot overwrites `--result-json` with
 * exit 7 / `error`, whatever the build itself reported. */
function markOfflineMiss(argv: readonly string[], message: string): void {
  let path: string | null = null;
  try {
    path = parseArgs(argv).resultJson;
  } catch {
    return;
  }
  if (path === null) return;
  let prior: Partial<ThemeRunResult> = {};
  try {
    prior = JSON.parse(readFileSync(path, "utf-8")) as Partial<ThemeRunResult>;
  } catch {
    prior = {};
  }
  writeResult(path, {
    schema_version: "theme-run-result-v1",
    theme: prior.theme ?? "",
    daily_limit_hit: false,
    lineage_llm: prior.lineage_llm ?? "off",
    classified_rate: null,
    classified_edges: null,
    total_edges: null,
    threshold: null,
    arxiv_html_truncated: prior.arxiv_html_truncated ?? false,
    arxiv_html_fetches: prior.arxiv_html_fetches ?? null,
    arxiv_html_budget_skips: prior.arxiv_html_budget_skips ?? null,
    exit_code: EXIT_OFFLINE_MISS,
    status: "error",
    message: message.slice(0, 500),
  });
}

/** Run the theme-lineage CLI; returns the process exit code. Never
 * throws — every failure path is mapped to a stderr message + exit
 * code, mirroring Python `main()`'s `try`/`except` ladder.
 *
 * #758 (design 56 stage 2): `PAPERPILOT_OFFLINE_CAPTURE=<dir>` records a
 * snapshot of the run, `PAPERPILOT_OFFLINE_REPLAY=<dir>` rebuilds from one
 * with no network (exit 7 when it asks for anything the snapshot lacks); see
 * `../shared/offlineReplay.ts`. Neither set (or `options.deps` given) = the
 * unchanged path. */
export async function runThemeCli(
  argv: readonly string[],
  options: RunThemeCliOptions = {},
): Promise<number> {
  if (options.deps !== undefined) return runThemeCliOnline(argv, options);
  // #849: `--now` pins the capture's clock (and must equal it on replay:
  // it is part of the recorded argv). Parse errors other than --now's are
  // reported by the online path below.
  let now: Date | null = null;
  let nowArg: string | null = null;
  try {
    nowArg = parseArgs(argv).now ?? null;
  } catch {
    nowArg = null;
  }
  if (nowArg !== null) {
    try {
      now = parseNowArg(nowArg);
    } catch (e) {
      process.stderr.write(`error: ${(e as Error).message}\n`);
      return 2;
    }
  }
  let session: OfflineSession | null;
  try {
    session = startOfflineSession({
      ...(now !== null ? { now: () => new Date((now as Date).getTime()) } : {}),
      cacheDir: lineageCacheDir(layoutFor(DEFAULT_REPO_ROOT)),
      credentialPresent: credentialPresence(DEFAULT_REPO_ROOT),
      credentialValues: credentialValues(DEFAULT_REPO_ROOT),
      fileEnv: () => envFileVars(DEFAULT_REPO_ROOT),
      argv,
      normalizeArgv: normalizeThemeArgv,
      gitSha: resolveGitSha(process.env, DEFAULT_REPO_ROOT),
    });
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 2;
  }
  if (session === null) {
    if (now !== null) {
      // A pinned clock outside a capture/replay would publish a build that
      // claims another date: refused.
      process.stderr.write(
        "error: --now is only accepted with PAPERPILOT_OFFLINE_CAPTURE or PAPERPILOT_OFFLINE_REPLAY\n",
      );
      return 2;
    }
    return runThemeCliOnline(argv, options);
  }
  let code = 2;
  let replayTrace: { recorder: EmbeddingTraceRecorder; path: string | null } | null = null;
  let prevObserver: ReturnType<typeof setTopicGateDecisionObserver> = null;
  try {
    const deps = defaultDeps(DEFAULT_REPO_ROOT, session.deps);
    // #860: a replay counts the vectors it had to compute itself and, when
    // a run wrapper asks for it, records how the topic gate used them (the
    // wrapper then measures the drift of this machine's model).
    if (session.mode === "replay" && deps.topicEmbedder instanceof CachedTopicEmbedder) {
      const path = (process.env[EMBEDDING_TRACE_ENV] ?? "").trim();
      replayTrace = {
        recorder: new EmbeddingTraceRecorder(deps.topicEmbedder),
        path: path === "" ? null : path,
      };
      deps.topicEmbedder = replayTrace.recorder;
      if (replayTrace.path !== null)
        prevObserver = setTopicGateDecisionObserver(replayTrace.recorder.decision);
    }
    code = await runThemeCliOnline(argv, { ...options, deps });
  } finally {
    if (replayTrace !== null) {
      if (replayTrace.path !== null) setTopicGateDecisionObserver(prevObserver);
      process.stderr.write(
        `offline replay: ${replayTrace.recorder.recomputed} embedding vector(s) computed by this machine's model (not frozen in the snapshot)\n`,
      );
      if (replayTrace.path !== null) {
        try {
          replayTrace.recorder.write(replayTrace.path);
        } catch (e) {
          process.stderr.write(
            `offline replay: could not write the embedding trace (${(e as Error).message}); no drift report\n`,
          );
        }
      }
    }
    code = session.finish(code);
  }
  if (code === EXIT_OFFLINE_MISS) {
    const first = session.misses()[0];
    markOfflineMiss(
      argv,
      `offline replay: ${session.misses().length} request(s) not in the snapshot${first ? ` (first: ${first.method} ${first.url})` : ""}`,
    );
  }
  return code;
}

async function runThemeCliOnline(
  argv: readonly string[],
  options: RunThemeCliOptions = {},
): Promise<number> {
  let args: ThemeCliArgs;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof CliArgError) {
      process.stderr.write(`error: ${e.message}\n`);
      return 2;
    }
    throw e;
  }

  if (args.topicMinSupport < 0) {
    process.stderr.write("error: --topic-min-support must be >= 0 (0 = support admission off)\n");
    return 2;
  }

  try {
    sanitizeTheme(args.theme);
  } catch (exc) {
    process.stderr.write(`error: ${(exc as Error).message}\n`);
    return 2;
  }

  let lineageLlm: "on" | "off";
  try {
    lineageLlm = resolveLineageLlm(args.lineageLlm, process.env, THEME_LINEAGE_LLM_DEFAULT);
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 2;
  }
  if (lineageLlm === "off" && args.llmStrict !== "off") {
    process.stderr.write(
      `lineage-llm: off — --llm-strict ${args.llmStrict} ignored (API evidence only; set ${LINEAGE_LLM_ENV}=on or --lineage-llm on to use the LLM)\n`,
    );
  }

  const policyPath =
    options.policyPath === undefined
      ? qualityPolicy(layoutFor(DEFAULT_REPO_ROOT))
      : options.policyPath;
  let minClassifiedRate: number;
  try {
    minClassifiedRate = resolveMinClassifiedRate(args.minClassifiedRate, policyPath);
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 2;
  }

  // #702 (#605 D6a): each build attempt's arXiv HTML stats (the auto-expand
  // retry builds a second source). Truncated when ANY attempt's demand was
  // cut by the budget; the counters are summed for observability.
  const arxivAttempts: ArxivHtmlStats[] = [];
  const result = (
    exitCode: number,
    status: ThemeRunResult["status"],
    message: string,
    degraded?: DegradedClassificationError,
  ): number => {
    const arxivOff = arxivAttempts.length === 0;
    const cliTiming = timing.snapshot();
    const arxivRequests = timing.arxivRequests();
    writeResult(args.resultJson, {
      schema_version: "theme-run-result-v1",
      theme: args.theme,
      exit_code: exitCode,
      status,
      daily_limit_hit: degraded?.dailyLimitHit ?? false,
      lineage_llm: lineageLlm,
      classified_rate: degraded?.rate.ratio ?? null,
      classified_edges: degraded?.rate.classified ?? null,
      total_edges: degraded?.rate.total ?? null,
      threshold: degraded ? degraded.threshold : null,
      arxiv_html_truncated: arxivAttempts.some((s) => s.budgetSkips > 0),
      arxiv_html_fetches: arxivOff ? null : arxivAttempts.reduce((a, s) => a + s.fetches, 0),
      arxiv_html_budget_skips: arxivOff
        ? null
        : arxivAttempts.reduce((a, s) => a + s.budgetSkips, 0),
      message: message.slice(0, 500),
      ...(cliTiming !== null ? { timing: cliTiming } : {}),
      ...(arxivRequests.length > 0 ? { arxiv_requests: arxivRequests } : {}),
    });
    return exitCode;
  };
  const degradedExit = (exc: DegradedClassificationError): number => {
    // stdout so the `::error::` annotation reaches the Actions log as a
    // workflow command; the detail lines follow it.
    process.stdout.write(`${exc.report()}\n`);
    return result(EXIT_DEGRADED_CLASSIFICATION, "degraded_classification", exc.message, exc);
  };

  const baseDeps = options.deps ?? defaultDeps();
  // #702 (#605 D6a): collect each attempt's arXiv stats without mutating the
  // caller's deps; preserve any onStats the caller already set.
  const attemptDeps: BuildThemeLineageDeps =
    baseDeps.arxivHtml == null
      ? baseDeps
      : {
          ...baseDeps,
          arxivHtml: {
            ...baseDeps.arxivHtml,
            onStats: (s) => {
              arxivAttempts.push({ ...s });
              baseDeps.arxivHtml?.onStats?.(s);
            },
          },
        };
  const build = options.buildFn ?? buildThemeLineage;
  // #570: one collector for every build attempt of this run.
  const timing = new RunTimingCollector();
  for (const probe of baseDeps.timingProbes ?? []) timing.addProbe(probe);
  const deps: BuildThemeLineageDeps = { ...attemptDeps, timing };

  // R2-37: what is published for this theme now, and the guard that keeps
  // a rebuild from replacing it with a blocked or much smaller graph.
  const slug = themeSlug(sanitizeTheme(args.theme));
  let targetPath: string;
  try {
    targetPath = args.output ?? themeLineagePath(deps.docsRoot, slug);
  } catch (e) {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    return 2;
  }
  const guardCtx = loadGuardContext({
    policyPath,
    fixturesPath:
      options.fixturesPath === undefined
        ? auditFixtures(layoutFor(DEFAULT_REPO_ROOT))
        : options.fixturesPath,
    minClassifiedRate,
    now: deps.wallClockNow,
  });
  const published = publishedTheme(readBytesOrNull(targetPath), slug, guardCtx);
  if (published !== null) {
    process.stderr.write(
      `publish guard: published ${slug} is ${published.tier} (${published.nodeCount} nodes / ${published.edgeCount} edges, depth ${published.depth ?? "?"}, ${published.seedCount} seeds)\n`,
    );
  }
  const publishGuard = (text: string): string | null =>
    regressionRefusal(
      published,
      evaluateTheme(Buffer.from(text, "utf-8"), slug, guardCtx, { withAudit: true }),
      { allowShrink: args.allowShrink, allowReaudit: args.allowReaudit },
    );
  const refusedExit = (exc: RegressionRefusedError): number => {
    process.stdout.write(`::error::theme ${JSON.stringify(args.theme)}: ${exc.message}\n`);
    return result(EXIT_REGRESSION_REFUSED, "regression_refused", exc.message);
  };
  /** Exit for the LAST attempt's failure (published file untouched). */
  const failureExit = (exc: unknown): number => {
    if (exc instanceof DegradedClassificationError) return degradedExit(exc);
    if (exc instanceof RegressionRefusedError) return refusedExit(exc);
    if (exc instanceof ZeroEdgeBuildError) {
      process.stderr.write(`0 edges produced; published artifact left untouched: ${exc.message}\n`);
      return result(3, "zero_edges", exc.message);
    }
    if (exc instanceof IncompleteBuildError) {
      process.stderr.write(
        `incomplete build; published artifact left untouched: ${(exc as Error).message}\n`,
      );
      return result(4, "incomplete", (exc as Error).message);
    }
    process.stderr.write(`error: ${(exc as Error).message}\n`);
    return result(2, "error", (exc as Error).message);
  };

  const attempt = (depth: number, seedsCount: number, width: number): Promise<string> =>
    build(
      {
        theme: args.theme,
        depth,
        seedsCount,
        width,
        sinceYear: args.sinceYear,
        output: args.output,
        useOpenalexFallback: args.useOpenalexFallback,
        llmStrict: args.llmStrict,
        primarySource: args.primarySource,
        allowIncomplete: args.allowIncomplete,
        allowLeftOut: args.allowLeftOut,
        // The CLI is the one caller that treats 0 edges as a failure.
        allowEdgeless: false,
        topicScope: { gate: args.topicGate, minSupport: args.topicMinSupport },
        topicEmbedding: args.topicEmbedding,
        minClassifiedRate,
        contextBatchSize: contextBatchSizeFromEnv(process.env.PAPERPILOT_CONTEXT_BATCH_SIZE),
        lineageLlm,
        publishGuard,
      },
      deps,
    );

  // R2-37 parameter parity: a theme published from an auto-expanded build
  // (meta.depth above the requested depth) is rebuilt at the expanded
  // parameters directly, as it was created.
  let [depth, seedsCount, width] = [args.depth, args.seedsCount, args.width];
  let expanded = false;
  if (
    args.matchPublished &&
    published !== null &&
    published.depth !== null &&
    published.depth > args.depth
  ) {
    [depth, seedsCount, width] = expandParams(args.depth, args.seedsCount, args.width);
    expanded = true;
    process.stderr.write(
      `match-published: published build has depth ${published.depth}; building with --depth ${depth} --seeds ${seedsCount} --width ${width}\n`,
    );
  }
  const mayExpand = (args.autoExpand || args.matchPublished) && !expanded;

  /** Why the written first pass should be rebuilt larger (null = keep it). */
  const expandReason = (bytes: Buffer): string | null => {
    const v = evaluateTheme(bytes, slug, guardCtx);
    if (
      args.autoExpand &&
      !args.deferSparseExpansion &&
      (v.nodeCount < SPARSE_NODES || v.edgeCount < SPARSE_EDGES)
    ) {
      return `first pass ${v.nodeCount} nodes / ${v.edgeCount} edges below (${SPARSE_NODES} / ${SPARSE_EDGES})`;
    }
    if (v.tier === "blocked") {
      return `first pass (${v.nodeCount} nodes / ${v.edgeCount} edges) would be blocked by the publication gate (${v.failed.join("; ")})`;
    }
    return null;
  };

  let outPath: string | null = null;
  let retryReason: string | null = null;
  try {
    outPath = await attempt(depth, seedsCount, width);
  } catch (exc) {
    if (exc instanceof DegradedClassificationError || !mayExpand) {
      // No auto-expand retry on a degraded build: a bigger graph needs
      // MORE classifications from the evidence source that just failed.
      return failureExit(exc);
    }
    if (exc instanceof ZeroEdgeBuildError) {
      retryReason = "first pass produced 0 edges";
    } else if (exc instanceof RegressionRefusedError) {
      retryReason = `first pass refused by the publish guard (${exc.message})`;
    } else {
      return failureExit(exc);
    }
  }

  // The first pass is on disk: rebuild larger when it is sparse or would
  // not be published.
  let initialBytes: Buffer | null = null;
  if (outPath !== null && mayExpand) {
    initialBytes = readBytesOrNull(outPath);
    retryReason = expandReason(initialBytes ?? Buffer.from("{}"));
  }

  if (retryReason !== null) {
    const [d2, s2, w2] = expandParams(args.depth, args.seedsCount, args.width);
    process.stderr.write(
      `auto-expand: ${retryReason}; retrying with --depth ${d2} --seeds ${s2} --width ${w2}\n`,
    );
    try {
      const retryPath = await attempt(d2, s2, w2);
      outPath = retryPath;
      // LIN-18: never trade a publishable first pass for a blocked retry.
      if (initialBytes !== null) {
        const before = evaluateTheme(initialBytes, slug, guardCtx);
        const after = evaluateTheme(
          readBytesOrNull(retryPath) ?? Buffer.from("{}"),
          slug,
          guardCtx,
        );
        if (after.tier === "blocked" && before.tier !== "blocked") {
          atomicWriteText(retryPath, initialBytes.toString("utf-8"));
          process.stderr.write(
            `auto-expand retry would be blocked (${after.failed.join("; ")}); keeping the initial lineage\n`,
          );
        }
      }
    } catch (exc) {
      if (outPath === null) return failureExit(exc);
      const why =
        exc instanceof DegradedClassificationError
          ? "was classification-degraded"
          : exc instanceof ZeroEdgeBuildError
            ? "produced 0 edges"
            : exc instanceof IncompleteBuildError
              ? "hit an incomplete fetch"
              : exc instanceof RegressionRefusedError
                ? "was refused by the publish guard"
                : "failed";
      process.stderr.write(
        `auto-expand retry ${why}; keeping the initial lineage: ${(exc as Error).message}\n`,
      );
    }
  }
  if (outPath === null) return result(2, "error", "no build written");

  let payload: { edges?: unknown[] };
  try {
    payload = JSON.parse(readFileSync(outPath, "utf-8"));
  } catch (exc) {
    process.stderr.write(
      `error: cannot re-read just-written ${outPath}: ${(exc as Error).message}\n`,
    );
    return result(2, "error", `cannot re-read just-written ${outPath}`);
  }
  if (!payload.edges || payload.edges.length === 0) {
    process.stderr.write(
      "warning: 0 edges produced; published artifact left untouched. Re-run after LLM quota resets (see issue #45).\n",
    );
    return result(3, "zero_edges", "0 edges produced");
  }
  return result(0, "ok", `wrote ${outPath}`);
}

/** What the drained-run guard needs to record a `status=error` result JSON
 * when the build never settles (#697, follow-up to run 47642802294): the
 * `--result-json` path and theme the CLI was invoked with, so the regen
 * workflow's `regenPendingCli` still sees the failed theme instead of a
 * missing file. */
export interface DrainedRunFallback {
  resultJson: string | null;
  theme: string;
  lineageLlm: "on" | "off";
}

/**
 * Run 47642802294: an awaited promise that can never settle (nothing left
 * on the event loop) made Node exit 0 mid-build, before the write, and the
 * workflow published the OLD lineage as a success. Node fires `beforeExit`
 * only when the loop is empty, so an unsettled run there is such a hang:
 * fail it loudly instead (exit 2, nothing written).
 *
 * #697: a drained (or rejected) run also writes a `status=error` result JSON
 * when `fallback` carries the `--result-json` path, so `regenPendingCli`
 * records the theme rather than seeing no file at all; the rejection path
 * prints the stack to stderr. A settled run keeps its own result (written by
 * `runThemeCli`) — the fallback never overwrites it.
 */
export function guardDrainedEventLoop(
  run: Promise<number>,
  proc: Pick<NodeJS.Process, "once" | "exitCode"> & {
    stdout: { write: (s: string) => unknown };
    stderr: { write: (s: string) => unknown };
  } = process,
  fallback: DrainedRunFallback | null = null,
): void {
  let settled = false;
  const writeFallback = (message: string): void => {
    if (fallback === null || fallback.resultJson === null) return;
    writeResult(fallback.resultJson, {
      schema_version: "theme-run-result-v1",
      theme: fallback.theme,
      exit_code: 2,
      status: "error",
      daily_limit_hit: false,
      lineage_llm: fallback.lineageLlm,
      classified_rate: null,
      classified_edges: null,
      total_edges: null,
      threshold: null,
      arxiv_html_truncated: false,
      arxiv_html_fetches: null,
      arxiv_html_budget_skips: null,
      message: message.slice(0, 500),
    });
  };
  run.then(
    (code) => {
      settled = true;
      proc.exitCode = code;
    },
    (exc) => {
      settled = true;
      proc.stdout.write(`::error::theme lineage CLI failed: ${String(exc)}\n`);
      proc.stderr.write(`${(exc as Error | null)?.stack ?? String(exc)}\n`);
      writeFallback(`theme lineage CLI rejected: ${String(exc)}`);
      proc.exitCode = 2;
    },
  );
  proc.once("beforeExit", () => {
    if (settled) return;
    proc.stdout.write(
      "::error::theme lineage build stopped mid-run: the event loop drained with the build unfinished (a promise never settled); nothing was written\n",
    );
    writeFallback(
      "the event loop drained with the build unfinished (a promise never settled); nothing was written",
    );
    proc.exitCode = 2;
  });
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  // #697: give the guard the --result-json path/theme so a drained run still
  // records a status=error result. An arg error settles runThemeCli with 2
  // (the fallback never fires), so a failed parse just leaves it null.
  let fallback: DrainedRunFallback | null = null;
  try {
    const a = parseArgs(argv);
    let lineageLlm: "on" | "off" = "off";
    try {
      lineageLlm = resolveLineageLlm(a.lineageLlm, process.env, THEME_LINEAGE_LLM_DEFAULT);
    } catch {
      // keep "off"; an error status never triggers the quota-retry path
    }
    fallback = { resultJson: a.resultJson, theme: a.theme, lineageLlm };
  } catch {
    // CliArgError: runThemeCli reports it and settles; nothing to fall back on
  }
  guardDrainedEventLoop(runThemeCli(argv), process, fallback);
}
