/**
 * design 57 §5.6・D-57-10 (#800): the Pages Function entry, NOT deployed
 * anywhere yet. Pages picks up Functions only from a `functions/` directory
 * in the deploy's working directory; this file lives under `src/` and PR8
 * copies/bundles it into the `cf-shadow` preview deployment only.
 * Production stays without a Function until the stage-4 switch
 * (test/pages-function/prod-off.test.ts).
 *
 * Even when deployed, the Function does nothing unless
 * `PP_THEME_FUNCTION` is exactly "shadow": every request falls through to
 * the static assets (`next()`), byte for byte what Pages serves today.
 *
 * Bindings (all wired in PR8; typed structurally here so this package
 * needs no new types):
 * - `RELEASES`: the private R2 bucket (`releases/...json`, `objects/sha256/<hex>`)
 * - `PUBLISHER_POINTER`: a Fetcher whose `GET /pointer?channel=<c>` answers
 *   `{version_id, manifest_key}` (the Publisher DO read; PR8 adds the route)
 */

import { type ObjectBody, type PointerView, ThemeDataServer } from "./serve.js";

interface R2ObjectLike {
  text(): Promise<string>;
  body: ReadableStream;
}
interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>;
}
interface FetcherLike {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface FunctionEnv {
  PP_THEME_FUNCTION?: string;
  RELEASES?: R2BucketLike;
  PUBLISHER_POINTER?: FetcherLike;
  ASSETS: FetcherLike;
}

export interface PagesContextLike {
  request: Request;
  env: FunctionEnv;
  next(): Promise<Response>;
}

let server: ThemeDataServer | null = null;

function serverFor(env: FunctionEnv): ThemeDataServer | null {
  const bucket = env.RELEASES;
  const pointerSvc = env.PUBLISHER_POINTER;
  if (!bucket || !pointerSvc) return null;
  if (server) return server;
  server = new ThemeDataServer({
    channel: "shadow",
    now: Date.now,
    pointer: async (): Promise<PointerView | null> => {
      const res = await pointerSvc.fetch("https://publisher/pointer?channel=shadow");
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`pointer HTTP ${res.status}`);
      return (await res.json()) as PointerView;
    },
    manifest: async (key) => (await bucket.get(key))?.text() ?? null,
    object: async (sha256): Promise<ObjectBody | null> =>
      (await bucket.get(`objects/sha256/${sha256}`))?.body ?? null,
    assets: (request) => env.ASSETS.fetch(request),
  });
  return server;
}

export async function onRequest(context: PagesContextLike): Promise<Response> {
  if (context.env.PP_THEME_FUNCTION !== "shadow") return context.next();
  const s = serverFor(context.env);
  if (s === null) return context.next();
  return s.handle(context.request);
}
