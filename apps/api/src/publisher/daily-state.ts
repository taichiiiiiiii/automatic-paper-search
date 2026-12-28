/**
 * design 57 §5.6・§5.7・§10・I11・I12 (#958, stage 3 PR8e-2): the daily
 * check's state in the Publisher DO, as pure rules over `PublisherState`.
 *
 *   daily_check_input   → the anchor tips + the ledger facts the check needs
 *   record_daily_check  → store the run's result atomically:
 *                         finished: anchor := the tips the walk returned
 *                                   (daily-check.ts advances a ref only when
 *                                   its walk was complete), findings upserted;
 *                         failed:   anchor unchanged, fail streak + 1.
 *                         Compare-and-set on the anchor the run started from
 *                         (two racing runs cannot move it backwards).
 *   ack_daily_findings  → the operator closes findings by key
 *
 * The first two are internal (only the Worker's `scheduled()` calls them,
 * never the `/api/publisher/:op` route): a holder of the Workflow bearer
 * token must not be able to move the anchor past a commit nobody checked.
 * Acknowledging is the operator's (route, bearer): it can only close a
 * finding that was already stored, and so already alerted.
 *
 * Findings are sticky: a commit-specific finding is seen by one run only
 * (the next run walks from the new anchor), so the watchdog would read its
 * disappearance as "resolved". They stay open in the DO, and in every
 * watchdog run's problem set (deduped by key, weekly reminder), until an
 * operator acknowledges them.
 */

import type { DailyFinding } from "./daily-check.js";
import {
  alert,
  CHANNEL_REF,
  type DailyCheckMeta,
  type LedgerEntry,
  type PublisherState,
  type RuleContext,
  type RuleResult,
  type StoredDailyFinding,
} from "./rules.js";

const ROW = "check";
const SHA1_RE = /^[0-9a-f]{40}$/;
/** Bound on stored open findings (the oldest go first; the cap itself is a finding). */
export const MAX_DAILY_FINDINGS = 200;
/** A failing run is reported from this many runs in a row (one GitHub 5xx is not news). */
export const DAILY_FAIL_ALERT_STREAK = 2;
export const DAILY_FINDING_KEY_PREFIX = "publisher-daily:";
// daily-check.ts `finding()`: `publisher-daily:<kind>:<sha or ->:<path or ->` (a path may hold any character but a line break).
const DEVELOP_REF = "refs/heads/develop";
const STAGE3_REF = CHANNEL_REF.shadow;
const KEY_RE = /^publisher-daily:[a-z_]{1,40}:(?:[0-9a-f]{40}|-):[^\r\n]{1,1000}$/;
const FINDING_KINDS_RE = /^[a-z_]{1,40}$/;
const ERROR_RE = /^[a-z0-9_]{1,64}$/;

const ok = (body: Record<string, unknown> = {}): RuleResult => ({
  status: 200,
  body: { ok: true, ...body },
});
const refuse = (status: number, error: string): RuleResult => ({
  status,
  body: { ok: false, error },
});

function metaOf(s: PublisherState): DailyCheckMeta {
  return (
    s.daily[ROW] ?? {
      tips: null,
      fail_streak: 0,
      last_error: null,
      last_run_at: null,
      last_ok_at: null,
    }
  );
}

type Tips = NonNullable<DailyCheckMeta["tips"]>;

function tipsOf(raw: unknown): Tips | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const t = raw as Record<string, unknown>;
  if (typeof t.develop !== "string" || !SHA1_RE.test(t.develop)) return undefined;
  if (t.shadow !== null && (typeof t.shadow !== "string" || !SHA1_RE.test(t.shadow))) {
    return undefined;
  }
  return { develop: t.develop, shadow: t.shadow as string | null };
}

const sameTips = (a: Tips | null, b: Tips | null) =>
  a === null || b === null ? a === b : a.develop === b.develop && a.shadow === b.shadow;

/** The problems the watchdog reports for the DO's daily state (sorted by key). */
export function dailyProblems(s: PublisherState): { key: string; message: string }[] {
  const out = Object.values(s.daily_findings)
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map((f) => ({ key: f.key, message: `【Publisher の毎日の検査】${f.message}` }));
  const m = metaOf(s);
  if (m.fail_streak >= DAILY_FAIL_ALERT_STREAK) {
    out.push({
      key: `${DAILY_FINDING_KEY_PREFIX}check_failed`,
      message: `【Publisher の毎日の検査】${m.fail_streak} 回続けて最後まで回せていない（${
        m.last_error ?? "原因不明"
      }）。前回の先端から先の App の commit はまだ確かめていない`,
    });
  }
  return out;
}

