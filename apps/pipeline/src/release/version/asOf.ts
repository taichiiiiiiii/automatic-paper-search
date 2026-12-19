/**
 * design 57 §3.4 (D-57-2 ★, Opus B1/B3, #785): the one `as_of` rule shared by
 * the GitHub promote and the Cloudflare Publisher.
 *
 *   event_time = publish: the time the caller froze the candidate (today's
 *                PROMOTE_AS_OF); ingest / rebuild / rollback: tip_as_of
 *   tip_as_of  = the `as_of` of the develop tip's lineage-quality-v1.json
 *   as_of      = max(event_time, tip_as_of)   (compared in whole seconds)
 *
 * `generated_at` is deliberately NOT an input: with max(generated_at) the
 * `timestamp_not_future` check would pass by construction (B3). Every input
 * is fixed by the commit being rebuilt, never by a wall clock, so the same
 * inputs always give the same `as_of` (I2(3)(4)).
 *
 * Clock skew (§3.4, review suggestion 8): only a *publish* event time can be
 * refused (`event_time > now + 120 s`) — it is the caller's clock. A future
 * tip_as_of is already on develop; refusing it would stop ingestion forever,
 * so it only yields a notice (the I6 watchdog route) and the rule still
 * applies.
 */

import { parseTime } from "../../lineage/quality/buildLineageQuality.js";

/** Whole-second UTC, the only shape promote and the workflows write. */
export const AS_OF_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

/** D-57-8: tolerated clock skew of a publish event time. */
export const CLOCK_SKEW_ALLOWANCE_SECONDS = 120;

export type ReleaseJobKind = "publish" | "ingest" | "rollback" | "rebuild";

export class FutureEventTimeError extends Error {}

/** Floor an ISO timestamp (timezone required) to epoch seconds. */
export function epochSecond(iso: string): number {
  return Math.floor(parseTime(iso).getTime() / 1000);
}

/** Epoch seconds → `YYYY-MM-DDTHH:MM:SSZ`. */
export function formatAsOf(sec: number): string {
  return `${new Date(sec * 1000).toISOString().slice(0, 19)}Z`;
}

/** Wall clock floored to the second, in the promote format. */
export function asOfNow(now: Date): string {
  return formatAsOf(Math.floor(now.getTime() / 1000));
}

export interface AsOfInputs {
  event_time: string;
  tip_as_of: string | null;
}

export interface AsOfResolution {
  asOf: string;
  inputs: AsOfInputs;
  /** Human-readable notices (future tip_as_of); never a refusal. */
  notices: string[];
}

export interface ResolveAsOfOptions {
  kind: ReleaseJobKind;
  /** Required for `publish`; other kinds default to `tipAsOf`. */
  eventTime?: string;
  /** `as_of` of the tip's quality manifest; null only when the tip has none. */
  tipAsOf: string | null;
  now: Date;
}

/**
 * §3.4. Returns `eventTime` byte-for-byte whenever tip_as_of is not later
 * (so a non-overlapping GitHub run builds exactly what it built before this
 * rule), otherwise tip_as_of floored to the second.
 */
export function resolveAsOf(options: ResolveAsOfOptions): AsOfResolution {
  const { kind, tipAsOf, now } = options;
  let eventTime = options.eventTime;
  if (eventTime === undefined) {
    if (kind === "publish") {
      throw new TypeError("a publish job needs its event time (the candidate freeze time)");
    }
    if (tipAsOf === null) throw new TypeError(`a ${kind} job needs the tip's as_of`);
    // ingest / rebuild / rollback: event_time is the tip's as_of (whole seconds).
    eventTime = formatAsOf(epochSecond(tipAsOf));
  }
  if (!AS_OF_RE.test(eventTime)) {
    throw new TypeError(
      `event time must be a UTC timestamp such as 2026-08-30T00:00:00Z: ${eventTime}`,
    );
  }
  const nowSec = Math.floor(now.getTime() / 1000);
  const eventSec = epochSecond(eventTime);
  if (kind === "publish" && eventSec > nowSec + CLOCK_SKEW_ALLOWANCE_SECONDS) {
    throw new FutureEventTimeError(
      `event time ${eventTime} is more than ${CLOCK_SKEW_ALLOWANCE_SECONDS}s after now (${asOfNow(now)})`,
    );
  }
  const notices: string[] = [];
  let asOf = eventTime;
  if (tipAsOf !== null) {
    const tipSec = epochSecond(tipAsOf);
    if (tipSec > nowSec + CLOCK_SKEW_ALLOWANCE_SECONDS) {
      notices.push(
        `tip as_of ${tipAsOf} is more than ${CLOCK_SKEW_ALLOWANCE_SECONDS}s after now (${asOfNow(now)}); continuing (design 57 §3.4)`,
      );
    }
    if (tipSec > eventSec) asOf = formatAsOf(tipSec);
  }
  return { asOf, inputs: { event_time: eventTime, tip_as_of: tipAsOf }, notices };
}

/**
 * The `as_of` of a lineage-quality-v1.json payload; `null` when there is no
 * file. Throws on an unreadable payload or a missing / malformed `as_of`
 * (callers decide whether that is fatal).
 */
export function tipAsOfFromQualityManifest(text: string | null): string | null {
  if (text === null) return null;
  const parsed = JSON.parse(text) as { as_of?: unknown };
  const value = parsed?.as_of;
  if (typeof value !== "string") throw new TypeError("quality manifest has no string as_of");
  parseTime(value); // must carry a timezone and be a real instant
  return value;
}
