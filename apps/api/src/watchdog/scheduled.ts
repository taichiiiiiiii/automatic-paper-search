// R1-6 / design 50 P1-1 + P1-4: the Worker's `scheduled()` handler.
//
// The daily Cron Trigger (wrangler.jsonc `triggers.crons`, 00:30 UTC; #1108's
// patrol has its own, src/theme-route/patrol.ts) does two jobs:
//
//   1. Watchdog: runs the checks in ./checks.ts. When the set of problems
//      changes, it dispatches `.github/workflows/alert.yml`, which opens
//      (or comments on) ONE open issue labelled `watchdog` with
//      GITHUB_TOKEN — GitHub then e-mails the owner. The same problem set
//      is not re-sent (dedupe state in KV), except a weekly reminder while
//      it persists; when everything is healthy again, a `resolved` dispatch
//      comments and closes the issue.
//   1b. #958 (design 57 §5.6・§5.7, stage 3 PR8e-2): with PUBLISHER_ENABLED
//      = "1" only, the Publisher's daily check of the GitHub App's commits
//      (publisher/daily-run.ts, a contents: read token). Its open findings
//      join the watchdog's problems, so they reach the owner through the same
//      alert.yml issue, deduped by key; they stay open until an operator
//      acknowledges them in the DO.
//   1c. #1108: the route ledger (./theme-route-check.ts): stuck rows, open rows
//      older than an hour, an open breaker.
//   1d. #1204: a planned stop of new requests (KV `planned_pause`) is a state,
//      not a problem: it starts no alert, and is only added to one that goes
//      out for another reason.
//   2. Scheduler (P1-4): on Mondays it dispatches `conference-watch.yml`
//      (the R3 new-edition watcher) and `theme-feeds.yml`; every day it
//      dispatches `regen-retry.yml` (#711). GitHub's own `schedule:` runs
//      hours late (regen-retry: +6 h to +17 h, one day skipped) and stops
//      after 60 idle days, so the Worker is the clock.
//
// Never throws out of the handler: every failure becomes a problem or a
// log line (Workers Logs, `observability.enabled`).

import { PUBLIC_ORIGIN } from "@paperpilot/core/site";
import { type PublisherBackend, productionPublisherBackend } from "../durable/publisher-object.js";
import type { ThemeRouteBackend } from "../lib/route-ledger.js";
import { runPublisherDailyCheck } from "../publisher/daily-run.js";
import type { Env } from "../types.js";
import {
  checkHealth,
  checkPages,
  checkProductionLag,
  checkPublishedThemes,
  checkQuotaDurableObject,
  checkRegenPending,
  checkWorkflows,
  type FetchLike,
  githubHeaders,
  type PauseState,
  PRODUCTION_LAG_UNVERIFIED_KEY,
  type Problem,
  patExpiryProblems,
  productionLagUnverified,
  WATCHDOG_WORKFLOWS,
} from "./checks.js";
import { checkThemeRoute } from "./theme-route-check.js";

export const ALERT_WORKFLOW_FILE = "alert.yml";
export const CONFERENCE_WATCH_WORKFLOW_FILE = "conference-watch.yml";
/** UTC weekday (0 = Sunday) on which conference-watch.yml is dispatched. */
export const CONFERENCE_WATCH_WEEKDAY = 1;
/** R4-3 per-theme new-paper feeds, dispatched on the same weekday. */
export const THEME_FEEDS_WORKFLOW_FILE = "theme-feeds.yml";
/** Window passed to theme-feeds.yml: a week of runs plus OpenAlex's indexing lag. */
export const THEME_FEEDS_DAYS = "45";
/**
 * #711: R2-6 quota-degraded theme retries, dispatched EVERY day (no weekday
 * gate). With nothing pending the workflow is a no-op. This runs at
 * 00:30 UTC, before the Gemini free-tier reset (midnight Pacific =
 * 07:00/08:00 UTC, depending on DST); see the workflow's header for why
 * that is acceptable.
 */
export const REGEN_RETRY_WORKFLOW_FILE = "regen-retry.yml";
/** KV key (CONFIG_KV) holding {@link WatchdogState} as JSON. */
export const KV_KEY_WATCHDOG_STATE = "watchdog_state";
/** Re-send an unchanged, still-open problem set after this long. */
export const REMINDER_INTERVAL_MS = 7 * 86_400_000;
/** workflow_dispatch input values are capped well below GitHub's 65,535 limit. */
export const MAX_SUMMARY_CHARS = 6000;

