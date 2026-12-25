/**
 * design 57 §5.6・§5.7・§10 (#958, stage 3 PR8e-2): one run of the daily
 * check, called from the Worker's daily Cron (watchdog/scheduled.ts).
 *
 *   PUBLISHER_ENABLED !== "1"     → nothing (no DO, no GitHub, no problem)
 *   App settings missing/invalid  → one problem (names the variables only)
 *   DO `daily_check_input`        → the anchor tips + the ledger
 *   App token, `contents: read`   → collectDailyCheckInput + evaluateDailyCheck
 *                                   (token revoked in `finally`)
 *   DO `record_daily_check`       → anchor advanced, findings stored (sticky)
 *   → the DO's open findings as watchdog problems (alert.yml, deduped by key,
 *     a weekly reminder while open; never "resolved" until acknowledged)
 *
 * First run (no anchor): the check starts from the current develop tip with
 * no cf/shadow anchor, so the whole cf/shadow line (every commit not on
 * develop) is walked; App commits on develop before that run are not (the
 * runbook enables PUBLISHER_ENABLED before the first shadow commit, and
 * develop's ruleset keeps the App off it).
 *
 * A run that cannot finish (GitHub down, token refused) keeps the anchor and
 * is reported from the second failure in a row (`check_failed`). Never
 * throws: every failure becomes a problem or a log line.
 */

import type { PublisherBackend } from "../durable/publisher-object.js";
import {
  AppConfigError,
  PUBLISHER_APP_BOT_LOGIN,
  type PublisherAppEnv,
  publisherAppConfig,
  withPublisherJobToken,
} from "./app-config.js";
import { DEVELOP_REF, GitHubReader } from "./commit-client.js";
import {
  collectDailyCheckInput,
  type DailyCheckInput,
  type DailyFinding,
  evaluateDailyCheck,
} from "./daily-check.js";
import { DAILY_FINDING_KEY_PREFIX, MAX_DAILY_FINDINGS } from "./daily-state.js";
import { type FetchLike, GitHubApiError, TokenScopeError } from "./github-app.js";

export interface DailyRunProblem {
  key: string;
  message: string;
}

export interface DailyRunDeps {
  fetch: FetchLike;
  nowMs: number;
  /** The Publisher DO (production: the PUBLISHER binding). Null = not bound. */
  publisher: PublisherBackend | null;
  log?: (message: string) => void;
}

const problem = (kind: string, message: string): DailyRunProblem => ({
  key: `${DAILY_FINDING_KEY_PREFIX}${kind}`,
  message: `【Publisher の毎日の検査】${message}`,
});

async function call(
  publisher: PublisherBackend,
  op: "daily_check_input" | "record_daily_check",
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await publisher(op, body);
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  const b =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  return { status: res.status, body: b };
}

/** A short, secret-free code for a failed run (stored in the DO, shown in the issue). */
function errorCode(err: unknown): string {
  if (err instanceof GitHubApiError) return `github_${err.status}`;
  if (err instanceof TokenScopeError) return "token_scope";
  if (err instanceof AppConfigError) return err.code;
  if (err instanceof TypeError) return "bad_input";
  return "unexpected";
}

function problemsOf(body: Record<string, unknown>): DailyRunProblem[] {
  const raw = Array.isArray(body.problems) ? body.problems : [];
  const out: DailyRunProblem[] = [];
  for (const p of raw) {
    const r = p as { key?: unknown; message?: unknown };
    if (typeof r.key === "string" && typeof r.message === "string") {
      out.push({ key: r.key, message: r.message });
    }
  }
  return out;
}

