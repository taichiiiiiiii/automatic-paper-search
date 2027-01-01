// #1158 (design 57 §19.10.9, D-57-77): the switch of "show first".
//
// The KV key `theme_fresh` holds {"v":1,"mode":"off"|"record"|"on"}. Everything
// else reads as `off`: a missing key, a KV that fails or hangs, another shape.
//   off:    nothing is written, nothing is answered
//   record: records are written; only the operator sees them
//   on:     readers get them

import { KV_KEY_THEME_FRESH } from "../config.js";
import type { FlagsKv } from "./kv-flags.js";
import { KEY_READ_TIMEOUT_MS, type ThemeRouteKeyState, withTimeout } from "./theme-route.js";

const MODES = ["off", "record", "on"] as const;
export type FreshMode = (typeof MODES)[number];

export function parseFreshMode(value: unknown): FreshMode | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (Object.keys(value).sort().join() !== "mode,v") return null;
  const { v, mode } = value as { v: unknown; mode: unknown };
  return v === 1 ? (MODES.find((m) => m === mode) ?? null) : null;
}

export async function readFreshMode(
  kv: FlagsKv,
): Promise<{ mode: FreshMode; key: ThemeRouteKeyState }> {
  let raw: string | null;
  try {
    raw = await withTimeout(Promise.resolve(kv.get(KV_KEY_THEME_FRESH)), KEY_READ_TIMEOUT_MS);
  } catch {
    return { mode: "off", key: "unreadable" };
  }
  if (raw === null || raw === undefined) return { mode: "off", key: "missing" };
  try {
    const mode = parseFreshMode(JSON.parse(raw));
    if (mode !== null) return { mode, key: "valid" };
  } catch {
    // not JSON
  }
  return { mode: "off", key: "invalid" };
}
