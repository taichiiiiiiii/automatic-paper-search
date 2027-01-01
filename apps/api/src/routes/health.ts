// GET /api/health — new per §4.2-7. Read-only status: never does upstream
// work, never returns a secret (the PAT is reduced to a boolean), and may
// replace the dormant /api/themes/status once a real D1 progress API
// exists (§5). No origin gate: an operator (or an uptime check without an
// Origin header) must be able to read this without being allowlisted.
// An allowlisted Origin additionally gets Access-Control-Allow-Origin, so
// the site can read `accepting` and show the theme request form only
// while the Worker accepts requests (design doc 41 D1). Any other origin
// gets no CORS header, and the browser refuses to read the body.
//
// #1108: `theme_route*` say where new themes are built: the mode in effect
// (`github` whenever the key is missing or unreadable) and how the key was read.
// Never a slug. This route reads KV only: anybody can call it, and the ledger's
// Durable Object is the one the visitors' quota needs. The breaker is shown to
// the operator by GET /api/theme-route/state.

import { KV_KEY_NAMESPACE_TAG } from "../config.js";
import { isAccepting, resolveOrigin } from "../lib/kv-flags.js";
import { type FreshMode, readFreshMode } from "../lib/theme-fresh-mode.js";
import {
  readThemeRoute,
  type ThemeRouteKeyState,
  type ThemeRouteSetting,
} from "../lib/theme-route.js";
import type { Env } from "../types.js";

export interface HealthBody {
  accepting: boolean;
  dispatch_mode: string;
  pat_configured: boolean;
  kv_namespace_tag: string | null;
  theme_route: ThemeRouteSetting["mode"];
  theme_route_key: ThemeRouteKeyState;
  /** #1158: whether new themes are shown before the site has them. */
  theme_fresh: FreshMode;
  theme_fresh_key: ThemeRouteKeyState;
}

// Read directly off the binding (not a `vars` default) — see
// src/config.ts's KV_KEY_NAMESPACE_TAG for why: a Worker bound to the
// wrong KV namespace must show that as a wrong/missing tag, which a
// deploy-time var could never catch.
async function readNamespaceTag(kv: Env["CONFIG_KV"]): Promise<string | null> {
  try {
    return await kv.get(KV_KEY_NAMESPACE_TAG);
  } catch {
    return null;
  }
}

export function createHealthHandler(): (request: Request, env: Env) => Promise<Response> {
  return async function handleHealth(request: Request, env: Env): Promise<Response> {
    const accepting = await isAccepting(env.CONFIG_KV);
    const kvNamespaceTag = await readNamespaceTag(env.CONFIG_KV);
    const themeRoute = await readThemeRoute(env.CONFIG_KV);
    const fresh = await readFreshMode(env.CONFIG_KV);
    const body: HealthBody = {
      accepting,
      dispatch_mode:
        env.DISPATCH_MODE === "dry-run" || env.DISPATCH_MODE === "live"
          ? env.DISPATCH_MODE
          : "unconfigured",
      pat_configured: Boolean(env.GH_DISPATCH_PAT?.trim()),
      kv_namespace_tag: kvNamespaceTag,
      theme_route: themeRoute.setting.mode,
      theme_route_key: themeRoute.key,
      theme_fresh: fresh.mode,
      theme_fresh_key: fresh.key,
    };
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      vary: "Origin",
    };
    const origin = await resolveOrigin(request, env.CONFIG_KV);
    if (origin.ok) headers["access-control-allow-origin"] = origin.origin;
    return new Response(JSON.stringify(body), { status: 200, headers });
  };
}