export interface WatchdogKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface WatchdogState {
  /**
   * Sorted CORE (non-followup) problem keys of the last successfully
   * dispatched alert ("" = none open). #705: follow-up keys live in
   * alerted_followups instead — they are ephemeral (24 h window) and must
   * not drive the resolved / fingerprint-change decision.
   */
  alerted_fingerprint: string;
  alerted_at: string | null;
  /**
   * #705: sorted followup:* keys already notified. A new key triggers a
   * one-off low-priority notification. Follow-ups get no 7-day reminder.
   * Age-out is silent while a core alert is open or another notified
   * follow-up is still in the window; when a follow-up-only alert opened
   * the issue (alerted_fingerprint === "") and EVERY notified follow-up
   * has aged out, decideAlert returns "resolved" once to close it (#705
   * re-review — otherwise that issue would stay open forever).
   */
  alerted_followups: string;
  /** Published-theme baseline for the drop check. */
  published_themes: number | null;
  /** #930: consecutive ticks the lag check could not verify (absent = 0). */
  lag_unverified_streak?: number;
  /** #1204: the leftover `planned_pause` mark was already mentioned (absent = no). */
  pause_hint_said?: true;
  last_run_at: string | null;
}

export const EMPTY_STATE: WatchdogState = {
  alerted_fingerprint: "",
  alerted_at: null,
  alerted_followups: "",
  published_themes: null,
  last_run_at: null,
};

/** #930: a "could not verify production" result is reported from this many ticks in a row. */
export const LAG_UNVERIFIED_TICKS = 2;
const PRODUCTION_LAG_KEY_PREFIX = "prod-lag:";

/** The line for an open lag key this tick could not check again (#932). */
function carriedLagMessage(key: string): string {
  if (key === PRODUCTION_LAG_UNVERIFIED_KEY) {
    return "【低優先】前回知らせた「本番の版を確かめられなかった」は、今回もまだ確かめられていない";
  }
  if (key.startsWith(`${PRODUCTION_LAG_KEY_PREFIX}rollback:`)) {
    return "【低優先】前回知らせたロールバック後の未反映の変更は、今回は確かめられなかった（解消は未確認）";
  }
  return "【低優先】前回知らせた本番の遅れは、今回は確かめられなかった（解消は未確認）";
}

/** #704/#705: key prefix of the ephemeral low-priority follow-up problems. */
export const FOLLOWUP_KEY_PREFIX = "followup:";

export function isFollowupKey(key: string): boolean {
  return key.startsWith(FOLLOWUP_KEY_PREFIX);
}

export function parseState(raw: string | null): WatchdogState {
  if (!raw) return { ...EMPTY_STATE };
  try {
    const v = JSON.parse(raw) as Partial<WatchdogState>;
    // #705: state written before this change kept followup keys inside the
    // single fingerprint. Move them to alerted_followups so they are not
    // read as an open core alert (which would dispatch a false "resolved").
    const fpLines = (typeof v.alerted_fingerprint === "string" ? v.alerted_fingerprint : "")
      .split("\n")
      .filter((k) => k !== "");
    const core = fpLines.filter((k) => !isFollowupKey(k)).sort();
    const storedFollowups =
      typeof v.alerted_followups === "string" ? v.alerted_followups.split("\n") : [];
    const followups = [
      ...new Set([...storedFollowups.filter((k) => k !== ""), ...fpLines.filter(isFollowupKey)]),
    ].sort();
    return {
      alerted_fingerprint: core.join("\n"),
      alerted_at: typeof v.alerted_at === "string" ? v.alerted_at : null,
      alerted_followups: followups.join("\n"),
      published_themes:
        typeof v.published_themes === "number" && Number.isFinite(v.published_themes)
          ? v.published_themes
          : null,
      last_run_at: typeof v.last_run_at === "string" ? v.last_run_at : null,
      ...(typeof v.lag_unverified_streak === "number" && v.lag_unverified_streak > 0
        ? { lag_unverified_streak: v.lag_unverified_streak }
        : {}),
      ...(v.pause_hint_said === true ? { pause_hint_said: true as const } : {}),
    };
  } catch {
    return { ...EMPTY_STATE };
  }
}

export function fingerprint(problems: readonly Problem[]): string {
  return [...new Set(problems.map((p) => p.key))].sort().join("\n");
}

export type AlertDecision =
  | { action: "none" }
  | { action: "problem"; reason: "new" | "reminder"; notify: Problem[] }
  | { action: "resolved" };