/** `daily_check_input`: what the run needs from the DO. */
export function dailyCheckInput(s: PublisherState): RuleResult {
  const ledger = Object.values(s.ledger).map((e: LedgerEntry) => ({
    commit_sha: e.commit_sha,
    kind: e.kind,
    ref: e.ref,
    parent_shas: e.parent_shas,
    state: e.state,
  }));
  // `problems`: what stays open even when this run cannot record (the watchdog
  // must not read a failed run as "resolved").
  return ok({ tips: metaOf(s).tips, ledger, problems: dailyProblems(s) });
}

export interface RecordDailyCheckRequest {
  /** The anchor the run started from (null on the first run): compare-and-set. */
  expected_tips: unknown;
  /** A finished run: its next anchor and its findings. */
  tips?: unknown;
  findings?: unknown;
  /** A run that could not finish: a short code (no message text from GitHub). */
  error?: unknown;
}

function findingOf(raw: unknown): DailyFinding | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const f = raw as Record<string, unknown>;
  if (typeof f.key !== "string" || !KEY_RE.test(f.key)) return null;
  if (typeof f.kind !== "string" || !FINDING_KINDS_RE.test(f.kind)) return null;
  if (f.sha !== null && (typeof f.sha !== "string" || !SHA1_RE.test(f.sha))) return null;
  if (f.path !== null && (typeof f.path !== "string" || f.path.length > 1000)) return null;
  if (typeof f.message !== "string" || f.message.length === 0) return null;
  // One line, bounded (it ends up in the watchdog issue).
  const message = f.message.replace(/[\r\n]+/g, " ");
  return {
    key: f.key,
    kind: f.kind as DailyFinding["kind"],
    sha: f.sha as string | null,
    path: f.path as string | null,
    message: message.length > 600 ? `${message.slice(0, 599)}…` : message,
  };
}

/** `record_daily_check`: one run's result, in one transaction with the anchor. */
export function recordDailyCheck(
  s: PublisherState,
  ctx: RuleContext,
  req: RecordDailyCheckRequest,
): RuleResult {
  const expected = tipsOf(req.expected_tips);
  if (expected === undefined) return refuse(400, "bad_expected_tips");
  const m = metaOf(s);
  if (!sameTips(m.tips, expected)) return refuse(409, "daily_tips_moved");
  const failed = req.error !== undefined;
  if (failed) {
    if (typeof req.error !== "string" || !ERROR_RE.test(req.error)) {
      return refuse(400, "bad_error");
    }
    s.daily[ROW] = {
      ...m,
      fail_streak: m.fail_streak + 1,
      last_error: req.error,
      last_run_at: ctx.now,
    };
    return ok({ problems: dailyProblems(s) });
  }
  const next = tipsOf(req.tips);
  if (next === undefined || next === null) return refuse(400, "bad_tips");
  // An anchor never goes back to null once cf/shadow was seen (daily-check.ts #808).
  if (m.tips !== null && m.tips.shadow !== null && next.shadow === null) {
    return refuse(400, "bad_tips");
  }
  // M1: a finding the DO cannot take is skipped and counted, never a reason to refuse
  // the run (a refused run freezes the anchor forever and the same run fails every day).
  const rawFindings = Array.isArray(req.findings) ? req.findings : [];
  let invalid = Array.isArray(req.findings) ? 0 : 1;
  const findings: DailyFinding[] = [];
  rawFindings.forEach((raw, i) => {
    const f = i < 2 * MAX_DAILY_FINDINGS ? findingOf(raw) : null;
    if (f === null) invalid++;
    else findings.push(f);
  });
  if (invalid > 0) {
    findings.push({
      key: `${DAILY_FINDING_KEY_PREFIX}findings_invalid:-:-`,
      kind: "findings_invalid",
      sha: null,
      path: null,
      message: `検査の知らせのうち ${invalid} 件は形が合わず保存できなかった（今回の run の分。commit を直接確かめる）`,
    });
  }
  for (const f of findings) {
    const prev = s.daily_findings[f.key];
    s.daily_findings[f.key] = {
      ...f,
      first_seen_at: prev?.first_seen_at ?? ctx.now,
      last_seen_at: ctx.now,
    } satisfies StoredDailyFinding;
    // #1067 (the #1068 review): a late landing this check found first is told —
    // a later prod claim that finds it too adds nothing, also after the ack.
    if (f.kind === "abandoned_commit_on_ref" && f.sha !== null) {
      const v = s.versions[s.ledger[f.sha]?.version_id ?? ""];
      if (v?.channel === "prod") v.landed_alerted_at ??= ctx.now;
    }
  }
  // Bounded: drop the oldest open findings beyond the cap, and say so (sticky too).
  const open = Object.values(s.daily_findings).sort(
    (a, b) => a.first_seen_at - b.first_seen_at || (a.key < b.key ? -1 : 1),
  );
  const overflowKey = `${DAILY_FINDING_KEY_PREFIX}findings_dropped:-:-`;
  if (open.length > MAX_DAILY_FINDINGS) {
    // After the drop: MAX rows including the overflow row. The overflow row itself is never
    // dropped and not counted in `drop`; when it already exists it needs no extra room.
    const room = s.daily_findings[overflowKey] ? 0 : 1;
    const drop = open
      .filter((f) => f.key !== overflowKey)
      .slice(0, open.length - MAX_DAILY_FINDINGS + room);
    for (const f of drop) delete s.daily_findings[f.key];
    const prev = s.daily_findings[overflowKey];
    s.daily_findings[overflowKey] = {
      key: overflowKey,
      kind: "findings_dropped",
      sha: null,
      path: null,
      message: `未確認の知らせが ${MAX_DAILY_FINDINGS} 件を超えたので古いものから今回 ${drop.length} 件を外した（DO の state で残りを確かめる）`,
      first_seen_at: prev?.first_seen_at ?? ctx.now,
      last_seen_at: ctx.now,
    };
  }
  s.daily[ROW] = {
    tips: next,
    fail_streak: 0,
    last_error: null,
    last_run_at: ctx.now,
    last_ok_at: ctx.now,
  };
  return ok({ problems: dailyProblems(s), stored: findings.length });
}

