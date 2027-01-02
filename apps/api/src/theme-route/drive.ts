// #1108 (design 57 §19.9.3, D-57-48): one request, step by step, up to the
// verified release: look, start A and V, wait, check, stop (`createBuild`). A
// visitor's request goes on in visitor.ts. A REHEARSAL (`driveRequest`) ends
// here, by closing its row:
//
//  - `publish` is the literal `false` and there is no step after the check. This
//    module gets no publish function, no write token, no write access to a bucket
//    and no way to start a GitHub workflow (BuildDeps), and it does not import
//    visitor.ts;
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
import type { CloudflareOpenPhase } from "../lib/inflight.js";
import type { RefusalReason, RehearsalBackend, RehearsalResult } from "../lib/rehearsal-ledger.js";
import type { HandoffReason, RouteReply } from "../lib/route-ledger.js";
import type { PublisherAppConfig } from "../publisher/app-config.js";
import type { FetchLike } from "../publisher/github-app.js";
import { checkProdPublish } from "../publisher/prod-publish-call.js";
import { PROVENANCE_RETRY_CODES } from "../publisher/rules.js";
import type { ReleaseBucket } from "../publisher/shadow-build.js";
import { GRACE_MS, judgePair, type PairVerdict, type RoutedRunsService, stopPair } from "./pair.js";
import { preflight } from "./preflight.js";

export interface BuildParams {
  request_id: string;
  theme: string;
  slug: string;
  /** The row's epoch when the instance was created. A takeover raises it. */
  epoch: number;
}
export interface RouteParams extends BuildParams {
  publish: false;
}

export interface StepConfig {
  retries: { limit: number; delay: number; backoff: "constant" | "exponential" };
  timeout: number;
}
/** The two methods of a WorkflowStep this module uses. */
export interface StepRunner {
  do<T>(name: string, config: StepConfig, run: () => Promise<T>): Promise<T>;
  sleep(name: string, ms: number): Promise<void>;
}

