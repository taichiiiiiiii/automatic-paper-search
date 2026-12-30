// #1108 (design 57 §19.9.2, D-57-47): which route builds a new theme.
//
// The KV key `theme_route` holds one JSON value:
//   {"v":1,"mode":"github"}
//   {"v":1,"mode":"canary","slugs":["<slug>", …1-10],"hold":true}   (hold: default true)
//   {"v":1,"mode":"cloudflare"}
// Everything else reads as `github`: a missing key, a KV exception, text that
// is not JSON, an unknown `v` or `mode`, an extra field, malformed `slugs`.
//
// The visitor's POST route reads the key once per request and calls
// `takeThemeRoute` only when it says something other than `github`.

import { KV_KEY_THEME_ROUTE } from "../config.js";
import type { FlagsKv } from "./kv-flags.js";
import type { ThemeRouteBackend } from "./route-ledger.js";
import { SLUG_RE } from "./slug.js";

export type ThemeRouteSetting =
  | { v: 1; mode: "github" }
  | { v: 1; mode: "canary"; slugs: string[]; hold: boolean }
  | { v: 1; mode: "cloudflare" };

/** How the key was read, for /api/health: an operator must be able to tell
 * "set to github" from "set to something the Worker does not understand". */
export type ThemeRouteKeyState = "missing" | "valid" | "invalid" | "unreadable";

export const GITHUB_ROUTE: ThemeRouteSetting = { v: 1, mode: "github" };

const MAX_CANARY_SLUGS = 10;
const MAX_SLUG_LENGTH = 64;
/** The visitor's quota is charged by then: a KV that hangs reads as `github`. */
export const KEY_READ_TIMEOUT_MS = 2_000;

const hasOnly = (value: object, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

export function isSlug(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_SLUG_LENGTH && SLUG_RE.test(value);
}

/** The setting, or null when the value is not exactly one of the three forms. */
export function parseThemeRoute(value: unknown): ThemeRouteSetting | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { v, mode, slugs, hold } = value as Record<string, unknown>;
  if (v !== 1) return null;
  if (mode === "github" || mode === "cloudflare") {
    return hasOnly(value, ["v", "mode"]) ? { v: 1, mode } : null;
  }
  if (mode !== "canary" || !hasOnly(value, ["v", "mode", "slugs", "hold"])) return null;
  if (!Array.isArray(slugs) || slugs.length < 1 || slugs.length > MAX_CANARY_SLUGS) return null;
  if (!slugs.every(isSlug)) return null;
  if (hold !== undefined && typeof hold !== "boolean") return null;
  return { v: 1, mode, slugs: [...slugs], hold: hold !== false };
}

export async function readThemeRoute(
  kv: FlagsKv,
): Promise<{ setting: ThemeRouteSetting; key: ThemeRouteKeyState }> {
  let raw: string | null;
  try {
    raw = await withTimeout(kv.get(KV_KEY_THEME_ROUTE), KEY_READ_TIMEOUT_MS);
  } catch {
    return { setting: GITHUB_ROUTE, key: "unreadable" };
  }
  if (raw === null || raw === undefined) return { setting: GITHUB_ROUTE, key: "missing" };
  try {
    const setting = parseThemeRoute(JSON.parse(raw));
    if (setting) return { setting, key: "valid" };
  } catch {
    // not JSON
  }
  return { setting: GITHUB_ROUTE, key: "invalid" };
}

/** `promise`, or a rejection after `ms` (a stub may ignore an abort signal). */
export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  promise.catch(() => undefined);
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type TakeRouteAnswer =
  /** Another request holds the slug: follow it, start nothing. */
  | { answered: true; claimed: false; request_id: string; state: string }
  | { answered: true; claimed: true; route: "cloudflare"; epoch: number; hold: boolean }
  | { answered: true; claimed: true; route: "github"; new_only: boolean; reason: string }
  /** The ledger gave no usable answer: GitHub, without dedup, `new_only`. */
  | { answered: false; route: "github"; new_only: true };

/**
 * Lets the ledger claim the slug and decide the route, by the setting the caller
 * has read, in ONE Durable Object call. Never throws and logs nothing. Without an answer
 * a Cloudflare row may still exist; its Workflow was never created, so the
 * patrol hands it over (§19.9.13).
 */
export async function takeThemeRoute(
  setting: ThemeRouteSetting,
  backend: ThemeRouteBackend,
  request: { slug: string; theme: string; request_id: string },
  timeoutMs = 2_000,
): Promise<TakeRouteAnswer> {
  try {
    const { status, body } = await withTimeout(
      Promise.resolve(backend("take", { ...request, setting })),
      timeoutMs,
    );
    if (status === 200 && body.ok === true) {
      const { claimed, route } = body;
      if (claimed === false && typeof body.request_id === "string") {
        return {
          answered: true,
          claimed,
          request_id: body.request_id,
          state: String(body.state),
        };
      }
      if (claimed === true && route === "github") {
        return {
          answered: true,
          claimed,
          route,
          new_only: body.new_only !== false,
          reason: String(body.reason),
        };
      }
      if (claimed === true && route === "cloudflare" && typeof body.epoch === "number") {
        return { answered: true, claimed, route, epoch: body.epoch, hold: body.hold !== false };
      }
    }
  } catch {
    // unreachable or too slow
  }
  return { answered: false, route: "github", new_only: true };
}