/** One daily check run; returns the watchdog problems (empty = healthy or off). */
export async function runPublisherDailyCheck(
  env: PublisherAppEnv,
  deps: DailyRunDeps,
): Promise<DailyRunProblem[]> {
  const log = deps.log ?? ((m: string) => console.log(m));
  let config: ReturnType<typeof publisherAppConfig>;
  try {
    config = publisherAppConfig(env);
  } catch (err) {
    const vars = err instanceof AppConfigError ? err.variables.join(", ") : "?";
    return [
      problem("app_config", `GitHub App の設定が足りない・形が違う（${vars}）。検査していない`),
    ];
  }
  if (config === null) return [];
  if (deps.publisher === null) {
    return [problem("no_binding", "Publisher の DO（PUBLISHER）が無い。検査していない")];
  }
  const publisher = deps.publisher;

  const input = await call(publisher, "daily_check_input", {});
  if (input.status !== 200) {
    log(`publisher daily: daily_check_input answered ${input.status}`);
    return [
      problem(
        "do_unavailable",
        `Publisher の DO が答えない（HTTP ${input.status}）。検査していない`,
      ),
    ];
  }
  const expected = (input.body.tips ?? null) as { develop: string; shadow: string | null } | null;
  const ledger = (
    Array.isArray(input.body.ledger) ? input.body.ledger : []
  ) as DailyCheckInput["ledger"];

  let record: Record<string, unknown>;
  try {
    const { collected, findings, previous } = await withPublisherJobToken(
      config,
      "daily_check",
      { fetch: deps.fetch, nowMs: deps.nowMs },
      async (token) => {
        const reader = new GitHubReader(deps.fetch, token, config.repo);
        let previous = expected;
        if (previous === null) {
          // First run: anchor develop at its current tip, no cf/shadow anchor yet.
          const tip = await reader.branchTip(DEVELOP_REF.slice("refs/heads/".length));
          if (tip === null) throw new GitHubApiError("develop does not exist", 404, false);
          previous = { develop: tip, shadow: null };
        }
        const c = await collectDailyCheckInput(reader, {
          previous_tips: previous,
          app_bot_login: PUBLISHER_APP_BOT_LOGIN,
          ledger,
        });
        return { collected: c, findings: evaluateDailyCheck(c), previous };
      },
    );
    // M1: the DO stores at most MAX_DAILY_FINDINGS; a bigger run is cut here and says so
    // (the anchor still advances: the commits were read, the report is what is shortened).
    const nextTips = collected.tips ?? previous;
    const sh = (v: string | null) => (v === null ? "なし" : v.slice(0, 12));
    const range = `develop ${sh(previous.develop)}→${sh(nextTips.develop)}、cf/shadow ${sh(
      previous.shadow,
    )}→${sh(nextTips.shadow)}`;
    const sent = capFindings(findings, range);
    record = { expected_tips: expected, tips: collected.tips, findings: sent };
    log(`publisher daily: ${findings.length} finding(s); tips=${JSON.stringify(collected.tips)}`);
  } catch (err) {
    const code = errorCode(err);
    log(`publisher daily: run failed (${code})`);
    record = { expected_tips: expected, error: code };
  }
  const saved = await call(publisher, "record_daily_check", record);
  if (saved.status !== 200) {
    const why = typeof saved.body.error === "string" ? saved.body.error : `http_${saved.status}`;
    log(`publisher daily: record_daily_check refused (${why})`);
    // The findings already open stay in the problem set either way.
    const open = problemsOf(input.body);
    // Another run moved the anchor first (a duplicate Cron): it recorded its own result.
    if (why === "daily_tips_moved") return open;
    return [
      ...open,
      problem("record_failed", `結果を DO に残せなかった（${why}）。前回の先端のまま`),
    ];
  }
  return problemsOf(saved.body);
}

/** Ref-level findings are never cut by the cap (L1): they say the check itself is unsound. */
const REF_LEVEL_KINDS = new Set([
  "walk_incomplete",
  "develop_rewritten",
  "shadow_missing",
  "shadow_rewritten",
  "anchor_reset",
  "abandoned_commit_on_ref",
]);
const isRefLevel = (f: DailyFinding) => f.sha === null || REF_LEVEL_KINDS.has(f.kind);

export function capFindings(findings: DailyFinding[], range: string): DailyFinding[] {
  if (findings.length <= MAX_DAILY_FINDINGS) return findings;
  // Stable: ref-level first, then per-path / per-commit in their original order.
  const sorted = [
    ...findings.filter((f) => isRefLevel(f)),
    ...findings.filter((f) => !isRefLevel(f)),
  ];
  return [
    ...sorted.slice(0, MAX_DAILY_FINDINGS - 1),
    {
      key: `${DAILY_FINDING_KEY_PREFIX}findings_truncated:-:-`,
      kind: "findings_truncated" as const,
      sha: null,
      path: null,
      message: `今回の検査の知らせが ${findings.length} 件あり、先頭の ${MAX_DAILY_FINDINGS - 1} 件だけを残した（歩いた範囲: ${range}。残りは commit を直接確かめる）`,
    },
  ];
}