const ACKED_KEY = `${DAILY_FINDING_KEY_PREFIX}findings_acked:-:-`;
const REASON_MAX = 300;
const reasonOf = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const r = raw.replace(/[\r\n]+/g, " ").trim();
  return r.length === 0 ? null : r.slice(0, REASON_MAX);
};

/**
 * `ack_daily_findings` (operator): close open findings by key; unknown keys are
 * listed. A non-empty `reason` is required; the close is written to the audit
 * rows (`alerts`: keys, time, reason) and leaves one follow-up problem
 * (`findings_acked`, one key: a second ack updates it, it does not add another)
 * so that closing is visible in the watchdog issue until someone acks that too.
 */
export function ackDailyFindings(
  s: PublisherState,
  ctx: RuleContext,
  req: { keys?: unknown; reason?: unknown },
): RuleResult {
  const keys = req.keys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_DAILY_FINDINGS + 1) {
    return refuse(400, "bad_keys");
  }
  if (keys.some((k) => typeof k !== "string" || !k.startsWith(DAILY_FINDING_KEY_PREFIX))) {
    return refuse(400, "bad_keys");
  }
  const reason = reasonOf(req.reason);
  if (reason === null) return refuse(400, "reason_required");
  // M2: a reset's own finding (and the follow-up of an ack) must be reported by a daily run
  // at least once before anyone can close it: no silent reset-then-ack inside one window.
  const lastRun = metaOf(s).last_run_at;
  for (const k of keys as string[]) {
    const f = s.daily_findings[k];
    if (
      f &&
      (f.kind === "anchor_reset" || k === ACKED_KEY) &&
      (lastRun === null || f.first_seen_at >= lastRun)
    ) {
      return refuse(409, "not_yet_reported");
    }
  }
  const acked: string[] = [];
  const unknown: string[] = [];
  for (const k of keys as string[]) {
    if (s.daily_findings[k]) {
      delete s.daily_findings[k];
      acked.push(k);
    } else {
      unknown.push(k);
    }
  }
  const real = acked.filter((k) => k !== ACKED_KEY);
  if (acked.length > 0) {
    alert(s, ctx.now, "daily_findings_acked", null, `${reason} :: ${acked.join(" ")}`);
  }
  if (real.length > 0) {
    const prev = s.daily_findings[ACKED_KEY];
    s.daily_findings[ACKED_KEY] = {
      key: ACKED_KEY,
      kind: "findings_acked",
      sha: null,
      path: null,
      message: `オペレーターが ${real.length} 件の知らせを確認済みにして閉じた（理由: ${reason}。記録は DO の alerts の daily_findings_acked）`,
      first_seen_at: prev?.first_seen_at ?? ctx.now,
      last_seen_at: ctx.now,
    };
  }
  return ok({ acked, unknown });
}

