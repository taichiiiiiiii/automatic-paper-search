// #1108 (design 57 §19.9.3, §19.9.8, §19.9.13): the patrol, every 5 minutes.
//
//  1. Tells the owner that the breaker opened or was closed (breaker-alert.ts).
//  2. Takes over a rehearsal whose Workflow went silent (no heartbeat for 10
//     minutes): raises the epoch, terminates the instance, stops the pair and
//     closes the row as `would_hand_over`. It redoes no other step.
//  3. Visitors' rows (patrol-visitor.ts), with hands of their own: a rehearsal's
//     row never reaches a publish or a hand-over.

import { type RehearsalBackend, type RehearsalOp, rehearsalForm } from "../lib/rehearsal-ledger.js";
import { HEARTBEAT_STALE_MS } from "../lib/route-ledger.js";
import { type AlertDeps, tellBreaker } from "./breaker-alert.js";
import { type RoutedRunsService, stopPair } from "./pair.js";
import {
  GIVE_UP_MS,
  patrolVisitor,
  type VisitorPatrolDeps,
  type VisitorRow,
} from "./patrol-visitor.js";

/** wrangler.jsonc `triggers.crons`; index.ts runs the patrol for this text only. */
export const PATROL_CRON = "*/5 * * * *";
const STOP_ATTEMPTS = 3;
const STOP_WAIT_MS = 5_000;

export interface InstanceBinding {
  get(id: string): Promise<{ status(): Promise<{ status: string }>; terminate(): Promise<void> }>;
}

export interface PatrolDeps extends AlertDeps {
  rehearsals: RehearsalBackend;
  runs: RoutedRunsService;
  workflow: InstanceBinding;
  sleep: (ms: number) => Promise<void>;
  /** Everything a visitor's row needs, made only when there is one. */
  visitors: () => VisitorPatrolDeps;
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
  const { state } = body.breaker as { state: string };
  deps.log(`theme-route patrol: ${open} open, breaker ${state}`);
  try {
    await tellBreaker(deps, body);
  } catch {
    deps.log("theme-route patrol: breaker alert failed, next round");
  }
  const now = body.now as number;
  for (const row of body.rows as Row[]) {
    if (row.rehearsal === true) continue;
    try {
      const did = await patrolVisitor(deps.visitors(), row as VisitorRow, now);
      if (did !== null) deps.log(`theme-route patrol: ${row.request_id} ${did}`);
    } catch {
      deps.log(`theme-route patrol: ${row.request_id} failed, next round`);
    }
  }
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
export async function terminate(workflow: InstanceBinding, id: string): Promise<boolean> {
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