export interface BuildDeps {
  /** The ops this module calls; a rehearsal's and a visitor's ledger both take them. */
  ledger: (
    op: "heartbeat" | "move" | "stuck",
    body: Record<string, unknown>,
  ) => Promise<RouteReply>;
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
export interface DriveDeps extends BuildDeps {
  ledger: RehearsalBackend;
}

export const POLL_MS = 10_000;
/**
 * #1187: V starts this long after A, or as soon as A has ended. It needs under a
 * minute to have T ready and A needs over two and a half, so V only waited
 * (test/theme-route/verifyDelay1187.test.ts). 0 = both at once, as before.
 */
export const VERIFY_DELAY_MS: number = 90_000;
/** #1151: once A has ended only V's gate is left, some 40 seconds. Then, and for at
 * most this many looks (a V that hangs is watched at the old pace again). */
export const V_POLL_MS = 2_000;
export const V_POLLS = 60;
/** From A's start: a limit for slow runs, not how a dead run is noticed. */
export const PAIR_DEADLINE_MS = 15 * 60_000;
export const CHECK_WAIT_MS = 60_000;
export const CHECK_ATTEMPTS = 4;
/** Starts and stops are repeated every POLL_MS until settled, this often. */
export const SETTLE_ATTEMPTS = 18;

export const STEP: StepConfig = {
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

type End = RehearsalResult;
export type DriveResult = End | { outcome: "row_lost" | "stuck" };

/** The row is someone else's now. */
export class RowLost extends Error {}

const handOver = (reason: HandoffReason, detail: string | null = null): End => ({
  outcome: "would_hand_over",
  reason,
  detail,
});
/** What the ledger takes as a detail: a code, never a message. */
export const codeText = (code: string) => (/^[a-z0-9_]{1,64}$/.test(code) ? code : "other");

/** `lost` is an answer, not an error: a retry can not help. */
function read(op: string, { status, body: answer }: RouteReply) {
  if (status === 200 && answer.ok === true)
    return { lost: false, breaker: answer.breaker === "open" };
  if (answer.error === "breaker_open") return { lost: false, breaker: true };
  if (answer.error === "state_mismatch" || answer.error === "no_row")
    return { lost: true, breaker: false };
  throw new Error(`ledger ${op}: ${status}`);
}

interface Commit {
  tip: string;
  tree: string;
}
/** When the request was first started, when the last start was called, and whether V was. */
interface Started {
  at: number;
  now: number;
  v: boolean;
}

/** How a build ended. Only `would_publish` has a pair: A's start and V's release. */
export interface Built {
  end: End;
  startedAt?: number;
}

/**
 * The part a rehearsal and a visitor's request share. `straight` (a visitor's
 * only): true when the publish job follows at once, which makes the check itself.
 */
export function createBuild(
  step: StepRunner,
  deps: BuildDeps,
  params: BuildParams,
  straight?: (tip: string) => Promise<boolean>,
) {
  const { request_id, epoch } = params;
  const own = { request_id, epoch };
  let state = "accepted" as CloudflareOpenPhase;

  const ledger = async (op: "heartbeat" | "move" | "stuck", body: Record<string, unknown>) =>
    read(op, await deps.ledger(op, { ...own, ...body }));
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
  const move = async (
    to: "building" | "verified" | "applying",
    fields: Record<string, unknown>,
  ): Promise<boolean> => {
    const r = await step.do(`ledger-${to}`, STEP, () =>
      ledger("move", { from: state, to, ...fields }),
    );
    if (r.lost) throw new RowLost();
    if (r.breaker) return false;
    state = to;
    return true;
  };

  const work = async (): Promise<Built> => {
    const over = (end: End): Built => ({ end });
    const look = await owned(
      "preflight",
      async (beat) => (beat.breaker ? null : preflight(deps, params)),
      PREFLIGHT_STEP,
    );
    if (look === null) return over(handOver("breaker_open"));
    if (!look.go) return over({ outcome: look.end, reason: look.reason, detail: look.detail });
    const { tip, tree } = look;

    if (!(await move("building", { t: tip, tree }))) return over(handOver("breaker_open"));

    const started = await startUntilSettled({ tip, tree }, "a");
    if (started === "source_ended") return over(handOver("start_failed", started));
    if ("outcome" in started) return over(started);

    const pair = await waitForPair({ tip, tree }, started);
    if (pair.kind !== "verified") return over(pair.end);

    const skip = straight !== undefined && (await step.do("straight", STEP, () => straight(tip)));
    const checked = skip ? null : await check(pair, tip);
    if (checked !== null) return over(checked);

    const { version_id, manifest_key } = pair;
    if (!(await move("verified", { version_id, manifest_key, started_at: started.at })))
      return over(handOver("breaker_open"));
    return {
      end: { outcome: "would_publish", reason: null, detail: null },
      startedAt: started.at,
    };
  };

  /**
   * `start-<n>` starts the request (A alone with a delay for V), `start-v-<n>` adds
   * V. A saved `started` always means both: an instance that began on the version
   * before #1187 has its V already.
   */
  let vCalls = 0;
  const startUntilSettled = async (
    commit: Commit,
    which: "a" | "v",
  ): Promise<Started | End | "source_ended"> => {
    let at: number | null = null;
    let last = "unavailable";
    let alone = which === "a" && VERIFY_DELAY_MS > 0;
    for (let n = 1; n <= SETTLE_ATTEMPTS; n += 1) {
      const source = alone;
      // V's calls are counted over all its tries: no name is used twice.
      if (which === "v") vCalls += 1;
      const name = which === "v" ? `start-v-${vCalls}` : `start-${n}`;
      const r = await owned(name, async (beat) => {
        const now = deps.now();
        if (beat.breaker) return { now, state: "breaker_open", again: false };
        try {
          const request = { request_id, theme: params.theme, ...commit };
          const answer = source
            ? await deps.runs.startSource(request)
            : await deps.runs.start(request);
          if (answer.ok) return { now, state: source ? "a_started" : "started", again: false };
          // The first start's answer was lost and the request is now too old to be
          // started again; its pair may well be running.
          if (answer.error === "request_expired") {
            const s = await deps.runs.status({ request_id });
            if (s.ok && s.v.holds === "this") return { now, state: "started", again: false };
          }
          return { now, state: codeText(answer.error), again: answer.retryable };
        } catch {
          // It may have acted: the same call again finds out.
          return { now, state: "unavailable", again: true };
        }
      });
      at ??= r.now;
      if (r.state === "started") return { at, now: r.now, v: true };
      if (r.state === "a_started") return { at, now: r.now, v: false };
      if (r.state === "breaker_open") return handOver("breaker_open");
      last = r.state;
      if (last === "source_ended" && which === "v") return last;
      if (!r.again) break;
      // No answer: perhaps a pipeline Worker without `startSource`. Then both at once.
      if (last === "unavailable") alone = false;
      await step.sleep(`${name}-wait`, POLL_MS);
    }
    // #1194: a full month is no fault: it must not open the breaker either.
    const full = last === "busy" || last === "daily_limit" || last === "cost_ceiling";
    return handOver(full ? "slot_busy" : "start_failed", last);
  };

  const waitForPair = async (
    commit: Commit,
    started: Started,
  ): Promise<Extract<PairVerdict, { kind: "verified" }> | { kind: "ended"; end: End }> => {
    const startedAt = started.at;
    const ended = (reason: HandoffReason, detail: string) =>
      ({ kind: "ended", end: handOver(reason, codeText(detail)) }) as const;
    let grace = null as { detail: string; since: number } | null;
    // From step results only, so a replay counts the same.
    let aEnded = false;
    let quick = 0;
    let vStarted = started.v;
    let last = started.now;
    for (let n = 1; ; n += 1) {
      const due = startedAt + VERIFY_DELAY_MS - last;
      // Not while A's end is unclear: a V for a lost A has nothing to check.
      if (!vStarted && grace === null && (aEnded || due <= 0)) {
        const r = await startUntilSettled(commit, "v");
        // A ended badly since the last look: the next one says how.
        if (r !== "source_ended") {
          if ("outcome" in r) return { kind: "ended", end: r };
          vStarted = true;
        }
      }
      const withV = vStarted;
      const soon = aEnded && quick < V_POLLS;
      if (soon) quick += 1;
      const pause = soon ? V_POLL_MS : POLL_MS;
      await step.sleep(`wait-${n}-sleep`, !withV && due > 0 ? Math.min(pause, due) : pause);
      const seen = await owned(`wait-${n}`, async (beat) => {
        const now = deps.now();
        if (beat.breaker) return { now, verdict: "breaker_open" as const };
        try {
          const s = await deps.runs.status({ request_id });
          if (!s.ok) return { now, verdict: { kind: "wait" } as const };
          return {
            now,
            verdict: judgePair(s, withV),
            a_ended: typeof s.a.run?.outcome === "string",
          };
        } catch {
          return { now, verdict: { kind: "wait" } as const };
        }
      });
      const { now, verdict } = seen;
      last = now;
      // Missing in a result saved by an older version: the old pace.
      if ("a_ended" in seen && seen.a_ended) aEnded = true;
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
        last.startsWith("github_") ||
        PROVENANCE_RETRY_CODES.has(last);
      if (!passes) break;
    }
    return handOver(last === "busy" ? "publisher_busy" : "check_failed", codeText(last));
  };

  return {
    ledger,
    move,
    state: () => state,
    /** Never throws but for a lost row. */
    build: async (): Promise<Built> => {
      try {
        return await work();
      } catch (error) {
        if (error instanceof RowLost) throw error;
        // A step failed for good. Its message stays out of every record.
        return {
          end: handOver(state === "accepted" ? "preflight_failed" : "workflow_lost", "step_failed"),
        };
      }
    },
    /** Stops both runs; false when that is not settled after `attempts`. */
    stop: async (attempts: number): Promise<boolean> => {
      // Nothing starts before `building`.
      if (state === "accepted") return true;
      for (let n = 1; n <= attempts; n += 1) {
        if (n > 1) await step.sleep(`stop-${n}-wait`, POLL_MS);
        if (await owned(`stop-${n}`, () => stopPair(deps.runs, request_id))) return true;
      }
      return false;
    },
  };
}

export async function driveRequest(
  step: StepRunner,
  deps: DriveDeps,
  params: RouteParams,
): Promise<DriveResult> {
  const { request_id, epoch } = params;
  const run = createBuild(step, deps, params);
  try {
    const { end } = await run.build();
    const state = run.state();
    if (!(await run.stop(SETTLE_ATTEMPTS))) {
      // The row stays open, so nobody else gets the slots. Marking it opens the breaker.
      const r = await step.do("stuck", STEP, () =>
        run.ledger("stuck", { state, reason: "slots_not_stopped" }),
      );
      return { outcome: r.lost ? "row_lost" : "stuck" };
    }
    const r = await step.do("end", STEP, async () =>
      read("end", await deps.ledger("end", { request_id, epoch, state, ...end })),
    );
    if (r.lost) throw new RowLost();
    deps.log(
      `theme-route rehearsal ${request_id}: ${end.outcome} ${end.reason ?? ""} ${end.detail ?? ""}`,
    );
    return end;
  } catch (error) {
    // Anything else ends the instance in error: the patrol takes the row over.
    if (error instanceof RowLost) return { outcome: "row_lost" };
    throw error;
  }
}
