// #1108 (design 57 §19.9.3, D-57-48): one request, step by step: look, start A
// and V, wait, check, stop, close the row. PR 5 runs REHEARSALS only:
//
//  - `publish` is the literal `false` (workflow.ts) and there is no step after
//    the check. This module gets no publish function, no write token, no write
//    access to a bucket and no way to start a GitHub workflow (DriveDeps);
//  - "hand over to GitHub" is a word in the ledger row (`would_hand_over`).
//
// Every step may be cut off and run again, on a new Worker version too (each
// develop merge deploys one). So:
//
//  - step names are fixed; a step whose meaning changes gets a new name;
//  - a ledger move is its own step, apart from what it announces. A repeated
//    move answers `changed: false`, and the idempotent start is still called:
//    the first one may never have happened;
//  - whoever holds the row's epoch works on it. Each step that touches the
//    pair writes the heartbeat first. When the ledger says the row is not ours
//    any more (`state_mismatch`, `no_row`), the Workflow ends at once and stops
//    nothing: the pair belongs to whoever took the row over;
//  - nothing kept between steps comes from anywhere but step results.

import type { PublisherBackend } from "../durable/publisher-object.js";
import type {
  RefusalReason,
  RehearsalBackend,
  RehearsalOp,
  RehearsalResult,
} from "../lib/rehearsal-ledger.js";
import type { HandoffReason } from "../lib/route-ledger.js";
import type { PublisherAppConfig } from "../publisher/app-config.js";
import type { FetchLike } from "../publisher/github-app.js";
import { checkProdPublish } from "../publisher/prod-publish-call.js";
import type { ReleaseBucket } from "../publisher/shadow-build.js";
import { GRACE_MS, judgePair, type PairVerdict, type RoutedRunsService, stopPair } from "./pair.js";
import { preflight } from "./preflight.js";

export interface RouteParams {
  request_id: string;
  theme: string;
  slug: string;
  /** The row's epoch when the instance was created. A takeover raises it. */
  epoch: number;
  publish: false;
}

interface StepConfig {
  retries: { limit: number; delay: number; backoff: "constant" | "exponential" };
  timeout: number;
}
/** The two methods of a WorkflowStep this module uses. */
export interface StepRunner {
  do<T>(name: string, config: StepConfig, run: () => Promise<T>): Promise<T>;
  sleep(name: string, ms: number): Promise<void>;
}

export interface DriveDeps {
  ledger: RehearsalBackend;
  runs: RoutedRunsService;
  /** null: PUBLISHER_ENABLED is off, or the App is half configured. */
  config: PublisherAppConfig | null;
  /** `prod_publish_inspect` only (workflow.ts). */
  publisher: PublisherBackend;
  /** The shadow bucket, reads only (workflow.ts). */
  bucket: ReleaseBucket;
  fetch: FetchLike;
  now: () => number;
  log: (line: string) => void;
}

export const POLL_MS = 10_000;
/** From A's start: a limit for slow runs, not how a dead run is noticed. */
export const PAIR_DEADLINE_MS = 15 * 60_000;
export const CHECK_WAIT_MS = 60_000;
export const CHECK_ATTEMPTS = 4;
/** Starts and stops are repeated every POLL_MS until settled, this often. */
export const SETTLE_ATTEMPTS = 18;

const STEP: StepConfig = {
  retries: { limit: 4, delay: 5_000, backoff: "exponential" },
  timeout: 60_000,
};
/** Some 20 GitHub reads. */
const PREFLIGHT_STEP: StepConfig = { ...STEP, timeout: 2 * 60_000 };
/** The check re-reads every file of the release, and has its own repeats. */
const CHECK_STEP: StepConfig = {
  retries: { ...STEP.retries, limit: 1 },
  timeout: 4 * 60_000,
};

type RowState = "accepted" | "building" | "verified";
type End = RehearsalResult;
export type DriveResult = End | { outcome: "row_lost" | "stuck" };

/** The row is someone else's now. */
class RowLost extends Error {}

const handOver = (reason: HandoffReason, detail: string | null = null): End => ({
  outcome: "would_hand_over",
  reason,
  detail,
});
/** What the ledger takes as a detail: a code, never a message. */
const codeText = (code: string) => (/^[a-z0-9_]{1,64}$/.test(code) ? code : "other");

