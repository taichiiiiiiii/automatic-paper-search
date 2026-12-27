/**
 * design 57 §5.6・D-57-10 (#800): the Pages Function entry, NOT deployed
 * anywhere yet. Pages picks up Functions only from a `functions/` directory
 * in the deploy's working directory; this file lives under `src/` and PR8
 * copies/bundles it into the `cf-shadow` preview deployment only.
 * Production stays without a Function until the stage-4 switch
 * (test/pages-function/prod-off.test.ts).
 *
 * #1012 (PR8f-1): the channel comes from the setting `PP_THEME_FUNCTION`
 * (`functionChannel`), not from the code. Even when deployed, the Function
 * does nothing unless the value names a channel that is open for serving
 * (stage 3: exactly "shadow"; "prod" stays pass-through until stage 4, as
 * does every other value): every request falls through to the static
 * assets (`next()`), byte for byte what Pages serves today. The same holds
 * when a binding is missing or anything in the entry throws (fail open to
 * the static copy, which is what production serves today). Once a channel
 * is open, the server's own fail-closed answers (503 for P while the
 * pointer or a manifest cannot be read, §3.3・#805) stay as they are.
 *
 * Bindings (wired in PR8f-2 for the `cf-shadow` preview; typed structurally
 * here so this package needs no new types):
 * - `RELEASES`: the private R2 bucket (`releases/...json`, `objects/sha256/<hex>`)
 * - `PUBLISHER_POINTER`: the service binding to the production Worker's
 *   `PublisherPointer` entrypoint (D-57-30): `GET /pointer?channel=<c>`
 *   answers `{version_id, manifest_key}` (routes/publisher-pointer.ts)
 */

import {
  type FunctionChannel,
  type ObjectBody,
  type PointerView,
  ThemeDataServer,
} from "./serve.js";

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

/**
 * #1012: the channels the Function may serve. Stage 4 adds "prod" here (with
 * its fast serving switch, D-57-30); until then `PP_THEME_FUNCTION=prod` is
 * pass-through like any other value.
 */
export const SERVING_CHANNELS: readonly FunctionChannel[] = Object.freeze(["shadow"]);

/** The channel a `PP_THEME_FUNCTION` value selects, or null (pass-through). */
export function functionChannel(flag: unknown): FunctionChannel | null {
  if (typeof flag !== "string") return null;
  return (SERVING_CHANNELS as readonly string[]).includes(flag) ? (flag as FunctionChannel) : null;
}

const servers = new Map<FunctionChannel, ThemeDataServer>();

function serverFor(env: FunctionEnv, channel: FunctionChannel): ThemeDataServer | null {
  const bucket = env.RELEASES;
  const pointerSvc = env.PUBLISHER_POINTER;
  if (!bucket || !pointerSvc) return null;
  const cached = servers.get(channel);
  if (cached) return cached;
  const pointerUrl = `https://publisher/pointer?channel=${encodeURIComponent(channel)}`;
  const created = new ThemeDataServer({
    channel,
    now: Date.now,
    pointer: async (): Promise<PointerView | null> => {
      const res = await pointerSvc.fetch(pointerUrl);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`pointer HTTP ${res.status}`);
      return (await res.json()) as PointerView;
    },
    manifest: async (key) => (await bucket.get(key))?.text() ?? null,
    object: async (sha256): Promise<ObjectBody | null> =>
      (await bucket.get(`objects/sha256/${sha256}`))?.body ?? null,
    assets: (request) => env.ASSETS.fetch(request),
  });
  servers.set(channel, created);
  return created;
}

export async function onRequest(context: PagesContextLike): Promise<Response> {
  let channel: FunctionChannel | null;
  let s: ThemeDataServer | null;
  try {
    channel = functionChannel(context.env.PP_THEME_FUNCTION);
    s = channel === null ? null : serverFor(context.env, channel);
  } catch {
    s = null;
  }
  if (s === null) return context.next();
  try {
    return await s.handle(context.request);
  } catch {
    // #1012: an unexpected throw (a bug, a binding that misbehaves) falls back
    // to the static copy; the server's deliberate 503s are answers, not throws.
    return context.next();
  }
}
