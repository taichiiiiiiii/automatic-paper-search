// #1108 (design 57 §19.9.8): tells the owner that the breaker opened, once per
// `seq`, and that the operator closed it again. The Workflow and the patrol both
// call this: `alert_due` is read, the alert goes out, and only then is it
// recorded. A crash in between repeats the alert; it is never lost. When the
// ledger does not take the record, CONFIG_KV keeps the same alert back for 6 hours.

import type { BreakerEvent, ThemeRouteBackend } from "../lib/route-ledger.js";
import type { WatchdogKv } from "../watchdog/scheduled.js";

export const KV_KEY_BREAKER_TOLD = "theme_route_breaker_told";
export const TOLD_COOLDOWN_MS = 6 * 60 * 60_000;

export interface AlertDeps {
  ledger: ThemeRouteBackend;
  /** Starts alert.yml with this summary; true when GitHub took it. `note`: a
   * comment on the open issue if there is one; it never opens or closes one. */
  alert: (summary: string, status?: "problem" | "note") => Promise<boolean>;
  /** CONFIG_KV: not the ledger's Durable Object, so it answers when that fails. */
  kv: WatchdogKv;
  log: (line: string) => void;
}

interface BreakerNow {
  state: "open" | "closed";
  seq: number;
  opened_at: number | null;
  events: BreakerEvent[];
}

/** The issue is public and an operator types his reasons, so only the codes
 * the code itself recorded since this opening are named. */
export function publicReasons({ events, opened_at }: BreakerNow): string {
  const codes = events
    .filter((e) => e.state === "open" && e.by === "auto" && e.at >= (opened_at ?? 0))
    .map((e) => e.reason)
    .filter((reason) => /^(?:stuck: )?[a-z0-9_]{1,64}$/.test(reason));
  return codes.length > 0
    ? `自動で記録した理由: ${[...new Set(codes)].map((c) => `\`${c}\``).join("、")}。`
    : "自動で記録した理由はありません（運用者が開いたか、記録を読めません）。";
}

/** `body`: the answer of the ledger's `state`, read here when not given. */
export async function tellBreaker(deps: AlertDeps, body?: Record<string, unknown>): Promise<void> {
  const state = body ?? (await deps.ledger("state")).body;
  if (state.alert_due !== true && state.closed_due !== true) return;
  const breaker = state.breaker as BreakerNow;
  // The alert first; then exactly the `seq` it was written from.
  const { seq } = breaker;
  const now = state.now as number;
  const told = await toldLately(deps, seq, now);
  if (!told) {
    const sent = await deps.alert(
      state.alert_due === true
        ? "- 【運用】新しいテーマを Cloudflare で作る経路の遮断器が開いています。訪問者の依頼は GitHub の経路で受けます。" +
            `${publicReasons(breaker)}詳しくは GET /api/theme-route/state（番号 ${seq}）。`
        : `- 【運用】新しいテーマを Cloudflare で作る経路の遮断器を、運用者が閉じました（番号 ${seq}）。`,
      state.alert_due === true ? "problem" : "note",
    );
    if (!sent) {
      deps.log("theme-route patrol: alert.yml not started, next round");
      return;
    }
  }
  const status = await deps.ledger("breaker_alerted", { seq }).then(
    (r) => r.status,
    () => "no answer",
  );
  if (status === 200) return;
  deps.log(`theme-route patrol: breaker_alerted ${seq} not recorded (${status})`);
  // Only after an alert that went out: a skipped one must not extend the cooldown.
  if (!told) await deps.kv.put(KV_KEY_BREAKER_TOLD, JSON.stringify({ seq, at: now }));
}

/** This `seq` went out in the last 6 hours, but the ledger did not record it.
 * Anything unreadable is "no": an alert too many, never one too few. */
async function toldLately(deps: AlertDeps, seq: number, now: number): Promise<boolean> {
  try {
    const told = JSON.parse((await deps.kv.get(KV_KEY_BREAKER_TOLD)) ?? "null");
    return told?.seq === seq && now - told.at < TOLD_COOLDOWN_MS;
  } catch {
    return false;
  }
}
