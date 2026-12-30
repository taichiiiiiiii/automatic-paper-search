// #1108 (design 57 §19.9.3, §19.9.8, §19.9.13): the patrol, every 5 minutes.
//
//  1. Tells the owner that the breaker is open, once per `seq`: `alert_due` is
//     read, the alert goes out, and only then is it recorded. A crash in
//     between repeats the alert; it is never lost. When the ledger does not
//     take the record, CONFIG_KV keeps the same alert back for 6 hours.
//  2. Takes over a rehearsal whose Workflow went silent (no heartbeat for 10
//     minutes): raises the epoch, terminates the instance, stops the pair and
//     closes the row as `would_hand_over`. It redoes no other step.
//
// It starts `alert.yml` and no other workflow. A visitor's row can not exist
// before PR 6; if one did, it is left alone and the daily watchdog reports it.

import { type RehearsalBackend, type RehearsalOp, rehearsalForm } from "../lib/rehearsal-ledger.js";
import {
  type BreakerEvent,
  HEARTBEAT_STALE_MS,
  type ThemeRouteBackend,
} from "../lib/route-ledger.js";
import type { WatchdogKv } from "../watchdog/scheduled.js";
import { type RoutedRunsService, stopPair } from "./pair.js";

/** wrangler.jsonc `triggers.crons`; index.ts runs the patrol for this text only. */
export const PATROL_CRON = "*/5 * * * *";
const STOP_ATTEMPTS = 3;
const STOP_WAIT_MS = 5_000;
/** An open row this old whose pair can not be stopped is marked stuck. */
export const GIVE_UP_MS = 60 * 60_000;
export const KV_KEY_BREAKER_TOLD = "theme_route_breaker_told";
export const TOLD_COOLDOWN_MS = 6 * 60 * 60_000;

export interface InstanceBinding {
  get(id: string): Promise<{ status(): Promise<{ status: string }>; terminate(): Promise<void> }>;
}

export interface PatrolDeps {
  ledger: ThemeRouteBackend;
  rehearsals: RehearsalBackend;
  runs: RoutedRunsService;
  workflow: InstanceBinding;
  /** Starts alert.yml with this summary; true when GitHub took it. */
  alert: (summary: string) => Promise<boolean>;
  /** CONFIG_KV: not the ledger's Durable Object, so it answers when that fails. */
  kv: WatchdogKv;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

interface Row {
  request_id: string;
  state: string;
  epoch: number;
  heartbeat_at: number;
  accepted_at: number;
  rehearsal?: true;
  stuck?: unknown;
  expiresAt?: number;
}

export async function runPatrol(deps: PatrolDeps): Promise<void> {
  const { status, body } = await deps.ledger("state");
  if (status !== 200 || !Array.isArray(body.rows)) throw new Error(`ledger state: ${status}`);
  const open = (body.rows as Row[]).filter((row) => row.expiresAt === undefined).length;
  const { state } = body.breaker as BreakerNow;
  deps.log(`theme-route patrol: ${open} open, breaker ${state}`);
  try {
    await tellBreaker(deps, body);
  } catch {
    deps.log("theme-route patrol: breaker alert failed, next round");
  }
  const now = body.now as number;
  for (const row of body.rows as Row[]) {
    if (
      row.rehearsal !== true ||
      row.expiresAt !== undefined ||
      row.stuck !== undefined ||
      now - row.heartbeat_at < HEARTBEAT_STALE_MS
    )
      continue;
    try {
      deps.log(
        `theme-route patrol: ${rehearsalForm(row.request_id)} ${await takeOver(deps, row, now)}`,
      );
    } catch {
      deps.log(`theme-route patrol: ${rehearsalForm(row.request_id)} failed, next round`);
    }
  }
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

async function tellBreaker(deps: PatrolDeps, body: Record<string, unknown>): Promise<void> {
  if (body.alert_due !== true) return;
  const breaker = body.breaker as BreakerNow;
  // The alert first; then exactly the `seq` it was written from.
  const { seq } = breaker;
  const now = body.now as number;
  const told = await toldLately(deps, seq, now);
  if (!told) {
    const sent = await deps.alert(
      "- 【運用】新しいテーマを Cloudflare で作る経路の遮断器が開いています。訪問者の依頼は GitHub の経路で受けます。" +
        `${publicReasons(breaker)}詳しくは GET /api/theme-route/state（番号 ${seq}）。`,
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
async function toldLately(deps: PatrolDeps, seq: number, now: number): Promise<boolean> {
  try {
    const told = JSON.parse((await deps.kv.get(KV_KEY_BREAKER_TOLD)) ?? "null");
    return told?.seq === seq && now - told.at < TOLD_COOLDOWN_MS;
  } catch {
    return false;
  }
}

async function takeOver(deps: PatrolDeps, row: Row, now: number): Promise<string> {
  const request_id = rehearsalForm(row.request_id);
  const { state } = row;
  const taken = await deps.rehearsals("takeover", {
    request_id,
    state,
    epoch: row.epoch,
    heartbeat_at: row.heartbeat_at,
  });
  // The Workflow moved on, or another patrol was first.
  if (taken.body.ok !== true) return `not taken (${taken.body.error})`;
  const own = { request_id, state, epoch: taken.body.epoch };
  const write = async (op: RehearsalOp, fields: Record<string, unknown>, word: string) => {
    const r = await deps.rehearsals(op, { ...own, ...fields });
    return r.body.ok === true ? word : `${op} refused (${r.body.error})`;
  };

  const ended = await terminate(deps.workflow, request_id);
  // Before `building` nothing was started, and with the old epoch the instance
  // can not get there any more. The instance may never have been created.
  if (state !== "accepted") {
    const settled = ended && (await stopSettled(deps, request_id));
    if (!settled) {
      if (now - row.accepted_at >= GIVE_UP_MS)
        return write("stuck", { reason: ended ? "slots_not_stopped" : "not_terminated" }, "stuck");
      return "not stopped yet, taken again when silent for 10 minutes";
    }
  }
  return write(
    "end",
    { outcome: "would_hand_over", reason: "workflow_lost", detail: `silent_in_${state}` },
    "closed: would hand over",
  );
}

const ENDED = ["complete", "errored", "terminated"];

/** True when the instance is known not to run any more. */
async function terminate(workflow: InstanceBinding, id: string): Promise<boolean> {
  try {
    const instance = await workflow.get(id);
    if (ENDED.includes((await instance.status()).status)) return true;
    // It throws when the instance ended in between: the status decides.
    await instance.terminate().catch(() => undefined);
    return ENDED.includes((await instance.status()).status);
  } catch {
    return false;
  }
}

async function stopSettled(deps: PatrolDeps, requestId: string): Promise<boolean> {
  for (let n = 1; ; n += 1) {
    if (await stopPair(deps.runs, requestId)) return true;
    if (n === STOP_ATTEMPTS) return false;
    await deps.sleep(STOP_WAIT_MS);
  }
}
