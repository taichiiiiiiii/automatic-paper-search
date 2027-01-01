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
/** The Worker has 128 MB, and a file is held whole until its last byte is taken. */
export const FRESH_BYTES_AT_ONCE = 16 * 1024 * 1024;
/** A slower reader is cut off: the page itself gives the files 15 seconds. */
export const FRESH_SEND_MS = 20_000;
const CHUNK_BYTES = 64 * 1024;

export interface ThemeFreshDeps {
  now?: () => number;
  blockList?: ThemeBlockList;
}
type Handler = (request: Request, env: Env) => Promise<Response>;

/** `bytes` as the reader takes them; `done` runs once: at the end, when the reader
 * goes away, or after `left` ms. Local workerd did not report a closed connection,
 * so the time limit is what gives that room back. */
function sending(bytes: Uint8Array, left: number, done: () => void): ReadableStream<Uint8Array> {
  let rest = bytes;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    clearTimeout(timer);
    rest = new Uint8Array();
    done();
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        timer = setTimeout(
          () => {
            end();
            controller.error(new Error("fresh file: reader too slow"));
          },
          Math.max(0, left),
        );
      },
      pull(controller) {
        // A copy: a part that waits in the runtime does not keep the whole file.
        controller.enqueue(rest.slice(0, CHUNK_BYTES));
        rest = rest.subarray(CHUNK_BYTES);
        if (rest.byteLength > 0) return;
        controller.close();
        end();
      },
      cancel: end,
    },
    { highWaterMark: 0 },
  );
}

const NOTHING = JSON.stringify({ ok: true, fresh: null });

export function createThemeFreshHandlers(deps: ThemeFreshDeps = {}): {
  lookup: Handler;
  file: Handler;
} {
  const now = deps.now ?? Date.now;
  let windowStart = Number.NEGATIVE_INFINITY;
  let reads = 0;
  const held = new Set<{ size: number; until: number }>();

  /** Room for one file, or null. It also ends by the clock: the timer of a request
   * that was cut off may never run. Reading the file is part of that time, so no byte
   * is kept after `until`. */
  function hold(size: number): { release: () => void; until: number } | null {
    const at = now();
    let sum = size;
    for (const one of held) {
      if (one.until <= at) held.delete(one);
      else sum += one.size;
    }
    if (sum > FRESH_BYTES_AT_ONCE) return null;
    const mine = { size, until: at + FRESH_SEND_MS };
    held.add(mine);
    return { release: () => void held.delete(mine), until: mine.until };
  }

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
    (
      body: (
        query: URLSearchParams,
        env: Env,
      ) => Promise<string | ReadableStream<Uint8Array> | null>,
    ): Handler =>
    async (request, env) => {
      // The router sends a HEAD here too.
      if (request.method !== "GET") return new Response("Not Found", { status: 404 });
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
      const room = hold(file.size);
      if (room === null) return null;
      try {
        const bytes = await freshBytes(freshBucketOf(env), file);
        return sending(bytes, room.until - now(), room.release);
      } catch (error) {
        room.release();
        throw error;
      }
    }),
  };
}
