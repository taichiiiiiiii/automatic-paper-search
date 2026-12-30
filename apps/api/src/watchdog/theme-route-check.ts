// #1108 (design 57 §19.9.8, §19.9.13): the daily look at the route ledger, for
// what the patrol did not finish or could not tell. Counts only: the answers
// go into a public issue, so no slug, id or operator's reason.

import type { ThemeRouteBackend } from "../lib/route-ledger.js";
import { withTimeout } from "../lib/theme-route.js";
import type { Problem } from "./checks.js";

/** Longer than a request takes with every wait and one takeover. */
export const OPEN_ROW_LIMIT_MS = 60 * 60_000;
const TIMEOUT_MS = 10_000;

export async function checkThemeRoute(ledger: ThemeRouteBackend): Promise<Problem[]> {
  let body: Record<string, unknown>;
  try {
    const answer = await withTimeout(ledger("state"), TIMEOUT_MS);
    body = answer.body;
    if (answer.status !== 200 || !Array.isArray(body.rows) || typeof body.now !== "number")
      throw new Error("shape");
  } catch {
    return [
      {
        key: "theme-route:unreadable",
        message: "新しいテーマの依頼の台帳（QUOTA の DO）を読めない",
      },
    ];
  }
  const now = body.now as number;
  const open = (body.rows as Array<Record<string, unknown>>).filter(
    (r) => r.expiresAt === undefined,
  );
  const stuck = open.filter((r) => r.stuck !== undefined).length;
  const old = open.filter(
    (r) => r.stuck === undefined && !(now - Number(r.accepted_at) <= OPEN_ROW_LIMIT_MS),
  ).length;
  const problems: Problem[] = [];
  if (stuck > 0)
    problems.push({
      key: "theme-route:stuck",
      message: `「止まった」印の付いた依頼の行が ${stuck} 件ある。人が見て閉じるまで残る`,
    });
  if (old > 0)
    problems.push({
      key: "theme-route:open-too-long",
      message: `1 時間より古い開いた依頼の行が ${old} 件ある。見回り（5 分ごとの Cron）が片付けられていない`,
    });
  if ((body.breaker as { state?: unknown } | undefined)?.state !== "closed")
    problems.push({
      key: "theme-route:breaker-open",
      message:
        "Cloudflare で作る経路の遮断器が開いている。依頼は GitHub の経路で受ける。閉じるのは運用者だけ",
    });
  return problems;
}
