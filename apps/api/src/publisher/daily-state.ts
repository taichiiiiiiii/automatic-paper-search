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
import type {
  DailyCheckMeta,
  LedgerEntry,
  PublisherState,
  RuleContext,
  RuleResult,
  StoredDailyFinding,
} from "./rules.js";

const ROW = "check";
const SHA1_RE = /^[0-9a-f]{40}$/;
/** Bound on stored open findings (the oldest go first; the cap itself is a finding). */
export const MAX_DAILY_FINDINGS = 200;
/** A failing run is reported from this many runs in a row (one GitHub 5xx is not news). */
export const DAILY_FAIL_ALERT_STREAK = 2;
export const DAILY_FINDING_KEY_PREFIX = "publisher-daily:";
// daily-check.ts `finding()`: `publisher-daily:<kind>:<sha or ->:<path or ->` (a path may hold any character but a line break).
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
  if (!Array.isArray(req.findings) || req.findings.length > 2 * MAX_DAILY_FINDINGS) {
    return refuse(400, "bad_findings");
  }
  const findings: DailyFinding[] = [];
  for (const raw of req.findings) {
    const f = findingOf(raw);
    if (f === null) return refuse(400, "bad_findings");
    findings.push(f);
  }
  for (const f of findings) {
    const prev = s.daily_findings[f.key];
    s.daily_findings[f.key] = {
      ...f,
      first_seen_at: prev?.first_seen_at ?? ctx.now,
      last_seen_at: ctx.now,
    } satisfies StoredDailyFinding;
  }
  // Bounded: drop the oldest open findings beyond the cap, and say so (sticky too).
  const open = Object.values(s.daily_findings).sort(
    (a, b) => a.first_seen_at - b.first_seen_at || (a.key < b.key ? -1 : 1),
  );
  const overflowKey = `${DAILY_FINDING_KEY_PREFIX}findings_dropped:-:-`;
  if (open.length > MAX_DAILY_FINDINGS) {
    const drop = open
      .filter((f) => f.key !== overflowKey)
      .slice(0, open.length - MAX_DAILY_FINDINGS + 1);
    for (const f of drop) delete s.daily_findings[f.key];
    const prev = s.daily_findings[overflowKey];
    s.daily_findings[overflowKey] = {
      key: overflowKey,
      kind: "findings_dropped",
      sha: null,
      path: null,
      message: `未確認の知らせが ${MAX_DAILY_FINDINGS} 件を超えたので古いものから ${drop.length} 件を外した（DO の state で残りを確かめる）`,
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

/** `ack_daily_findings` (operator): close open findings by key; unknown keys are listed. */
export function ackDailyFindings(
  s: PublisherState,
  _ctx: RuleContext,
  req: { keys?: unknown },
): RuleResult {
  const keys = req.keys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_DAILY_FINDINGS + 1) {
    return refuse(400, "bad_keys");
  }
  if (keys.some((k) => typeof k !== "string" || !k.startsWith(DAILY_FINDING_KEY_PREFIX))) {
    return refuse(400, "bad_keys");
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
  return ok({ acked, unknown });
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
