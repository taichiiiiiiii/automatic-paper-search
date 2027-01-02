// R1-6 / design 50 P1-1: production checks run by the Worker's Cron
// Trigger (replaces the Mac-only ~/.hermes/scripts/paperpilot_watchdog.sh).
//
// Every check is a plain async function over an injected `fetch`, returns
// a list of problems (empty = healthy), and never throws: a network error
// is itself reported as a problem. Each problem carries a stable `key`
// used for de-duplication (alert.ts) and a human-readable `message`
// (Japanese, like the old script, because it ends up in a GitHub issue
// the owner reads).

import { QUOTA_INSTANCE_NAME } from "../durable/quota-object.js";
import { type PauseMark, readPlannedPause } from "../lib/planned-pause.js";
import { createHealthHandler } from "../routes/health.js";
import type { Env } from "../types.js";

export interface Problem {
  /** Stable identity of the problem (same problem on the next run = same key). */
  key: string;
  message: string;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Pages that must answer 200 (no redirect follow, like `curl` without `-L`). */
export const WATCHDOG_SITE_PATHS: readonly string[] = ["/", "/themes/", "/how-it-works/"];

/** Old GitHub Pages site: a redirect page that must keep answering 200. */
export const LEGACY_SITE_URL = "https://taichiiiiiiii.github.io/automatic-paper-search/";

/**
 * Workflows whose latest develop run must not have failed. `alert.yml` is
 * deliberately absent (a failing alert run must not trigger another alert).
 * For theme-on-demand.yml, marked follow-up runs (arxiv-rebuild #702,
 * expand #704) are skipped in the latest-run selection (see isFollowUpRun
 * below); a marked run that failed in the last 24 h for a cause other than
 * the expected publish-guard refusal (exit 6) is reported separately as a
 * low-priority problem in the same watchdog issue/email channel, marked
 * 低優先 (#704).
 */
export const WATCHDOG_WORKFLOWS: readonly string[] = [
  "pages.yml",
  "tests.yml",
  "data-audit.yml",
  "regen-themes.yml",
  "theme-on-demand.yml",
  "regen-retry.yml",
  "conference-watch.yml",
  "theme-feeds.yml",
];

/** Conclusions of a completed run that are not a problem. */
const OK_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

/** Alert when the dispatch PAT expires in fewer than this many days. */
export const PAT_EXPIRY_WARN_DAYS = 14;
/** Second, louder alert (new dedupe key) inside this window. */
export const PAT_EXPIRY_URGENT_DAYS = 3;

/** R2-6: a theme stuck in regen-pending after this many attempts needs a human. */
export const REGEN_PENDING_MAX_ATTEMPTS = 5;

const TIMEOUT_MS = 15_000;
const USER_AGENT = "paperpilot-watchdog";

function signal(ms: number = TIMEOUT_MS): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
    ? AbortSignal.timeout(ms)
    : undefined;
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function githubHeaders(pat: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": USER_AGENT,
  };
  if (pat?.trim()) headers.authorization = `Bearer ${pat}`;
  return headers;
}

// ---------------------------------------------------------------------------
// Site pages
// ---------------------------------------------------------------------------

export async function checkPages(
  fetchImpl: FetchLike,
  siteOrigin: string,
  paths: readonly string[] = WATCHDOG_SITE_PATHS,
): Promise<Problem[]> {
  const urls = [...paths.map((p) => `${siteOrigin}${p}`), LEGACY_SITE_URL];
  const results = await Promise.all(
    urls.map(async (url): Promise<Problem | null> => {
      try {
        const resp = await fetchImpl(url, {
          method: "GET",
          redirect: "manual",
          headers: { "user-agent": USER_AGENT },
          signal: signal(),
        });
        // Drain the body so the connection is released.
        await resp.arrayBuffer().catch(() => undefined);
        if (resp.status === 200) return null;
        return { key: `page:${url}`, message: `${url} が ${resp.status}` };
      } catch (error) {
        return { key: `page:${url}`, message: `${url} に接続できない（${errText(error)}）` };
      }
    }),
  );
  return results.filter((p): p is Problem => p !== null);
}

// ---------------------------------------------------------------------------
// /api/health (in-process: a Worker cannot reliably fetch its own
// workers.dev URL, so the same handler is called directly — this checks
// the KV flags and the PAT binding, not public reachability)
// ---------------------------------------------------------------------------

/**
 * #1204: what the operator's `planned_pause` mark means next to the accept
 * switch. Never a problem by itself:
 *  - `planned`: stopped, and the mark says it is on purpose;
 *  - `left`: open again, but the mark (any value) is still there;
 *  - `unread`: nothing can be said about the mark;
 *  - `none`: everything else (also an alarm without a valid mark).
 */
export type PauseState =
  | { kind: "planned"; since: string; reason: string }
  | { kind: "left" | "unread" | "none" };

export interface HealthCheck {
  problems: Problem[];
  pause: PauseState;
}

/** Why a mark that is there does not silence the alarm ("" = no mark). */
const MARK_NOT_USED: Record<Exclude<PauseMark["state"], "valid">, string> = {
  missing: "",
  unreadable: "。わざと止めた印（planned_pause）は読めなかった",
  invalid: "。わざと止めた印（planned_pause）は形が違うので使っていない",
  future: "。わざと止めた印（planned_pause）は日時が先なので使っていない",
};

export async function checkHealth(env: Env, now: Date = new Date()): Promise<HealthCheck> {
  const problems: Problem[] = [];
  let pause: PauseState = { kind: "unread" };
  try {
    const resp = await createHealthHandler()(
      new Request("https://watchdog.internal/api/health"),
      env,
    );
    const body = (await resp.json()) as Record<string, unknown>;
    if (body.pat_configured !== true) {
      problems.push({ key: "health:pat", message: "Worker の GH_DISPATCH_PAT が設定されていない" });
    }
    const mark = await readPlannedPause(env.CONFIG_KV, now);
    if (body.accepting === true) {
      if (mark.state === "missing") pause = { kind: "none" };
      else if (mark.state !== "unreadable") pause = { kind: "left" };
    } else if (mark.state === "valid") {
      pause = { kind: "planned", since: mark.mark.since, reason: mark.mark.reason };
    } else {
      pause = { kind: "none" };
      problems.push({
        key: "health:accepting",
        message: `Worker の受付が止まっている（KV の accepting が true でない${MARK_NOT_USED[mark.state]}）`,
      });
    }
    if (body.dispatch_mode !== "live") {
      problems.push({
        key: "health:dispatch_mode",
        message: `Worker の DISPATCH_MODE が live でない（${String(body.dispatch_mode)}）`,
      });
    }
  } catch (error) {
    problems.push({ key: "health:error", message: `/api/health が失敗（${errText(error)}）` });
  }
  return { problems, pause };
}

