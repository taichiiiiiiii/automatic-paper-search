// GET /api/themes/fresh?slug= and /api/themes/fresh/file?slug=&name= (#1158,
// design 57 §19.10.4, D-57-75): a theme that develop has and the site does not
// have yet. Anybody may ask. KV and the prod bucket are read, never the ledger
// (its Durable Object holds the visitors' quota) and never GitHub.
//
// "Not there" is one answer for every cause: 200 with `fresh: null`. A 404 would
// be a console error in the browser, and a cause would tell what is being built.

import { resolveOrigin } from "../lib/kv-flags.js";
import {
  FRESH_NAMES,
  type FreshRecord,
  freshBucketOf,
  freshBytes,
  isFreshName,
  liveFresh,
} from "../lib/theme-fresh.js";
import { isSlug, KEY_READ_TIMEOUT_MS, withTimeout } from "../lib/theme-route.js";
import type { ThemeBlockList } from "../lib/theme-suppressions.js";
import type { Env } from "../types.js";

/** Per isolate: what a script asking for random slugs can cost. */
export const FRESH_READS_PER_WINDOW = 300;
export const FRESH_WINDOW_MS = 10_000;
/** The Worker has 128 MB, and a file is held whole while it is checked. */
export const FRESH_BYTES_AT_ONCE = 32 * 1024 * 1024;

export interface ThemeFreshDeps {
  now?: () => number;
  blockList?: ThemeBlockList;
}
type Handler = (request: Request, env: Env) => Promise<Response>;

const NOTHING = JSON.stringify({ ok: true, fresh: null });

export function createThemeFreshHandlers(deps: ThemeFreshDeps = {}): {
  lookup: Handler;
  file: Handler;
} {
  const now = deps.now ?? Date.now;
  let windowStart = Number.NEGATIVE_INFINITY;
  let reads = 0;
  let held = 0;

  function mayRead(): boolean {
    const at = now();
    if (at - windowStart >= FRESH_WINDOW_MS) {
      windowStart = at;
      reads = 0;
    }
    reads += 1;
    return reads <= FRESH_READS_PER_WINDOW;
  }

  async function live(query: URLSearchParams, env: Env): Promise<FreshRecord | null> {
    const slug = query.get("slug");
    if (!isSlug(slug) || !mayRead()) return null;
    return liveFresh(env, slug, now(), deps.blockList);
  }

  const route =
    (body: (query: URLSearchParams, env: Env) => Promise<string | Uint8Array | null>): Handler =>
    async (request, env) => {
      const headers: Record<string, string> = {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-robots-tag": "noindex",
        "x-content-type-options": "nosniff",
        vary: "Origin",
      };
      const [origin, found] = await Promise.all([
        withTimeout(resolveOrigin(request, env.CONFIG_KV), KEY_READ_TIMEOUT_MS).catch(() => null),
        body(new URL(request.url).searchParams, env).catch(() => null),
      ]);
      if (origin?.ok) headers["access-control-allow-origin"] = origin.origin;
      return new Response((found ?? NOTHING) as BodyInit, { headers });
    };

  return {
    lookup: route(async (query, env) => {
      const record = await live(query, env);
      if (record === null) return null;
      const { slug, commit, expires_at, files } = record;
      return JSON.stringify({
        ok: true,
        fresh: {
          slug,
          commit,
          expires_at: new Date(expires_at).toISOString(),
          files: Object.fromEntries(
            FRESH_NAMES.map((n) => [n, { sha256: files[n].sha256, size: files[n].size }]),
          ),
        },
      });
    }),
    file: route(async (query, env) => {
      const name = query.get("name");
      if (!isFreshName(name)) return null;
      const record = await live(query, env);
      if (record === null) return null;
      const file = record.files[name];
      if (held + file.size > FRESH_BYTES_AT_ONCE) return null;
      held += file.size;
      try {
        return await freshBytes(freshBucketOf(env), file);
      } finally {
        held -= file.size;
      }
    }),
  };
}