/**
 * #705: follow-up (followup:*) problems are ephemeral — visible for at most
 * one 24 h window — and do not drive the CORE issue lifecycle:
 *  - the resolved / new / reminder decision uses ONLY core (non-followup)
 *    problems against the core fingerprint (state.alerted_fingerprint);
 *  - while a core alert is open, a follow-up key that ages out is dropped
 *    silently (never "resolved", never a re-send of the unchanged core set);
 *  - a NEW follow-up key is notified once: on its own when the core set is
 *    unchanged (visitor problems are not re-sent), or alongside a core
 *    new/reminder alert;
 *  - follow-ups get no 7-day reminder (chosen behaviour: low priority,
 *    time-boxed to 24 h, notified once — see docs/design/54 §3.10.7).
 * #705 re-review (issue lifecycle): a follow-up-only alert OPENS the
 * watchdog issue while no core alert is open (alerted_fingerprint === "").
 * When every notified follow-up has aged out, return "resolved" ONCE so
 * alert.yml closes that issue; runScheduled clears alerted_followups on
 * the resolved dispatch, so the next tick is silent again.
 * `notify` carries exactly the problems the alert summary should list.
 */
export function decideAlert(
  problems: readonly Problem[],
  state: WatchdogState,
  now: Date,
): AlertDecision {
  const core = problems.filter((p) => !isFollowupKey(p.key));
  const followups = problems.filter((p) => isFollowupKey(p.key));
  const coreFp = fingerprint(core);
  const notifiedFollowups = new Set(
    state.alerted_followups ? state.alerted_followups.split("\n") : [],
  );
  const newFollowups = followups.filter((p) => !notifiedFollowups.has(p.key));

  if (core.length === 0) {
    if (newFollowups.length > 0) {
      // Notify the new follow-up even when the core set just healed; the
      // core fingerprint is kept so the next tick sends "resolved".
      return { action: "problem", reason: "new", notify: newFollowups };
    }
    if (state.alerted_fingerprint) return { action: "resolved" };
    // No core alert is open. If a follow-up-only alert opened the issue
    // (notified follow-ups exist) and every one of them has aged out of the
    // 24 h window, close that issue once with "resolved". While any notified
    // follow-up is still current the issue stays open (silent).
    const currentFollowups = new Set(followups.map((p) => p.key));
    if (
      notifiedFollowups.size > 0 &&
      [...notifiedFollowups].every((k) => !currentFollowups.has(k))
    ) {
      return { action: "resolved" };
    }
    return { action: "none" };
  }
  if (coreFp !== state.alerted_fingerprint) {
    return { action: "problem", reason: "new", notify: [...core, ...newFollowups] };
  }
  const last = state.alerted_at ? Date.parse(state.alerted_at) : Number.NaN;
  if (Number.isNaN(last) || now.getTime() - last >= REMINDER_INTERVAL_MS) {
    return { action: "problem", reason: "reminder", notify: [...core, ...newFollowups] };
  }
  if (newFollowups.length > 0) {
    return { action: "problem", reason: "new", notify: newFollowups };
  }
  return { action: "none" };
}

/**
 * #1204: the line about a planned stop, or about its mark left behind (once).
 * The operator's `reason` stays out of it: the Issue is public.
 */
export function pauseNote(pause: PauseState, hintSaid: boolean): string | null {
  if (pause.kind === "planned") {
    return `新しいテーマの受付は、予定どおり止めている（${pause.since} から）`;
  }
  if (pause.kind === "left" && !hintSaid) {
    return "受付は開いているが、わざと止めた印（KV の planned_pause）が残っている。このままだと、次に思わず止まったときに知らせが出ないことがあるので、印を消す";
  }
  return null;
}

export function buildSummary(
  previousFingerprint: string,
  decision: AlertDecision,
  now: Date,
  note: string | null = null,
): string {
  const text = alertText(previousFingerprint, decision, now);
  if (note === null) return text;
  // After the problems, so that a cut at the limit drops the note first.
  const withNote = `${text || `${now.toISOString()} の見張り`}\n\n状態（異常ではない）: ${note}`;
  return withNote.length > MAX_SUMMARY_CHARS ? text : withNote;
}

