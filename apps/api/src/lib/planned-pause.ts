// #1204: the operator's mark that new requests are stopped ON PURPOSE.
//
// The KV key `planned_pause` holds exactly:
//   {"v":1,"reason":"<1-200 characters, one line>","since":"2027-01-02T08:16:00Z"}
//
// Only the daily watchdog reads it, to tell a planned stop from an accident.
// Anything else than that form is not a mark, and the alarm stays: a missing
// key, a KV error, other JSON, an extra field, a `since` that is not a real UTC
// time or that has not come yet. `reason` is for the Workers log only; it is
// never sent to GitHub (the watchdog's Issue is public).

import { KV_KEY_PLANNED_PAUSE } from "../config.js";
import type { FlagsKv } from "./kv-flags.js";
import { KEY_READ_TIMEOUT_MS, withTimeout } from "./theme-route.js";

export interface PlannedPause {
  v: 1;
  reason: string;
  since: string;
}

export type PauseMark =
  | { state: "valid"; mark: PlannedPause }
  | { state: "missing" | "unreadable" | "invalid" | "future" };

const FIELDS = ["reason", "since", "v"];
const MAX_REASON_LENGTH = 200;
const SINCE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** The mark, or null when the value is not exactly the form above. */
export function parsePlannedPause(value: unknown): PlannedPause | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (Object.keys(value).sort().join() !== FIELDS.join()) return null;
  const { v, reason, since } = value as Record<string, unknown>;
  if (v !== 1) return null;
  if (typeof reason !== "string" || reason.trim() === "") return null;
  if (reason.length > MAX_REASON_LENGTH || /\p{Cc}/u.test(reason)) return null;
  if (typeof since !== "string" || !SINCE_RE.test(since)) return null;
  const at = Date.parse(since);
  // Date.parse turns 02-30 into March 2: the same text must come back.
  if (Number.isNaN(at) || new Date(at).toISOString() !== since.replace("Z", ".000Z")) return null;
  return { v: 1, reason, since };
}

/** Never throws. */
export async function readPlannedPause(kv: FlagsKv, now: Date): Promise<PauseMark> {
  let raw: string | null;
  try {
    raw = await withTimeout(kv.get(KV_KEY_PLANNED_PAUSE), KEY_READ_TIMEOUT_MS);
  } catch {
    return { state: "unreadable" };
  }
  if (raw === null || raw === undefined) return { state: "missing" };
  let mark: PlannedPause | null = null;
  try {
    mark = parsePlannedPause(JSON.parse(raw));
  } catch {
    // not JSON
  }
  if (!mark) return { state: "invalid" };
  return Date.parse(mark.since) > now.getTime() ? { state: "future" } : { state: "valid", mark };
}