/**
 * `reset_daily_anchor` (operator, bearer): set the anchor by hand when a ref's walk
 * can never finish (`too_many_commits` keeps the anchor and the same finding
 * every day). Only the FORMAT of the tips is checked here (40 hex; the DO has no
 * GitHub access): the operator confirms they exist and are reachable first
 * (runbook). Commits before the new tips are NOT checked afterwards: the reason
 * is required and the reset is written to the audit rows.
 */
export function resetDailyAnchor(
  s: PublisherState,
  ctx: RuleContext,
  req: { tips?: unknown; reason?: unknown },
): RuleResult {
  const next = tipsOf(req.tips);
  if (next === undefined || next === null) return refuse(400, "bad_tips");
  const reason = reasonOf(req.reason);
  if (reason === null) return refuse(400, "reason_required");
  const m = metaOf(s);
  // L4: the shadow anchor never goes back to null once seen.
  if (m.tips !== null && m.tips.shadow !== null && next.shadow === null) {
    return refuse(400, "bad_tips");
  }
  // M2: only for a stuck anchor: an open walk_incomplete finding for a ref whose tip this
  // changes, or a fail streak that is already alerted. Otherwise it is a silent skip.
  // #960 (3): "stuck" = the LATEST run still reported the walk_incomplete
  // (`last_seen_at === last_run_at`); a sticky one from an older run whose walk
  // has since finished licenses nothing.
  const stuckOn = (ref: string) =>
    m.last_run_at !== null &&
    Object.values(s.daily_findings).some(
      (f) => f.kind === "walk_incomplete" && f.path === ref && f.last_seen_at === m.last_run_at,
    );
  const developMoves = m.tips !== null && next.develop !== m.tips.develop;
  const shadowMoves = next.shadow !== (m.tips?.shadow ?? null);
  const stuckDevelop = stuckOn(DEVELOP_REF);
  const stuckShadow = stuckOn(STAGE3_REF);
  const streak = m.fail_streak >= DAILY_FAIL_ALERT_STREAK;
  const stuckWalk = (developMoves && stuckDevelop) || (shadowMoves && stuckShadow);
  if (!stuckWalk && !streak) {
    return refuse(409, "reset_not_needed");
  }
  // #960 (2): when only one ref is stuck (and no failing streak), the reset may
  // move that ref only — moving the healthy one would skip commits nobody checked.
  if (!streak && ((developMoves && !stuckDevelop) || (shadowMoves && !stuckShadow))) {
    return refuse(409, "reset_moves_healthy_ref");
  }
  const sh = (v: string | null) => (v === null ? "なし" : v.slice(0, 12));
  // #960 (N1): the key carries the reset's time, so a second reset at the same
  // develop tip is a NEW finding (new fingerprint, first_seen_at = now) that
  // cannot be acked before a daily run reported it (M2 below in ack).
  const key = `${DAILY_FINDING_KEY_PREFIX}anchor_reset:${next.develop}:${ctx.now}`;
  s.daily_findings[key] = {
    key,
    kind: "anchor_reset",
    sha: next.develop,
    path: null,
    message: `オペレーターが検査の起点を手で動かした（develop ${sh(m.tips?.develop ?? null)} → ${sh(
      next.develop,
    )}、cf/shadow ${sh(m.tips?.shadow ?? null)} → ${sh(next.shadow)}。理由: ${reason}）。この間の commit は確かめていない`,
    first_seen_at: ctx.now,
    last_seen_at: ctx.now,
  };
  alert(
    s,
    ctx.now,
    "daily_anchor_reset",
    null,
    `${JSON.stringify(m.tips)} -> ${JSON.stringify(next)} :: ${reason}`,
  );
  s.daily[ROW] = { ...m, tips: next, fail_streak: 0, last_error: null };
  return ok({ tips: next, previous: m.tips });
}

/** For the DO `state` summary. */
export function dailySummary(s: PublisherState): Record<string, unknown> {
  const m = metaOf(s);
  return {
    tips: m.tips,
    fail_streak: m.fail_streak,
    last_error: m.last_error,
    last_run_at: m.last_run_at,
    last_ok_at: m.last_ok_at,
    open_findings: Object.keys(s.daily_findings).sort(),
  };
}