// ---------------------------------------------------------------------------
// Published themes (lineage-quality-v1.json)
// ---------------------------------------------------------------------------

interface QualityRow {
  kind?: unknown;
  availability?: unknown;
  publication_tier?: unknown;
}

/** Themes the site shows: kind=theme, ready, tier audited or unaudited. */
export function countPublishedThemes(quality: unknown): number {
  const rows = (quality as { collections?: unknown })?.collections;
  if (!Array.isArray(rows)) throw new Error("collections is not an array");
  return (rows as QualityRow[]).filter(
    (r) =>
      r.kind === "theme" &&
      r.availability === "ready" &&
      (r.publication_tier === "audited" || r.publication_tier === "unaudited"),
  ).length;
}

export interface ThemesCheck {
  problems: Problem[];
  /** Current count, or null when the file could not be read. */
  count: number | null;
}

export async function checkPublishedThemes(
  fetchImpl: FetchLike,
  siteOrigin: string,
  previousCount: number | null,
): Promise<ThemesCheck> {
  const url = `${siteOrigin}/lineage-quality-v1.json`;
  let count: number;
  try {
    const resp = await fetchImpl(url, {
      headers: { "user-agent": USER_AGENT, accept: "application/json" },
      signal: signal(),
    });
    if (!resp.ok) {
      await resp.arrayBuffer().catch(() => undefined);
      return {
        problems: [{ key: "themes:fetch", message: `${url} が ${resp.status}` }],
        count: null,
      };
    }
    count = countPublishedThemes(await resp.json());
  } catch (error) {
    return {
      problems: [{ key: "themes:fetch", message: `${url} を読めない（${errText(error)}）` }],
      count: null,
    };
  }
  const problems: Problem[] = [];
  if (count < 1) {
    problems.push({ key: "themes:none", message: "公開中のテーマが 0 件になっている" });
  } else if (previousCount !== null && count < previousCount) {
    problems.push({
      key: `themes:drop:${previousCount}->${count}`,
      message: `公開中のテーマが ${previousCount} 件から ${count} 件に減った（意図した変更なら対応不要。次回からは ${count} 件を基準にする）`,
    });
  }
  return { problems, count };
}

// ---------------------------------------------------------------------------
// GitHub: latest develop runs + PAT expiry
// ---------------------------------------------------------------------------

/**
 * Parses GitHub's `github-authentication-token-expiration` header, e.g.
 * `2027-01-07 00:00:00 UTC` or `2027-01-07 09:00:00 +0900`. Returns null
 * when absent or unparseable.
 */
export function parseTokenExpiration(raw: string | null): Date | null {
  if (!raw) return null;
  const m = raw
    .trim()
    .match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*(UTC|Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) return null;
  const [, date, time, zone] = m;
  let offset = "Z";
  if (zone && zone !== "UTC" && zone !== "Z") {
    offset = zone.includes(":") ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`;
  }
  const d = new Date(`${date}T${time}${offset}`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function patExpiryProblems(expiresAt: Date | null, now: Date): Problem[] {
  if (!expiresAt) return [];
  const days = (expiresAt.getTime() - now.getTime()) / 86_400_000;
  if (days >= PAT_EXPIRY_WARN_DAYS) return [];
  const date = expiresAt.toISOString().slice(0, 10);
  const bucket = days < PAT_EXPIRY_URGENT_DAYS ? "urgent" : "warn";
  const left = days <= 0 ? "すでに失効している" : `あと ${Math.max(0, Math.floor(days))} 日`;
  return [
    {
      key: `pat:expiry:${date}:${bucket}`,
      message: `Worker の GH_DISPATCH_PAT が ${date} に失効する（${left}）。新しい PAT を作り \`wrangler secret put GH_DISPATCH_PAT\` で入れ替える（runbook「運用: 秘密と期限」）`,
    },
  ];
}

export interface WorkflowRun {
  id?: number;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  run_started_at?: string;
  display_title?: string;
}

/**
 * #702 (D6a): theme-on-demand's truncated-capped-run follow-up is dispatched
 * with request_id `arxiv-rebuild-<run id>`, which the run name carries as
 * `theme-on-demand: <theme> / arxiv-rebuild-<run id>`. Such a run is an
 * internal background rebuild, not a visitor request: its failure (exit 4/6,
 * timeout) must not be read as the visitor flow being broken. The Worker's
 * visitor request ids are `theme-<uuid>`, so the marker never collides.
 */
export const ARXIV_REBUILD_MARKER = "/ arxiv-rebuild-";

/**
 * #704: the R2-49 expand dispatch carries request_id `expand-<run id>`
 * (run name `theme-on-demand: <theme> / expand-<run id>`), treated exactly
 * like the arxiv-rebuild follow-up.
 */
export const EXPAND_MARKER = "/ expand-";

export function isArxivRebuildFollowUp(run: { display_title?: string }): boolean {
  return typeof run.display_title === "string" && run.display_title.includes(ARXIV_REBUILD_MARKER);
}

/** #704: either internal follow-up marker (arxiv-rebuild / expand). */
export function isFollowUpRun(run: { display_title?: string }): boolean {
  return (
    isArxivRebuildFollowUp(run) ||
    (typeof run.display_title === "string" && run.display_title.includes(EXPAND_MARKER))
  );
}

/** #704: report marked follow-up runs that ended failed within this window. */
export const FOLLOWUP_FAILURE_WINDOW_MS = 24 * 3_600_000;

/**
 * #704: the publish guard's expected refusal (exit 6) is not visible in the
 * runs list (no exit code there), but the CLI prints
 * `::error::theme "<theme>": refusing to replace the …` (cli.ts refusedExit,
 * message from publishGuard.ts), which GitHub exposes as a check-run
 * annotation on the generate job. This signature detects that refusal.
 * Kept consistent with publishGuard.ts by
 * apps/pipeline/test/workflows/r704-followup-failure-report.test.ts.
 */
