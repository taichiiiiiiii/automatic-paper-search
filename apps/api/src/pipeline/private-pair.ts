// #1203 (design 58 §5.4): what private builds share with the public path: whether a
// Container slot is free. One storage value per slot, the HOLD, names a build number.
//
// Who waits for whom:
//  - a private build waits for the public path. It takes both slots together, only when
//    both are free and no public pair still has its second run to start;
//  - the public path never waits. It finds a held slot `busy`, as if a run were in it,
//    and does what it always did then (a visitor's request goes on at GitHub);
//  - no private build starves: public pairs are 10 a day, and the turn is first come,
//    first served (private-ledger.ts).
//
// shadow-0 is asked first by both paths, so it decides a race between them.

import type { PipelineRunSpec, PipelineSlot } from "./container-env.js";
import type { HoldRefusal } from "./container-run.js";
import type { CostPermitMode } from "./cost-permit.js";
import type { PrivatePair, PrivateStart } from "./private-ledger.js";
import {
  ROUTED_SOURCE_SLOT,
  ROUTED_VERIFY_SLOT,
  type RoutedLedgerEntry,
  type RoutedSlotBackend,
  routedRunIds,
} from "./routed-runs.js";

export const PRIVATE_HOLD_KEY = "private-hold";
/** Above PRIVATE_BUILD_LIMIT_MS and two rounds of the patrol: only a hold nobody can
 * give back ends by itself. */
export const PRIVATE_HOLD_MS = 45 * 60_000;
/** A public pair's second run starts 90 s after the first, or a few tries later. */
export const PUBLIC_PAIR_START_MS = 5 * 60_000;

interface Hold {
  build_id: string;
  at: number;
}

/** The build that holds the slot now. A value this version did not write is no hold:
 * it must not shut the public path out. */
export function readHold(stored: unknown, now: number): string | null {
  const h = stored as Partial<Hold> | null | undefined;
  if (typeof h?.build_id !== "string" || typeof h.at !== "number") return null;
  return now - h.at < PRIVATE_HOLD_MS ? h.build_id : null;
}

/** A public pair was counted a moment ago: its second run may still be to come. */
export const publicPairStarting = (entries: readonly RoutedLedgerEntry[], now: number) =>
  entries.some((e) => e.stopped_at === undefined && now - e.at < PUBLIC_PAIR_START_MS);

/** Why `spec` may not start in a slot with this hold; null = it may. */
export function privateRefusal(
  spec: Pick<PipelineRunSpec, "routed">,
  holder: string | null,
  mode: CostPermitMode,
): HoldRefusal | null {
  const own = spec.routed?.private === true ? spec.routed.request_id : null;
  if (own !== holder) return { status: 409, body: { ok: false, error: "busy" } };
  if (own !== null && mode !== "enforce")
    return { status: 503, body: { ok: false, error: "cost_permit_unavailable" } };
  return null;
}

/** The slot's PipelineContainer, as a private build uses it. */
export interface PrivateSlotBackend extends Pick<RoutedSlotBackend, "routedView" | "stopRun"> {
  holdPrivate(buildId: string): Promise<boolean>;
  releasePrivate(buildId: string): Promise<void>;
}

/** How one of the build's runs is doing. Codes and times only. */
export interface PrivateRunView {
  running: boolean;
  ended: boolean;
  outcome: string | null;
}

const SLOTS = [ROUTED_SOURCE_SLOT, ROUTED_VERIFY_SLOT] as const;
const NO_FORM: PrivateStart = { ok: false, error: "no_run_form", again: false };

export function privatePair(
  slot: (slot: PipelineSlot) => PrivateSlotBackend,
): PrivatePair<{ a: PrivateRunView | null; v: PrivateRunView | null }> {
  const each = <T>(call: (s: PrivateSlotBackend, runId: string) => Promise<T>, buildId: string) => {
    // From the build's number, so never from the request's or the theme.
    const { a, v } = routedRunIds(buildId);
    return Promise.all([call(slot(SLOTS[0]), a), call(slot(SLOTS[1]), v)]);
  };
  const release = async (buildId: string) => {
    await each((s) => s.releasePrivate(buildId), buildId);
    return true;
  };
  return {
    async hold(buildId) {
      // Looked at first, so that a busy slot does not cost the other one a hold.
      const views = await each((s, runId) => s.routedView(runId), buildId);
      if (views.some((v) => v.busy)) return false;
      return (
        (await slot(SLOTS[0]).holdPrivate(buildId)) && (await slot(SLOTS[1]).holdPrivate(buildId))
      );
    },
    release,
    /** The run form of a private build (its own check, its own storage) is design 58
     * rows 5a and 5c. Until then nothing of it can be launched. */
    start: async () => NO_FORM,
    verify: async () => NO_FORM,
    async view(buildId) {
      const [a, v] = await each((s, runId) => s.routedView(runId), buildId);
      const short = (view: typeof a): PrivateRunView | null => {
        if (view.status === null) return null;
        const { run, running } = view.status;
        return { running, ended: run?.endedAt !== undefined, outcome: run?.outcome ?? null };
      };
      return { a: short(a), v: short(v) };
    },
    async stop(buildId) {
      // The runs first: a slot is given back only when nothing of this build is in it.
      const stops = await each((s, runId) => s.stopRun(runId), buildId);
      return stops.every((r) => r.ok) && release(buildId);
    },
  };
}