function alertText(previousFingerprint: string, decision: AlertDecision, now: Date): string {
  const at = now.toISOString();
  if (decision.action === "resolved") {
    // #705 re-review: an empty previous CORE fingerprint means the open
    // issue was opened by a follow-up-only alert and every notified
    // follow-up has aged out of the 24 h window. Nothing was fixed — the
    // summary must say the notification window ended, not claim the
    // problem was resolved (alert.yml posts this as the closing comment).
    if (previousFingerprint === "") {
      return `${at} の見張り: 低優先の問題（追従 run の失敗）は 24 時間を過ぎたため対象外にしました。問題の修正ではなく、通知期間の終了です。`;
    }
    return `${at} の見張りでは問題は見つかりませんでした（前回までの問題は解消）。`;
  }
  if (decision.action !== "problem") return "";
  const before = new Set(previousFingerprint ? previousFingerprint.split("\n") : []);
  const lines = decision.notify.map((p) => `- ${before.has(p.key) ? "" : "🆕 "}${p.message}`);
  const head =
    decision.reason === "reminder"
      ? `${at} の見張り: 次の問題が続いています（7 日ごとの再通知）。`
      : `${at} の見張りで問題が見つかりました。`;
  const text = `${head}\n\n${lines.join("\n")}`;
  return text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS - 1)}…` : text;
}

export async function dispatchWorkflowFile(
  fetchImpl: FetchLike,
  env: Pick<Env, "GH_OWNER" | "GH_REPO" | "GH_REF" | "GH_DISPATCH_PAT">,
  workflowFile: string,
  inputs: Record<string, string>,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  if (!env.GH_DISPATCH_PAT?.trim()) return { ok: false, detail: "GH_DISPATCH_PAT is not set" };
  const url = `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/actions/workflows/${workflowFile}/dispatches`;
  try {
    const resp = await fetchImpl(url, {
      method: "POST",
      redirect: "manual",
      headers: { ...githubHeaders(env.GH_DISPATCH_PAT), "content-type": "application/json" },
      body: JSON.stringify({ ref: env.GH_REF, inputs }),
    });
    if (resp.ok) return { ok: true };
    const body = (await resp.text().catch(() => "")).split(env.GH_DISPATCH_PAT).join("[redacted]");
    return { ok: false, detail: `${resp.status} ${body.slice(0, 300)}` };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

export interface ScheduledDeps {
  fetch: FetchLike;
  kv: WatchdogKv;
  now?: () => Date;
  log?: (message: string) => void;
  siteOrigin?: string;
  /** #958: the Publisher DO for the daily check (default: the PUBLISHER binding). */
  publisher?: PublisherBackend | null;
  /** #1108: the route ledger; absent = not checked (index.ts always passes it). */
  themeRoute?: ThemeRouteBackend;
}

/**
 * #958: the Publisher's daily check, only while PUBLISHER_ENABLED is "1"
 * (otherwise no DO and no GitHub call at all). Never throws.
 */
export async function checkPublisherDaily(
  env: Env,
  deps: Pick<ScheduledDeps, "fetch" | "publisher">,
  now: Date,
  log: (message: string) => void,
): Promise<Problem[]> {
  if (env.PUBLISHER_ENABLED !== "1") return [];
  try {
    const publisher =
      deps.publisher !== undefined
        ? deps.publisher
        : env.PUBLISHER
          ? productionPublisherBackend(env.PUBLISHER)
          : null;
    return await runPublisherDailyCheck(env, {
      fetch: deps.fetch,
      nowMs: now.getTime(),
      publisher,
      log,
    });
  } catch (error) {
    log(`watchdog: publisher daily check threw: ${String(error)}`);
    return [
      {
        key: "publisher-daily:threw",
        message: "【Publisher の毎日の検査】検査が例外で止まった（Workers Logs を見る）",
      },
    ];
  }
}

export interface ScheduledResult {
  problems: Problem[];
  decision: AlertDecision;
  alertDispatched: boolean;
  conferenceWatchDispatched: boolean;
  themeFeedsDispatched: boolean;
  regenRetryDispatched: boolean;
  state: WatchdogState;
}

export async function runScheduled(
  env: Env,
  scheduledTime: number,
  deps: ScheduledDeps,
): Promise<ScheduledResult> {
  const log = deps.log ?? ((m: string) => console.log(m));
  const now = deps.now ? deps.now() : new Date(scheduledTime);
  const site = deps.siteOrigin ?? PUBLIC_ORIGIN;

  let rawState: string | null = null;
  try {
    rawState = await deps.kv.get(KV_KEY_WATCHDOG_STATE);
  } catch (error) {
    log(`watchdog: KV read failed: ${String(error)}`);
  }
  const state = parseState(rawState);

  const [pages, health, quotaDo, themes, github, pending, lag, publisherDaily, themeRoute] =
    await Promise.all([
      checkPages(deps.fetch, site),
      checkHealth(env, now),
      checkQuotaDurableObject(env),
      checkPublishedThemes(deps.fetch, site, state.published_themes),
      // #704: the follow-up failure window (last 24 h) is measured against
      // the same clock as the rest of the scheduled run.
      checkWorkflows(deps.fetch, env, WATCHDOG_WORKFLOWS, now),
      checkRegenPending(deps.fetch, env),
      // #925: production must not lag develop's served-path changes.
      // #930: a throw must not drop the other checks' results.
      checkProductionLag(deps.fetch, env, now).catch((error: unknown) => {
        log(`watchdog: production lag check threw: ${String(error)}`);
        return productionLagUnverified("検査が例外で止まった");
      }),
      // #958: off (no call) unless PUBLISHER_ENABLED is "1".
      checkPublisherDaily(env, deps, now, log),
      deps.themeRoute ? checkThemeRoute(deps.themeRoute) : [],
    ]);
  // #925: when the PAT itself is refused, checkWorkflows already reports it
  // once; the lag check's "could not verify" would only repeat that cause.
  const authFailed = github.problems.some((p) => p.key.startsWith("github:auth:"));
  let lagProblems = authFailed ? lag.filter((p) => p.key !== PRODUCTION_LAG_UNVERIFIED_KEY) : lag;
  // #937: the dropped verdict still means "not checked": keep the open lag
  // keys, or the recovery tick would report the same lag as new.
  const lagHiddenByAuth = authFailed && lagProblems.length < lag.length;
  // #930: one failed read (a single GitHub 5xx) neither opens nor closes the
  // issue. #932: while the check cannot verify, the open lag keys stay (also
  // from the threshold on, next to "could not verify"), so a recovery does
  // not report the same lag as new.
  const lagStreak = lagProblems.some((p) => p.key === PRODUCTION_LAG_UNVERIFIED_KEY)
    ? (state.lag_unverified_streak ?? 0) + 1
    : 0;
  if (lagStreak > 0 || lagHiddenByAuth) {
    const verdict = lagStreak > 0 && lagStreak < LAG_UNVERIFIED_TICKS ? [] : lagProblems;
    const carried = state.alerted_fingerprint
      .split("\n")
      .filter((key) => key.startsWith(PRODUCTION_LAG_KEY_PREFIX))
      .filter((key) => !(lagHiddenByAuth && key === PRODUCTION_LAG_UNVERIFIED_KEY))
      .filter((key) => !verdict.some((p) => p.key === key))
      .map((key) => ({ key, message: carriedLagMessage(key) }));
    lagProblems = [...carried, ...verdict];
  }
  const problems: Problem[] = [
    ...health.problems,
    ...quotaDo,
    ...pages,
    ...themes.problems,
    ...github.problems,
    ...patExpiryProblems(github.patExpiresAt, now),
    ...pending,
    ...lagProblems,
    ...publisherDaily,
    // The same Durable Object: when it is down, `quotaDo` says so once.
    ...(quotaDo.length > 0 ? [] : themeRoute),
  ];

  // Only the production (live) Worker dispatches anything; a preview /
  // `wrangler dev --test-scheduled` run checks and logs only.
  const live = env.DISPATCH_MODE === "live";
  if (!live) log("watchdog: DISPATCH_MODE is not live — checks only, no dispatch");

  // P1-4: weekly R3 new-edition watcher (GitHub's schedule is unreliable).
  let conferenceWatchDispatched = false;
  if (live && new Date(scheduledTime).getUTCDay() === CONFERENCE_WATCH_WEEKDAY) {
    const r = await dispatchWorkflowFile(deps.fetch, env, CONFERENCE_WATCH_WORKFLOW_FILE, {});
    if (r.ok) {
      conferenceWatchDispatched = true;
    } else {
      problems.push({
        key: "dispatch:conference-watch",
        message: `conference-watch.yml を起動できなかった（${r.detail}）`,
      });
    }
  }

  // R4-3: weekly new-paper feeds (OpenAlex citing works; ~$0.01 a run).
  let themeFeedsDispatched = false;
  if (live && new Date(scheduledTime).getUTCDay() === CONFERENCE_WATCH_WEEKDAY) {
    const r = await dispatchWorkflowFile(deps.fetch, env, THEME_FEEDS_WORKFLOW_FILE, {
      days: THEME_FEEDS_DAYS,
    });
    if (r.ok) {
      themeFeedsDispatched = true;
    } else {
      problems.push({
        key: "dispatch:theme-feeds",
        message: `theme-feeds.yml を起動できなかった（${r.detail}）`,
      });
    }
  }

  // #711: daily R2-6 retry of quota-degraded themes (no weekday gate).
  let regenRetryDispatched = false;
  if (live) {
    const r = await dispatchWorkflowFile(deps.fetch, env, REGEN_RETRY_WORKFLOW_FILE, {});
    if (r.ok) {
      regenRetryDispatched = true;
    } else {
      problems.push({
        key: "dispatch:regen-retry",
        message: `regen-retry.yml を起動できなかった（${r.detail}）`,
      });
    }
  }

  const decision = decideAlert(problems, state, now);
  const coreFp = fingerprint(problems.filter((p) => !isFollowupKey(p.key)));
  const followupFp = fingerprint(problems.filter((p) => isFollowupKey(p.key)));
  const next: WatchdogState = {
    ...state,
    published_themes:
      themes.count !== null && themes.count >= 1 ? themes.count : state.published_themes,
    last_run_at: now.toISOString(),
  };
  if (lagStreak > 0) next.lag_unverified_streak = lagStreak;
  else delete next.lag_unverified_streak;
  // #705: prune notified follow-up keys that left the 24 h window even when
  // nothing is dispatched (silent age-out while a core alert is open or
  // another notified follow-up is still current). When the follow-up-only
  // alert was the only thing keeping the issue open, decideAlert returns
  // "resolved" instead and the dispatch below clears the state (#705
  // re-review).
  if (decision.action === "none") {
    next.alerted_followups = followupFp;
  }
  // #1204: a planned stop never starts an alert. The leftover mark is said once,
  // at the latest as a `note`, which only comments on an already open issue.
  const note = pauseNote(health.pause, state.pause_hint_said === true);
  const hint = health.pause.kind === "left" ? note : null;
  if (health.pause.kind === "planned" || health.pause.kind === "none") delete next.pause_hint_said;
  let alertDispatched = false;
  if (live && decision.action !== "none") {
    const summary = buildSummary(state.alerted_fingerprint, decision, now, note);
    const r = await dispatchWorkflowFile(deps.fetch, env, ALERT_WORKFLOW_FILE, {
      status: decision.action,
      summary,
    });
    if (r.ok) {
      alertDispatched = true;
      if (hint) next.pause_hint_said = true;
      if (decision.action === "resolved") {
        next.alerted_fingerprint = "";
        next.alerted_at = null;
      } else if (decision.notify.some((p) => !isFollowupKey(p.key))) {
        // Core problems are part of this alert: advance the core fingerprint
        // and the reminder clock.
        next.alerted_fingerprint = coreFp;
        next.alerted_at = now.toISOString();
      }
      // A follow-up-only alert leaves the core fingerprint and reminder
      // clock untouched (the visitor problems were not re-sent). If the
      // core set just healed, its fingerprint is kept so the next tick
      // sends "resolved".
      next.alerted_followups = followupFp;
    } else {
      // State is not advanced: the next run retries the same alert.
      log(`watchdog: alert dispatch failed: ${r.detail}`);
    }
  } else if (live && hint) {
    const r = await dispatchWorkflowFile(deps.fetch, env, ALERT_WORKFLOW_FILE, {
      status: "note",
      summary: buildSummary(state.alerted_fingerprint, decision, now, hint),
    });
    if (r.ok) next.pause_hint_said = true;
    else log(`watchdog: note dispatch failed: ${r.detail}`);
  }
  if (note) log(`watchdog: state, not a problem: ${note}`);
  if (health.pause.kind === "planned") log(`watchdog: planned pause: ${health.pause.reason}`);

  log(
    `watchdog: ${problems.length} problem(s); decision=${decision.action}; ` +
      `alert=${alertDispatched}; conference-watch=${conferenceWatchDispatched}; ` +
      `theme-feeds=${themeFeedsDispatched}; regen-retry=${regenRetryDispatched}` +
      (problems.length ? `\n${problems.map((p) => `  - ${p.key}`).join("\n")}` : ""),
  );
  try {
    await deps.kv.put(KV_KEY_WATCHDOG_STATE, JSON.stringify(next));
  } catch (error) {
    log(`watchdog: KV write failed: ${String(error)}`);
  }
  return {
    problems,
    decision,
    alertDispatched,
    conferenceWatchDispatched,
    themeFeedsDispatched,
    regenRetryDispatched,
    state: next,
  };
}