export const PUBLISH_GUARD_REFUSAL_SIGNATURE = "refusing to replace the";

/**
 * #705: second signal for the same expected refusal. Exit 6 is exclusively
 * EXIT_REGRESSION_REFUSED (publishGuard.ts) in the theme CLI, so the
 * runner's own "Process completed with exit code 6." annotation also marks
 * the expected refusal. Either signal suffices: the CLI signature is
 * primary, the runner annotation is accepted when the signature is absent
 * (e.g. truncated or missing ::error:: annotations). Both are pinned by
 * apps/pipeline/test/workflows/r704-followup-failure-report.test.ts.
 */
export const RUNNER_EXIT6_ANNOTATION = "Process completed with exit code 6.";

/**
 * #905 (owner decision ★D): a theme workflow stops its generate job on a
 * drift-side CPU (int8 kernel other than x64-vnni) before generating
 * anything, with this signature in an `::error::` annotation, and its
 * cpu-retry job re-dispatches the run on another runner. Such a stop is
 * expected, like the exit-6 refusal: a follow-up run whose only failed job
 * is a generate job carrying it is not reported. When the retries run out
 * the cpu-retry job fails too, so the run is reported as usual. Pinned
 * equal to the workflows' step text by
 * apps/pipeline/test/workflows/i905-cpu-gate.test.ts.
 */
export const CPU_DRIFT_SIGNATURE = "cpu-drift-side (#905)";

/**
 * #705 (defence in depth): the dispatch PAT is only ever sent to the
 * configured repo's check-runs API. `check_run_url` comes from the GitHub
 * response; a URL pointing anywhere else (another owner/repo, another
 * host, plain http) is treated as unreadable — never fetched — and the
 * follow-up failure is reported with an unknown cause.
 * #705 re-review: parse with `new URL()` and require the EXACT shape
 * `https://api.github.com/repos/<owner>/<repo>/check-runs/<digits>` —
 * https only, host exactly api.github.com (no port/suffix/subdomain), no
 * query, fragment or userinfo, and a pathname ending at the numeric id
 * (owner/repo regex-escaped). The caller appends `/annotations?per_page=…`
 * itself, so any suffix on the incoming URL is not GitHub's shape.
 */
export function isRepoCheckRunUrl(url: string, env: Pick<Env, "GH_OWNER" | "GH_REPO">): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.host !== "api.github.com") return false;
  if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") return false;
  // A bare trailing "?" or "#" normalises to an empty search/hash above;
  // reject it on the raw string so the shape stays exact.
  if (url.includes("?") || url.includes("#")) return false;
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const path = new RegExp(
    `^/repos/${escapeRe(env.GH_OWNER)}/${escapeRe(env.GH_REPO)}/check-runs/\\d+$`,
  );
  return path.test(u.pathname);
}

// ---------------------------------------------------------------------------
// #791 (design 57 §9.3, #782 S5): runs cancelled ON PURPOSE by a rollback
// ---------------------------------------------------------------------------

/**
 * pages-rollback.yml's `cancel_pending` job cancels pages-release caller runs
 * that were still waiting in the production queue
 * (apps/pipeline/src/release/github/rollbackCancel.ts) and records their ids
 * in ONE notice annotation: `<ROLLBACK_CANCEL_NOTICE_PREFIX> run_ids=1,2`.
 * Both constants must equal rollbackCancel.ts's (pinned by
 * apps/pipeline/test/workflows/i791-rollback-cancel.test.ts).
 */
export const ROLLBACK_CANCEL_NOTICE_PREFIX = "pages-rollback-cancelled";
export const ROLLBACK_CANCEL_JOB_NAME = "cancel_pending";
export const ROLLBACK_WORKFLOW_FILE = "pages-rollback.yml";
/** The watched workflows a rollback may cancel (= WATCHDOG_WORKFLOWS ∩ rollbackCancel.ts's CANCELLABLE_CALLERS, pinned). */
export const ROLLBACK_CANCELLABLE_WORKFLOWS: readonly string[] = [
  "pages.yml",
  "regen-themes.yml",
  "theme-feeds.yml",
];
/** A rollback that cancelled a run was created at most this long before the run (validate ≤ 5 min + runner wait). */
export const ROLLBACK_LOOKBACK_MS = 3_600_000;
/** At most this many rollback runs are inspected for one cancelled run. */
const ROLLBACK_MAX_INSPECTED = 5;

const ROLLBACK_NOTICE_RE = new RegExp(
  `^${ROLLBACK_CANCEL_NOTICE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} run_ids=([0-9]+(?:,[0-9]+)*)$`,
);

/** Parses the cancel job's annotation message; null when it is not that annotation. */
export function parseRollbackCancelNotice(message: unknown): number[] | null {
  if (typeof message !== "string") return null;
  const m = ROLLBACK_NOTICE_RE.exec(message.trim());
  if (!m) return null;
  return m[1]!.split(",").map((s) => Number(s));
}

async function getGithubJson(
  fetchImpl: FetchLike,
  env: Pick<Env, "GH_DISPATCH_PAT">,
  url: string,
): Promise<unknown | null> {
  try {
    const resp = await fetchImpl(url, {
      headers: githubHeaders(env.GH_DISPATCH_PAT),
      redirect: "manual",
      signal: signal(),
    });
    if (!resp.ok) {
      await resp.arrayBuffer().catch(() => undefined);
      return null;
    }
    return (await resp.json()) as unknown;
  } catch {
    return null;
  }
}

/**
 * true = a pages-rollback.yml run's cancel job recorded this run id; false =
 * no such record among the rollback runs around it; null = could not tell
 * (a read failed and no record was found elsewhere). Only the configured
 * repo's own check-runs API is read (isRepoCheckRunUrl).
 */
