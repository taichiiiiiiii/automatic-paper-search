/**
 * design 57 §5.6・§12 PR7 (#800): the Pages Function's `_routes.json`,
 * built from P (`servedRouteIncludes`, @paperpilot/core/served-paths).
 *
 * Production has NO Function until PR8 (design 57 §5.6): nothing in the
 * production build writes `functions/`, `_worker.js` or `_routes.json`
 * (test/pages-function/prod-off.test.ts). `off` is the fallback shape if a
 * Functions directory ever has to ship to production before then: an empty
 * `include` routes no request to it. PR8 writes the `shadow` shape for the
 * `cf-shadow` preview deployment only.
 */

import { servedRouteIncludes } from "@paperpilot/core/served-paths";

export type FunctionMode = "off" | "shadow";

export interface RoutesJson {
  version: 1;
  include: string[];
  exclude: string[];
}

/** Cloudflare's limits on `_routes.json` (design 56 §6.1): 100 rules, 100 chars each. */
export const ROUTES_LIMITS = Object.freeze({ maxRules: 100, maxRuleChars: 100 });

export function buildRoutesJson(mode: FunctionMode): RoutesJson {
  if (mode === "off") return { version: 1, include: [], exclude: [] };
  if (mode === "shadow") return { version: 1, include: servedRouteIncludes(), exclude: [] };
  throw new TypeError(`unknown Function mode ${String(mode)}`);
}

/** Pages route glob semantics: `*` matches any characters, `/` included. */
export function routeMatches(rule: string, urlPath: string): boolean {
  const re = new RegExp(
    `^${rule
      .split("*")
      .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );
  return re.test(urlPath);
}
