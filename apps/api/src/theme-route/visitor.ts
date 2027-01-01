// #1108 (design 57 §19.9.3, §19.9.4): a visitor's request, after the part it
// shares with a rehearsal (drive.ts): publish, wait for the site, follow-ups; or
// the hand-over to GitHub. Its deps are its own (VisitorDeps): a rehearsal is
// never given them.
//
// The rules of drive.ts hold here too. Besides:
//
//  - every publish and hand-over is one step without the engine's own repeats:
//    the next look is the next numbered step, a minute later. A step that threw is
//    "not known", never "failed";
//  - what a step does is decided by the row, not by what this instance remembers:
//    a cut instance, the patrol and a late instance call the same functions;
//  - when the row belongs to someone else, or a person has to look, it ends.

import { FOLLOW_UP_STEP, startFollowUp, tellTestsUnknown, testsOf, testsSettled } from "./after.js";
import type { AlertDeps } from "./breaker-alert.js";
import {
  type BuildDeps,
  type BuildParams,
  createBuild,
  RowLost,
  SETTLE_ATTEMPTS,
  STEP,
  type StepConfig,
  type StepRunner,
} from "./drive.js";
import { handOff, markStuck, type Own, ownRow, type Pass, type Why } from "./handoff.js";
import { type PublishDeps, publishOnce } from "./publish.js";
import { type SiteDeps, watchSite } from "./site.js";
import { goesStraight } from "./straight.js";

export interface VisitorParams extends BuildParams {
  publish: true;
}
/** `build`: the read-only hands of the shared part. */
export interface VisitorDeps extends PublishDeps, SiteDeps, Pick<AlertDeps, "alert"> {
  build: BuildDeps;
}
export type VisitorResult = { outcome: Pass["to"] };

const ONCE: StepConfig = {
  retries: { limit: 0, delay: 1_000, backoff: "constant" },
  timeout: 5 * 60_000,
};
export const AGAIN_MS = 60_000;
export const LOOK_MS = 15_000;
/** GitHub is asked at every fourth look at the site. */
const PAGES_EVERY = 4;
export const HOLD_LOOK_MS = 20_000;
/** From A's start: the version can not be published after that. */
export const HOLD_LIMIT_MS = 30 * 60_000;
/** Longer than any limit in handoff.ts and site.ts: those end the wait. */
const MAX_PASSES = 90;
const MAX_LOOKS = 400;
export const TESTS_WAIT_MS = 60_000;
/** All of them are over before the patrol looks (patrol-visitor.ts `TESTS_LATE_MS`). */
const TESTS_LOOKS = 35;

export async function driveVisitor(
  step: StepRunner,
  deps: VisitorDeps,
  params: VisitorParams,
): Promise<VisitorResult> {
  const { request_id, theme, slug, epoch } = params;
  const own: Own = { request_id, theme, slug, epoch };
  const run = createBuild(step, deps.build, params, (tip) => goesStraight(deps, own, tip));

  /** `name-1`, `name-2`, …: one pass each, until one says how it goes on. */
  const passes = async (name: string, pass: () => Promise<Pass>): Promise<Pass> => {
    for (let n = 1; n <= MAX_PASSES; n += 1) {
      if (n > 1) await step.sleep(`${name}-${n}-wait`, AGAIN_MS);
      const p = await attempt(`${name}-${n}`, pass);
      if (p.to !== "wait") return p;
    }
    return { to: "lost" };
  };
  const attempt = async (name: string, pass: () => Promise<Pass>): Promise<Pass> => {
    try {
      return await step.do(name, ONCE, async () => ({ ...(await pass()) }));
    } catch {
      return { to: "wait", for: "step_failed" };
    }
  };
  const leave = (why: Why) => passes("hand-off", () => handOff(deps, own, why));

  let pass: Pass;
  try {
    const { end, startedAt } = await run.build();
    const settled = await run.stop(SETTLE_ATTEMPTS);
    if (end.outcome === "would_publish") {
      // Both runs have ended by themselves: a stop without an answer keeps
      // nothing from being published, and 20 minutes end them in any case.
      const why = await untilReleased(step, deps, own, startedAt as number);
      if (why !== null) pass = await leave(why);
      else if (!(await run.move("applying", {})))
        pass = await leave({ reason: "breaker_open", detail: null });
      else pass = await passes("apply", () => publishOnce(deps, own));
    } else if (!settled) {
      const state = run.state();
      return {
        outcome: (
          await step.do("stuck", STEP, () => markStuck(deps, own, state, "slots_not_stopped"))
        ).to,
      };
    } else {
      // `would_refuse`: handOff looks at develop itself and finds the same.
      const reason = end.outcome === "would_hand_over" ? end.reason : "preflight_failed";
      pass = await leave({ reason, detail: end.detail } as Why);
    }
  } catch (error) {
    if (error instanceof RowLost) return { outcome: "lost" };
    throw error;
  }

  for (let n = 1; pass.to === "committed" && n <= MAX_LOOKS; n += 1) {
    if (n > 1) await step.sleep(`visible-${n}-wait`, LOOK_MS);
    const seen = await attempt(`visible-${n}`, () =>
      watchSite(deps, own, { pages: n % PAGES_EVERY === 1 }),
    );
    if (seen.to !== "wait") pass = seen;
  }
  if (pass.to === "visible") await after(step, deps, own);
  deps.log(`theme-route ${request_id}: ${pass.to}`);
  return { outcome: pass.to };
}