export async function driveRequest(
  step: StepRunner,
  deps: DriveDeps,
  params: RouteParams,
): Promise<DriveResult> {
  const { request_id, epoch } = params;
  const own = { request_id, epoch };
  let state = "accepted" as RowState;

  /** One ledger op. `lost` is an answer, not an error: a retry can not help. */
  const ledger = async (op: RehearsalOp, body: Record<string, unknown>) => {
    const { status, body: answer } = await deps.ledger(op, { ...own, ...body });
    if (status === 200 && answer.ok === true)
      return { lost: false, breaker: answer.breaker === "open" };
    if (answer.error === "breaker_open") return { lost: false, breaker: true };
    if (answer.error === "state_mismatch" || answer.error === "no_row")
      return { lost: true, breaker: false };
    throw new Error(`ledger ${op}: ${status}`);
  };
  /** "Still mine, still working", then `run`. */
  const owned = async <T>(
    name: string,
    run: (beat: { breaker: boolean }) => Promise<T>,
    config = STEP,
  ): Promise<T> => {
    const r = await step.do(name, config, async () => {
      const beat = await ledger("heartbeat", { state });
      return beat.lost ? { lost: true as const } : { lost: false as const, value: await run(beat) };
    });
    if (r.lost) throw new RowLost();
    return r.value as T;
  };
  /** A move and nothing else. False: the breaker is open, the row did not move. */
  const move = async (to: RowState, fields: Record<string, unknown>): Promise<boolean> => {
    const r = await step.do(`ledger-${to}`, STEP, () =>
      ledger("move", { from: state, to, ...fields }),
    );
    if (r.lost) throw new RowLost();
    if (r.breaker) return false;
    state = to;
    return true;
  };

  const work = async (): Promise<End> => {
    const look = await owned(
      "preflight",
      async (beat) => (beat.breaker ? null : preflight(deps, params)),
      PREFLIGHT_STEP,
    );
    if (look === null) return handOver("breaker_open");
    if (!look.go) return { outcome: look.end, reason: look.reason, detail: look.detail };
    const { tip, tree } = look;

    if (!(await move("building", { t: tip, tree }))) return handOver("breaker_open");

    const started = await startUntilSettled({ tip, tree });
    if ("outcome" in started) return started;

    const pair = await waitForPair(started.at);
    if (pair.kind !== "verified") return pair.end;

    const checked = await check(pair, tip);
    if (checked !== null) return checked;

    if (!(await move("verified", { version_id: pair.version_id }))) return handOver("breaker_open");
    // A visitor's request would go on to `applying` here (PR 6).
    return { outcome: "would_publish", reason: null, detail: null };
  };

  const startUntilSettled = async (commit: {
    tip: string;
    tree: string;
  }): Promise<{ at: number } | End> => {
    let at: number | null = null;
    let last = "unavailable";
    for (let n = 1; n <= SETTLE_ATTEMPTS; n += 1) {
      const r = await owned(`start-${n}`, async (beat) => {
        const now = deps.now();
        if (beat.breaker) return { now, state: "breaker_open", again: false };
        try {
          const answer = await deps.runs.start({ request_id, theme: params.theme, ...commit });
          if (answer.ok) return { now, state: "started", again: false };
          return { now, state: codeText(answer.error), again: answer.retryable };
        } catch {
          // It may have acted: the same call again finds out.
          return { now, state: "unavailable", again: true };
        }
      });
      at ??= r.now;
      if (r.state === "started") return { at };
      if (r.state === "breaker_open") return handOver("breaker_open");
      last = r.state;
      if (!r.again) break;
      await step.sleep(`start-${n}-wait`, POLL_MS);
    }
    return handOver(last === "busy" || last === "daily_limit" ? "slot_busy" : "start_failed", last);
  };

  const waitForPair = async (
    startedAt: number,
  ): Promise<Extract<PairVerdict, { kind: "verified" }> | { kind: "ended"; end: End }> => {
    const ended = (reason: HandoffReason, detail: string) =>
      ({ kind: "ended", end: handOver(reason, codeText(detail)) }) as const;
    let grace = null as { detail: string; since: number } | null;
    for (let n = 1; ; n += 1) {
      await step.sleep(`wait-${n}-sleep`, POLL_MS);
      const seen = await owned(`wait-${n}`, async (beat) => {
        const now = deps.now();
        if (beat.breaker) return { now, verdict: "breaker_open" as const };
        try {
          const s = await deps.runs.status({ request_id });
          return { now, verdict: s.ok ? judgePair(s) : ({ kind: "wait" } as const) };
        } catch {
          return { now, verdict: { kind: "wait" } as const };
        }
      });
      const { now, verdict } = seen;
      if (verdict === "breaker_open") return ended("breaker_open", "breaker_open");
      if (verdict.kind === "verified") return verdict;
      if (verdict.kind === "failed") return ended(verdict.reason, verdict.detail);
      if (verdict.kind !== "grace") grace = null;
      else if (grace?.detail !== verdict.detail) grace = { detail: verdict.detail, since: now };
      else if (now - grace.since >= GRACE_MS) return ended(verdict.reason, verdict.detail);
      if (now - startedAt >= PAIR_DEADLINE_MS) return ended("timed_out", "pair_deadline");
    }
  };

  /** null = nothing stands in the way of a publish. */
  const check = async (
    pair: Extract<PairVerdict, { kind: "verified" }>,
    tip: string,
  ): Promise<End | null> => {
    let last = "";
    for (let n = 1; n <= CHECK_ATTEMPTS; n += 1) {
      if (n > 1) await step.sleep(`check-${n}-wait`, CHECK_WAIT_MS);
      const r = await owned(
        `check-${n}`,
        async (beat) => {
          if (beat.breaker) return { error: "breaker_open", tip: null };
          // Read inside the step: a replay takes the saved answer, not today's setting.
          const { config } = deps;
          if (config === null) return { error: "publisher_off", tip: null };
          const answer = await checkProdPublish(
            {
              publisher: deps.publisher,
              bucket: deps.bucket,
              config,
              fetch: deps.fetch,
              now: deps.now,
              log: deps.log,
            },
            {
              request_id,
              request_slug: params.slug,
              slot: pair.slot,
              run_id: pair.run_id,
              manifest_key: pair.manifest_key,
            },
          );
          return {
            error: answer.error,
            tip: answer.stage === "dry_run" ? (answer.plan?.base_tip ?? null) : null,
          };
        },
        CHECK_STEP,
      );
      last = r.error;
      if (last === "dry_run") return r.tip === tip ? null : handOver("check_failed", "other_tip");
      if (last === "breaker_open") return handOver("breaker_open");
      if (last === "publisher_off") return handOver("publisher_off", "publisher_off");
      if (last === "not_fast_forward") return handOver("not_fast_forward");
      if (
        last === "theme_not_new" ||
        last === "theme_alias_published" ||
        last === "theme_suppressed"
      )
        return { outcome: "would_refuse", reason: last satisfies RefusalReason, detail: null };
      const passes =
        last === "busy" ||
        last === "publisher_unreadable" ||
        last === "unexpected" ||
        last.startsWith("github_");
      if (!passes) break;
    }
    return handOver(last === "busy" ? "publisher_busy" : "check_failed", codeText(last));
  };

  const finish = async (end: End): Promise<DriveResult> => {
    // Nothing starts before `building`.
    if (state !== "accepted") {
      let settled = false;
      for (let n = 1; !settled && n <= SETTLE_ATTEMPTS; n += 1) {
        if (n > 1) await step.sleep(`stop-${n}-wait`, POLL_MS);
        settled = await owned(`stop-${n}`, () => stopPair(deps.runs, request_id));
      }
      if (!settled) {
        // The row stays open, so nobody else gets the slots. Marking it opens the breaker.
        const r = await step.do("stuck", STEP, () =>
          ledger("stuck", { state, reason: "slots_not_stopped" }),
        );
        return { outcome: r.lost ? "row_lost" : "stuck" };
      }
    }
    const r = await step.do("end", STEP, () => ledger("end", { state, ...end }));
    if (r.lost) throw new RowLost();
    deps.log(
      `theme-route rehearsal ${request_id}: ${end.outcome} ${end.reason ?? ""} ${end.detail ?? ""}`,
    );
    return end;
  };

  try {
    let end: End;
    try {
      end = await work();
    } catch (error) {
      if (error instanceof RowLost) throw error;
      // A step failed for good. Its message stays out of every record.
      end = handOver(state === "accepted" ? "preflight_failed" : "workflow_lost", "step_failed");
    }
    return await finish(end);
  } catch (error) {
    // Anything else ends the instance in error: the patrol takes the row over.
    if (error instanceof RowLost) return { outcome: "row_lost" };
    throw error;
  }
}