export async function isCancelledByRollback(
  fetchImpl: FetchLike,
  env: Pick<Env, "GH_OWNER" | "GH_REPO" | "GH_REF" | "GH_DISPATCH_PAT">,
  run: WorkflowRun,
): Promise<boolean | null> {
  if (typeof run.id !== "number") return false;
  const created = Date.parse(run.created_at ?? "");
  const ended = Date.parse(run.updated_at ?? "");
  if (!Number.isFinite(created) || !Number.isFinite(ended)) return false;
  const since = new Date(created - ROLLBACK_LOOKBACK_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
  const base = `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}`;
  const list = await getGithubJson(
    fetchImpl,
    env,
    `${base}/actions/workflows/${ROLLBACK_WORKFLOW_FILE}/runs?branch=${encodeURIComponent(env.GH_REF)}` +
      `&event=workflow_dispatch&per_page=20&created=${encodeURIComponent(`>=${since}`)}`,
  );
  if (list === null) return null;
  const rollbacks = ((list as { workflow_runs?: WorkflowRun[] }).workflow_runs ?? [])
    .filter((r) => {
      const t = Date.parse(r.created_at ?? "");
      // The cancel happened after the rollback was created and at the
      // latest when this run ended (its updated_at).
      return (
        typeof r.id === "number" &&
        Number.isFinite(t) &&
        t >= created - ROLLBACK_LOOKBACK_MS &&
        t <= ended
      );
    })
    .slice(0, ROLLBACK_MAX_INSPECTED);
  let unknown = false;
  for (const rb of rollbacks) {
    const jobs = await getGithubJson(
      fetchImpl,
      env,
      `${base}/actions/runs/${rb.id}/jobs?filter=all&per_page=100`,
    );
    if (jobs === null) {
      unknown = true;
      continue;
    }
    for (const j of (jobs as { jobs?: WorkflowJob[] }).jobs ?? []) {
      if (j.name !== ROLLBACK_CANCEL_JOB_NAME || typeof j.check_run_url !== "string") continue;
      if (!isRepoCheckRunUrl(j.check_run_url, env)) {
        unknown = true;
        continue;
      }
      const anns = await getGithubJson(
        fetchImpl,
        env,
        `${j.check_run_url}/annotations?per_page=100`,
      );
      if (anns === null || !Array.isArray(anns)) {
        unknown = true;
        continue;
      }
      for (const a of anns as Array<{ message?: unknown }>) {
        if (parseRollbackCancelNotice(a?.message)?.includes(run.id)) return true;
      }
    }
  }
  return unknown ? null : false;
}

/**
 * #791 / S5: the latest run of a rollback-cancellable workflow ended
 * `cancelled`. A rollback's intentional cancel is not a failure — the
 * promote commit stays on develop and goes out with the next deploy — so it
 * returns null, unless a job had ALREADY failed before the cancel (e.g.
 * regen's `verdict`: the run's own conclusion no longer shows it). When the
 * record cannot be found or read, the usual "cancelled" problem stands.
 */
async function cancelledRunProblem(
  fetchImpl: FetchLike,
  env: Pick<Env, "GH_OWNER" | "GH_REPO" | "GH_REF" | "GH_DISPATCH_PAT">,
  wf: string,
  run: WorkflowRun,
  fallback: Problem,
): Promise<Problem | null> {
  const byRollback = await isCancelledByRollback(fetchImpl, env, run);
  if (byRollback !== true) {
    if (byRollback === null) {
      return {
        ...fallback,
        message: `${fallback.message}（ロールバックによる取り消しかは、記録を読めず確かめられなかった）`,
      };
    }
    return fallback;
  }
  const body = await getGithubJson(
    fetchImpl,
    env,
    `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`,
  );
  if (body === null) {
    return {
      key: fallback.key,
      message: `${wf} の最新の実行はロールバックのために取り消したが、取り消しの前の job の結果を読めない: ${run.html_url ?? "?"}（${run.created_at ?? "?"}）`,
    };
  }
  const failed = ((body as { jobs?: WorkflowJob[] }).jobs ?? []).filter(
    (j) =>
      typeof j.conclusion === "string" &&
      !OK_CONCLUSIONS.has(j.conclusion) &&
      j.conclusion !== "cancelled",
  );
  if (failed.length === 0) return null;
  return {
    key: fallback.key,
    message: `${wf} の最新の実行はロールバックのために取り消したが、その前に失敗した job がある（${failed
      .map((j) => `${j.name ?? "?"}: ${j.conclusion}`)
      .join(", ")}）: ${run.html_url ?? "?"}（${run.created_at ?? "?"}）`,
  };
}

export interface GithubCheck {
  problems: Problem[];
  /** From the first authenticated response that carried the header. */
  patExpiresAt: Date | null;
}

export async function checkWorkflows(
  fetchImpl: FetchLike,
  env: Pick<Env, "GH_OWNER" | "GH_REPO" | "GH_REF" | "GH_DISPATCH_PAT">,
  workflows: readonly string[] = WATCHDOG_WORKFLOWS,
  now: Date = new Date(),
): Promise<GithubCheck> {
  const problems: Problem[] = [];
  let patExpiresAt: Date | null = null;
  let authProblem = false;
  for (const wf of workflows) {
    // #702: theme-on-demand needs a window wider than 1 so the latest-run
    // selection can look past marked arxiv-rebuild follow-up runs; every
    // other workflow keeps reading only the latest run.
    const perPage = wf === "theme-on-demand.yml" ? 10 : 1;
    const url =
      `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/actions/workflows/${wf}/runs` +
      `?branch=${encodeURIComponent(env.GH_REF)}&per_page=${perPage}&exclude_pull_requests=true`;
    let resp: Response;
    try {
      resp = await fetchImpl(url, {
        headers: githubHeaders(env.GH_DISPATCH_PAT),
        redirect: "manual",
        signal: signal(),
      });
    } catch (error) {
      problems.push({
        key: `github:${wf}:error`,
        message: `GitHub API（${wf}）に接続できない（${errText(error)}）`,
      });
      continue;
    }
    patExpiresAt ??= parseTokenExpiration(
      resp.headers.get("github-authentication-token-expiration"),
    );
    if (resp.status === 401 || resp.status === 403) {
      await resp.arrayBuffer().catch(() => undefined);
      if (!authProblem) {
        authProblem = true;
        problems.push({
          key: `github:auth:${resp.status}`,
          message: `GitHub API が ${resp.status}（GH_DISPATCH_PAT が失効・権限不足の可能性。通知と予定実行も止まる）`,
        });
      }
      continue;
    }
    // 404: workflow not on the ref yet (e.g. a new file before merge) — not a problem.
    if (resp.status === 404) {
      await resp.arrayBuffer().catch(() => undefined);
      continue;
    }
    if (!resp.ok) {
      await resp.arrayBuffer().catch(() => undefined);
      problems.push({ key: `github:${wf}:http`, message: `GitHub API（${wf}）が ${resp.status}` });
      continue;
    }
    let run: WorkflowRun | undefined;
    let runs: WorkflowRun[] = [];
    try {
      const body = (await resp.json()) as { workflow_runs?: WorkflowRun[] };
      runs = body.workflow_runs ?? [];
      // #702/#704: skip marked follow-up runs (arxiv-rebuild / expand) —
      // the "latest run" whose health reflects the visitor flow is the
      // latest UNMARKED one. When every listed run is marked the window
      // cannot see a visitor run: the visitor-flow check stays silent
      // (pinned by test), while failed follow-ups are reported below.
      run = runs.find((r) => !isFollowUpRun(r));
    } catch (error) {
      problems.push({
        key: `github:${wf}:parse`,
        message: `GitHub API（${wf}）の応答を読めない（${errText(error)}）`,
      });
      continue;
    }
    if (run && run.status === "completed") {
      const conclusion = run.conclusion ?? "unknown";
      if (!OK_CONCLUSIONS.has(conclusion)) {
        const problem: Problem = {
          key: `workflow:${wf}:${run.id ?? "?"}`,
          message: `${wf} の最新の実行（${env.GH_REF}）が ${conclusion}: ${run.html_url ?? "?"}（${run.created_at ?? "?"}）`,
        };
        // #791 / S5: a rollback's intentional cancel is not a failure.
        const p =
          conclusion === "cancelled" && ROLLBACK_CANCELLABLE_WORKFLOWS.includes(wf)
            ? await cancelledRunProblem(fetchImpl, env, wf, run, problem)
            : problem;
        if (p) problems.push(p);
      }
    }
    // #704: marked follow-up runs that ended failed in the last 24 h are a
    // SEPARATE low-priority problem (the visitor alert above is unchanged),
    // delivered through the same watchdog issue/email channel, marked
    // 低優先. The expected publish-guard refusal (exit 6) is excluded via
    // the generate job's annotations; other causes (exit 4/5, timeout, a
    // failed promote/release/post-publish job) are reported. #705: these
    // problems do not drive the CORE resolved/fingerprint decision — they
    // are notified once and age out silently while a core alert is open;
    // a follow-up-only alert's age-out closes the issue it opened once
    // (scheduled.ts, #705 re-review).
    if (wf === "theme-on-demand.yml") {
      for (const r of runs) {
        if (!isFollowUpRun(r) || r.status !== "completed") continue;
        const conclusion = r.conclusion ?? "unknown";
        if (OK_CONCLUSIONS.has(conclusion)) continue;
        // A completed run's updated_at is its end time (approximation: the
        // runs API has no explicit finished_at; fall back to start/created).
        const endedAt = Date.parse(r.updated_at ?? r.run_started_at ?? r.created_at ?? "");
        if (!Number.isFinite(endedAt) || now.getTime() - endedAt > FOLLOWUP_FAILURE_WINDOW_MS) {
          continue;
        }
        const p = await followUpFailureProblem(fetchImpl, env, wf, r, conclusion);
        if (p) problems.push(p);
      }
    }
  }
  return { problems, patExpiresAt };
}

interface WorkflowJob {
  name?: string;
  conclusion?: string | null;
  check_run_url?: string;
}

/**
 * #704: classifies a failed marked follow-up run. Returns null when every
 * failed job is the expected publish-guard refusal (exit 6, detected through
 * the generate job's check-run annotations — the runs list carries no exit
 * code); otherwise a low-priority problem. When jobs/annotations cannot be
 * read the cause stays unknown and the failure is reported anyway
 * (documented approximation: a read error never silences a follow-up
 * failure).
 *
 * #705: the problem is delivered through the SAME watchdog issue/email
 * channel as every other problem, explicitly marked 低優先 — but it is
 * excluded from the CORE resolved / fingerprint-change decision
 * (scheduled.ts): notified once, silent while unchanged, dropped silently
 * when it ages out of the 24 h window while a core alert is open. When the
 * follow-up-only alert opened the issue and every notified follow-up has
 * aged out, the Worker closes it with one "resolved" (#705 re-review).
 * No 7-day reminder (low priority, time-boxed).
 */
async function followUpFailureProblem(
  fetchImpl: FetchLike,
  env: Pick<Env, "GH_OWNER" | "GH_REPO" | "GH_DISPATCH_PAT">,
  wf: string,
  run: WorkflowRun,
  conclusion: string,
): Promise<Problem | null> {
  const headers = githubHeaders(env.GH_DISPATCH_PAT);
  const getJson = async (url: string): Promise<unknown | null> => {
    try {
      const resp = await fetchImpl(url, { headers, redirect: "manual", signal: signal() });
      if (!resp.ok) {
        await resp.arrayBuffer().catch(() => undefined);
        return null;
      }
      return (await resp.json()) as unknown;
    } catch {
      return null;
    }
  };
  let causeKnown = true;
  let failedJobs: WorkflowJob[] = [];
  if (typeof run.id === "number") {
    const body = await getJson(
      `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/actions/runs/${run.id}/jobs?per_page=100`,
    );
    if (body === null) {
      causeKnown = false;
    } else {
      failedJobs = ((body as { jobs?: WorkflowJob[] }).jobs ?? []).filter(
        (j) => typeof j.conclusion === "string" && !OK_CONCLUSIONS.has(j.conclusion),
      );
    }
  } else {
    causeKnown = false;
  }
  // #705: annotations are only needed while the exit-6 hypothesis is still
  // possible — every failed job must be a generate job with a check-run
  // URL. Any other failed job makes the run reportable regardless, so the
  // annotations fetch is skipped entirely.
  const exit6Possible =
    causeKnown &&
    failedJobs.length > 0 &&
    failedJobs.every((j) => j.name === "generate" && typeof j.check_run_url === "string");
  let allExpected = exit6Possible;
  if (exit6Possible) {
    for (const j of failedJobs) {
      // #705 (defence in depth): never send the PAT outside the configured
      // repo's check-runs API; a foreign check_run_url is unreadable.
      if (!isRepoCheckRunUrl(j.check_run_url!, env)) {
        causeKnown = false;
        allExpected = false;
        break;
      }
      const anns = await getJson(`${j.check_run_url}/annotations?per_page=100`);
      if (anns === null || !Array.isArray(anns)) {
        causeKnown = false;
        allExpected = false;
        break;
      }
      // #705: the CLI refusal signature is primary; the runner's exit-code-6
      // annotation is accepted as a second signal (exit 6 is exclusively
      // EXIT_REGRESSION_REFUSED in the theme CLI).
      const refused = (anns as Array<{ message?: unknown }>).some(
        (a) =>
          typeof a?.message === "string" &&
          (a.message.includes(PUBLISH_GUARD_REFUSAL_SIGNATURE) ||
            a.message.includes(RUNNER_EXIT6_ANNOTATION) ||
            // #905: the expected drift-side CPU stop (re-dispatched).
            a.message.includes(CPU_DRIFT_SIGNATURE)),
      );
      if (!refused) {
        allExpected = false;
        break;
      }
    }
  }
  if (allExpected) return null;
  const endedAt = run.updated_at ?? run.run_started_at ?? run.created_at ?? "?";
  const cause = !causeKnown
    ? "原因未確認（job/annotation を読めない）"
    : failedJobs.length > 0
      ? `失敗した job: ${failedJobs.map((j) => j.name ?? "?").join(", ")}`
      : "失敗した job を特定できない";
  return {
    key: `followup:${wf}:${run.id ?? "?"}`,
    message: `【低優先】${wf} の追従 run（裏の再実行）が ${conclusion}: ${run.html_url ?? "?"}（${endedAt}、${cause}）。訪問者の依頼フローの問題ではない（公開ガードの想定内の拒否 exit 6 は通知しない）。run のログを見て、必要なら手で再生成する`,
  };
}

// ---------------------------------------------------------------------------
// R2-6: themes stuck in regen-pending.json (absent file = nothing pending)
// ---------------------------------------------------------------------------

export async function checkRegenPending(
  fetchImpl: FetchLike,
  env: Pick<Env, "GH_OWNER" | "GH_REPO" | "GH_REF">,
): Promise<Problem[]> {
  const url = `https://raw.githubusercontent.com/${env.GH_OWNER}/${env.GH_REPO}/${env.GH_REF}/data/state/lineage-cache/regen-pending.json`;
  try {
    const resp = await fetchImpl(url, { headers: { "user-agent": USER_AGENT }, signal: signal() });
    if (resp.status === 404) {
      await resp.arrayBuffer().catch(() => undefined);
      return [];
    }
    if (!resp.ok) {
      await resp.arrayBuffer().catch(() => undefined);
      return [{ key: "regen-pending:http", message: `regen-pending.json の取得が ${resp.status}` }];
    }
    const body = (await resp.json()) as { themes?: Array<Record<string, unknown>> };
    const stuck = (body.themes ?? []).filter(
      (t) =>
        (typeof t.attempts === "number" && t.attempts >= REGEN_PENDING_MAX_ATTEMPTS) ||
        t.reason !== "llm_quota",
    );
    if (stuck.length === 0) return [];
    const names = stuck.map(
      (t) => `${String(t.theme)}（${String(t.reason)}, ${String(t.attempts)}回）`,
    );
    return [
      {
        key: `regen-pending:${stuck
          .map((t) => String(t.theme))
          .sort()
          .join(",")}`,
        message: `系譜の再生成が自動再試行で解消していないテーマ: ${names.join(", ")}`,
      },
    ];
  } catch (error) {
    return [
      { key: "regen-pending:error", message: `regen-pending.json を読めない（${errText(error)}）` },
    ];
  }
}

// ---------------------------------------------------------------------------
// #546: the quota Durable Object (QUOTA). A new theme request fails closed
// (503, no dispatch) when `consume` cannot reach the DO, so a DO outage
// silently stops the request flow. Probe it with the READ-ONLY
// `/inflight/peek` route on the same named instance the request path uses.
// Limit: this proves the DO answers a read; a failure that only hits the
// write path (`/consume`) can still slip through. Runs once a day.
// ---------------------------------------------------------------------------

/** Never a real theme slug: themeSlug() only emits `[a-z0-9-]`. */
export const QUOTA_DO_PROBE_SLUG = "__watchdog_probe__";
/** One fixed key for every failure mode, so a flapping cause is one alert. */
export const QUOTA_DO_PROBLEM_KEY = "quota-do:unreachable";

export async function checkQuotaDurableObject(
  env: Pick<Env, "QUOTA" | "DISPATCH_MODE">,
  opts: { timeoutMs?: number } = {},
): Promise<Problem[]> {
  if (!env.QUOTA) {
    // Production (index.ts) refuses requests without the binding; a
    // preview / dry-run Worker may legitimately lack it.
    if (env.DISPATCH_MODE !== "live") return [];
    return [
      {
        key: "quota-do:binding",
        message:
          "Worker に QUOTA（枠を数える Durable Object）の binding が無い。新規のテーマ依頼はすべて 503 になる",
      },
    ];
  }
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const fail = (why: string): Problem[] => [
    {
      key: QUOTA_DO_PROBLEM_KEY,
      message: `枠を数える Durable Object（QUOTA）に届かない（${why}）。新規のテーマ依頼は 503 で止まる`,
    },
  ];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const url = `https://quota.internal/inflight/peek?slug=${encodeURIComponent(QUOTA_DO_PROBE_SLUG)}`;
    const probe = (async () => {
      const stub = env.QUOTA!.get(env.QUOTA!.idFromName(QUOTA_INSTANCE_NAME));
      return stub.fetch(url, { signal: signal(timeoutMs) });
    })();
    // A DO stub may ignore the abort signal: race it against our own timer.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${timeoutMs} ms で応答なし`)), timeoutMs);
    });
    probe.catch(() => undefined);
    const resp = await Promise.race([probe, timeout]);
    if (resp.status !== 200) {
      await resp.arrayBuffer().catch(() => undefined);
      return fail(`HTTP ${resp.status}`);
    }
    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      return fail("応答が JSON でない");
    }
    const id = (body as { request_id?: unknown } | null)?.request_id;
    if (body === null || typeof body !== "object" || !(id === null || typeof id === "string")) {
      return fail("応答の形が想定と違う");
    }
    return [];
  } catch (error) {
    return fail(errText(error).slice(0, 200));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// #925 (#782 PR3a/PR3b carry-over): production lags develop. pages-release's
// admit skips an older release as stale when develop already changed a
// served path; the newer release then publishes — but if it fails (or never
// runs), nothing is published and no single run is red. This check reads the
// production ledger itself: the newest successful `gh-record` deployment in
// `cloudflare-pages-production` must include every served-path change that
// has been on develop for longer than PRODUCTION_LAG_MINUTES. Alert only —
// publication rules are unchanged.
// ---------------------------------------------------------------------------

/**
 * Paths whose change means production serves something else. EXACTLY
 * pages-release.yml's `ADMIT_PATHS` (admit + freshness steps), matched the
 * same way (`file == p` or `file` under `p/`). Pinned equal by
 * apps/pipeline/test/workflows/i925-production-lag.test.ts.
 */
export const PRODUCTION_SERVED_PATHS: readonly string[] = [
  "data/published",
  "data/config/conference-copy",
  "data/config/theme_adjacent_nodes.json",
  "apps/web",
  "packages/core",
  "schemas",
  "pnpm-lock.yaml",
  "package.json",
];

/** A rollback keeps the lag check quiet for this long after its record (#930). */
export const ROLLBACK_SUPPRESSION_HOURS = 24;
/** A served-path change on develop older than this must be in production. */
export const PRODUCTION_LAG_MINUTES = 60;
export const PRODUCTION_ENVIRONMENT = "cloudflare-pages-production";
/** The only actor that writes release records (apps/pipeline gh-record). */
export const RELEASE_RECORD_CREATOR = "github-actions[bot]";
/** pages-rollback-apply.yml's record job sets this `release_kind` (pinned). */
export const ROLLBACK_RELEASE_KIND = "rollback";
/** Per tick: at most this many deployment status reads (plus 1 list, 1 commits, 1 compare). */
export const PRODUCTION_LAG_MAX_STATUS_READS = 3;
/** One page of develop commits to find the commit that was the tip N minutes ago. */
const LAG_COMMITS_PER_PAGE = 100;
/** GitHub's compare API lists at most 300 files. */
const COMPARE_FILES_CAP = 300;
export const PRODUCTION_LAG_UNVERIFIED_KEY = "prod-lag:unverified";

const SHA40_RE = /^[0-9a-f]{40}$/;

export function isServedPath(file: string): boolean {
  return PRODUCTION_SERVED_PATHS.some((p) => file === p || file.startsWith(`${p}/`));
}

interface DeploymentRecord {
  id: number;
  sha: string;
  releaseKind: string;
  createdAt: string;
}

/** Same shape test as apps/pipeline's isRecordedRelease (bot, env, sha = payload.source_sha). */
function asReleaseRecord(d: unknown): DeploymentRecord | null {
  if (!d || typeof d !== "object") return null;
  const r = d as Record<string, unknown>;
  if (typeof r.id !== "number") return null;
  if ((r.creator as { login?: unknown } | null | undefined)?.login !== RELEASE_RECORD_CREATOR) {
    return null;
  }
  if (r.environment !== PRODUCTION_ENVIRONMENT) return null;
  const payload = r.payload as Record<string, unknown> | null | undefined;
  if (!payload || typeof payload !== "object") return null;
  const sha = payload.source_sha;
  if (typeof sha !== "string" || !SHA40_RE.test(sha) || r.sha !== sha) return null;
  const kind = payload.release_kind;
  if (kind !== "normal" && kind !== ROLLBACK_RELEASE_KIND) return null;
  return {
    id: r.id,
    sha,
    releaseKind: kind,
    createdAt: typeof r.created_at === "string" ? r.created_at : "?",
  };
}

interface CommitItem {
  sha?: unknown;
  parents?: Array<{ sha?: unknown }>;
  commit?: { committer?: { date?: unknown } };
}

/**
 * The develop commit that was the tip PRODUCTION_LAG_MINUTES ago, walking
 * develop's FIRST-PARENT chain (merge commits and the bot's direct pushes;
 * their committer date ≈ when the change landed on develop). Returns
 * `{ reached: true }` when the walk meets the production sha first (then
 * production already holds everything older), null when one page is not
 * enough or the data is malformed.
 */
export function developCutoff(
  commits: unknown,
  prodSha: string,
  cutoffMs: number,
): { sha: string } | { reached: true } | null {
  if (!Array.isArray(commits) || commits.length === 0) return null;
  const bySha = new Map<string, CommitItem>();
  for (const c of commits as CommitItem[]) {
    if (c && typeof c.sha === "string") bySha.set(c.sha, c);
  }
  let cur = commits[0] as CommitItem | undefined;
  for (let i = 0; cur && i <= commits.length; i++) {
    if (typeof cur.sha !== "string" || !SHA40_RE.test(cur.sha)) return null;
    if (cur.sha === prodSha) return { reached: true };
    const at = Date.parse(String(cur.commit?.committer?.date ?? ""));
    if (!Number.isFinite(at)) return null;
    if (at <= cutoffMs) return { sha: cur.sha };
    const parent = cur.parents?.[0]?.sha;
    if (typeof parent !== "string") return null; // root commit newer than the cutoff
    cur = bySha.get(parent);
  }
  return null;
}

/**
 * The first parent of the oldest first-parent commit one page shows: the
 * compare base (exclusive) that keeps that commit's own changes in the diff.
 * null when there is none or a walked commit is malformed (sha or date).
 */
function parentOfOldestFirstParent(commits: unknown): string | null {
  if (!Array.isArray(commits)) return null;
  const bySha = new Map<string, CommitItem>();
  for (const c of commits as CommitItem[]) {
    if (c && typeof c.sha === "string") bySha.set(c.sha, c);
  }
  let cur = commits[0] as CommitItem | undefined;
  let base: string | null = null;
  for (let i = 0; cur && i < commits.length; i++) {
    if (typeof cur.sha !== "string" || !SHA40_RE.test(cur.sha)) return null;
    if (!Number.isFinite(Date.parse(String(cur.commit?.committer?.date ?? "")))) return null;
    const parent = cur.parents?.[0]?.sha;
    base = typeof parent === "string" && SHA40_RE.test(parent) ? parent : null;
    cur = base === null ? undefined : bySha.get(base);
  }
  return base;
}

export function productionLagUnverified(why: string): Problem[] {
  return [
    {
      key: PRODUCTION_LAG_UNVERIFIED_KEY,
      message: `【低優先】本番が develop の配るファイルの変更に追いついているかを確かめられなかった（${why}）。次の見張りでもう一度確かめる`,
    },
  ];
}

/**
 * #925. GitHub reads per tick, all to the configured repo's own API with the
 * PAT: 1 deployments list (one page), ≤ PRODUCTION_LAG_MAX_STATUS_READS
 * statuses, 1 commits list (one page), ≤ 1 compare. Outcomes:
 *  - newest successful record is a rollback → [] for
 *    ROLLBACK_SUPPRESSION_HOURS; after that, served changes landed after it
 *    give one `prod-lag:rollback:<production sha>` note;
 *  - a served-path change older than N minutes is missing → one problem
 *    `prod-lag:<production sha>` (same production = same key, deduped);
 *  - anything unreadable / ambiguous → one low-priority
 *    PRODUCTION_LAG_UNVERIFIED_KEY problem (stable key, deduped).
 */
export async function checkProductionLag(
  fetchImpl: FetchLike,
  env: Pick<Env, "GH_OWNER" | "GH_REPO" | "GH_REF" | "GH_DISPATCH_PAT">,
  now: Date = new Date(),
  lagMinutes: number = PRODUCTION_LAG_MINUTES,
): Promise<Problem[]> {
  const base = `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}`;
  const list = await getGithubJson(
    fetchImpl,
    env,
    `${base}/deployments?environment=${PRODUCTION_ENVIRONMENT}&per_page=30`,
  );
  if (!Array.isArray(list)) return productionLagUnverified("本番の配備の記録を読めない");
  let prod: DeploymentRecord | null = null;
  let reads = 0;
  for (const d of list) {
    const rec = asReleaseRecord(d);
    if (!rec) continue;
    if (reads >= PRODUCTION_LAG_MAX_STATUS_READS) break;
    reads++;
    const st = await getGithubJson(
      fetchImpl,
      env,
      `${base}/deployments/${rec.id}/statuses?per_page=1`,
    );
    if (!Array.isArray(st)) return productionLagUnverified("本番の配備の状態を読めない");
    const latest = st[0] as { state?: unknown; creator?: { login?: unknown } } | undefined;
    if (latest?.state === "success" && latest.creator?.login === RELEASE_RECORD_CREATOR) {
      prod = rec;
      break;
    }
  }
  if (!prod) return productionLagUnverified("成功した本番の配備の記録が新しい方から見つからない");
  // An intentional rollback keeps production on an older version on purpose,
  // but not forever (#930): after ROLLBACK_SUPPRESSION_HOURS, served changes
  // that landed AFTER the rollback raise a low-priority note.
  const rolledBack = prod.releaseKind === ROLLBACK_RELEASE_KIND;
  const rolledAt = Date.parse(prod.createdAt);
  if (rolledBack) {
    if (!Number.isFinite(rolledAt))
      return productionLagUnverified("ロールバックの記録の日時が読めない");
    if (now.getTime() - rolledAt <= ROLLBACK_SUPPRESSION_HOURS * 3_600_000) return [];
  }

  const commits = await getGithubJson(
    fetchImpl,
    env,
    `${base}/commits?sha=${encodeURIComponent(env.GH_REF)}&per_page=${LAG_COMMITS_PER_PAGE}`,
  );
  const cutoff = developCutoff(commits, prod.sha, now.getTime() - lagMinutes * 60_000);
  if (cutoff === null) return productionLagUnverified(`${env.GH_REF} の履歴を読めない`);
  if ("reached" in cutoff) return [];

  // Normal release: compare from production. Rollback: from the develop tip
  // at the rollback, so the rolled-back changes themselves do not count.
  let from = prod.sha;
  // One page may not reach the rollback: then only the newer part is visible.
  let partial = false;
  if (rolledBack) {
    const atRollback = developCutoff(commits, prod.sha, rolledAt);
    if (atRollback === null) {
      const base = parentOfOldestFirstParent(commits);
      if (!base) return productionLagUnverified(`${env.GH_REF} の履歴を読めない`);
      from = base;
      partial = true;
    } else if (!("reached" in atRollback)) {
      from = atRollback.sha;
    }
    if (from === cutoff.sha && !partial) return [];
  }

  const cmp = await getGithubJson(fetchImpl, env, `${base}/compare/${from}...${cutoff.sha}`);
  if (!cmp || typeof cmp !== "object") return productionLagUnverified("差分（compare）を読めない");
  const c = cmp as { status?: unknown; files?: unknown };
  if (c.status === "identical" || c.status === "behind") return [];
  if (c.status !== "ahead") {
    return productionLagUnverified(
      `本番の版が ${env.GH_REF} の履歴の上にない（${String(c.status)}）`,
    );
  }
  const files = Array.isArray(c.files) ? (c.files as Array<Record<string, unknown>>) : [];
  const served = new Set<string>();
  for (const f of files) {
    for (const name of [f?.filename, f?.previous_filename]) {
      if (typeof name === "string" && isServedPath(name)) served.add(name);
    }
  }
  if (served.size > 0) {
    const names = [...served].slice(0, 3).join(", ");
    const more = served.size > 3 ? ` ほか ${served.size - 3} 件` : "";
    if (rolledBack) {
      return [
        {
          key: `prod-lag:rollback:${prod.sha}`,
          message:
            `【低優先】ロールバックから ${ROLLBACK_SUPPRESSION_HOURS} 時間以上たち、その後に ${env.GH_REF} に入った配るファイルの変更（${names}${more}）が本番に出ていない` +
            `（本番の版 ${prod.sha.slice(0, 7)}、${prod.createdAt} に記録）。意図どおりでなければ通常の release を実行する`,
        },
      ];
    }
    return [
      {
        key: `prod-lag:${prod.sha}`,
        message:
          `本番のサイトが ${env.GH_REF} より遅れている: 配るファイルの変更（${names}${more}）が ` +
          `${env.GH_REF} に入ってから ${lagMinutes} 分以上たっても本番に出ていない（本番の版 ${prod.sha.slice(0, 7)}、${prod.createdAt} に記録）。` +
          "release が失敗・取り消し・stale で飛ばされたままか、公開は成功したが記録の手順が失敗した可能性（full-validation と gh-record を確かめる）。Actions の pages-release の実行を確かめ、必要なら pages.yml を develop で再実行する",
      },
    ];
  }
  if (partial) {
    return productionLagUnverified("ロールバックの時点まで履歴を 1 ページでたどれない");
  }
  if (files.length >= COMPARE_FILES_CAP) {
    return productionLagUnverified(
      `差分が ${COMPARE_FILES_CAP} ファイルの上限に達し、配るファイルの変更の有無を決められない`,
    );
  }
  return [];
}