/** §19.9.8 condition 1: a canary waits at `verified` for the operator's release.
 * null = go on (at once when the row holds nothing), else why it goes to GitHub. */
async function untilReleased(
  step: StepRunner,
  deps: VisitorDeps,
  own: Own,
  startedAt: number,
): Promise<Why | null> {
  const { request_id, epoch } = own;
  for (let n = 1; ; n += 1) {
    if (n > 1) await step.sleep(`hold-${n}-wait`, HOLD_LOOK_MS);
    const look = await step.do(`hold-${n}`, STEP, async () => {
      const beat = await deps.ledger("heartbeat", { request_id, epoch, state: "verified" });
      const row = await ownRow(deps, own);
      if (row === null || beat.body.error === "state_mismatch" || beat.body.error === "no_row")
        return "lost";
      if (beat.body.ok !== true) throw new Error(`ledger heartbeat: ${beat.status}`);
      if (beat.body.breaker === "open") return "breaker_open";
      if (!row.hold) return "go";
      return deps.now() - startedAt >= HOLD_LIMIT_MS ? "hold_expired" : "held";
    });
    if (look === "lost") throw new RowLost();
    if (look === "go") return null;
    if (look !== "held") return { reason: look, detail: null };
  }
}

/** Stage 7. The theme is on the site: nothing here changes the request's end.
 * Without the `after` mark the patrol says that this part is missing. */
async function after(step: StepRunner, deps: VisitorDeps, own: Own): Promise<void> {
  const { request_id, epoch } = own;
  try {
    const at = await step.do("after-row", STEP, async () => {
      const { status, body } = await deps.ledger("lookup", { request_id });
      const row = body.row as Record<string, unknown> | undefined;
      if (status !== 200 || row === undefined) throw new Error("ledger lookup");
      // Another job's theme: its own follow-ups are that job's.
      return row.published_by === "self"
        ? { commit: String(row.commit), since: row.accepted_at as number }
        : null;
    });
    if (at === null) return;
    await step.do("after-rebuild", FOLLOW_UP_STEP, () => startFollowUp(deps, own, at.since));
    await step.do("after-tests", STEP, async () => {
      if ((await testsOf(deps.github, at.commit, at.since)) !== "none") return;
      if (!(await deps.github.start("tests.yml", {}))) throw new Error("tests not started");
    });
    await step.do("after-mark", STEP, async () => {
      const mark = { request_id, epoch, state: "visible", mark: "after", seen: null };
      if ((await deps.ledger("mark", mark)).status >= 500) throw new Error("ledger mark");
    });
    for (let n = 1; n <= TESTS_LOOKS; n += 1) {
      await step.sleep(`tests-${n}-wait`, TESTS_WAIT_MS);
      const known = await step.do(`tests-${n}`, STEP, () =>
        testsSettled(deps, own, at.commit, at.since),
      );
      if (known) return;
    }
    await step.do("tests-unknown", STEP, () => tellTestsUnknown(deps, own));
  } catch {
    deps.log(`theme-route ${request_id}: follow-up failed`);
  }
}
