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
 * when the setting cannot be read or a binding is missing (the deployment
 * is not wired for serving). Once a channel is open, the server's own
 * fail-closed answers (503 for P while the pointer or a manifest cannot be
 * read, §3.3・#805) stay as they are, and an unexpected throw is a 503 for
 * P (#1025, below).
 *
 * #1025 (PR8f-2, the #1017 review): once a channel is open, an unexpected
 * throw while answering a request for P (or a disguised spelling of P, #805)
 * is a 503 `no-store`, never the static copy; only requests outside P still
 * fall back to `next()`. The pointer read treats a 404 as "no pointer" only
 * when its body says `no_pointer`; any other 404 (a binding to the wrong
 * Worker or entrypoint, the Publisher switched off) is a failed read.
 * `PP_PREVIEW=1` (the `cf-shadow` preview only, never production) marks every
 * answer `x-robots-tag: noindex` and the R2 answers with the manifest key they
 * came from (`x-pp-manifest-key`), so the runbook can compare the bytes with
 * that manifest.
 *
 * Bindings (wired in PR8f-2 for the `cf-shadow` preview; typed structurally
 * here so this package needs no new types):
 * - `RELEASES`: the private R2 bucket (`releases/...json`, `objects/sha256/<hex>`)
 * - `PUBLISHER_POINTER`: the service binding to the production Worker's
 *   `PublisherPointer` entrypoint (D-57-30): `GET /pointer?channel=<c>`
 *   answers `{version_id, manifest_key}` (routes/publisher-pointer.ts)
 */

import { servedRepoPathForUrl } from "@paperpilot/core/served-paths";
import { unavailableHeaders } from "./headers.js";
import {
  type FunctionChannel,
  nonCanonicalServedPath,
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
  /** #1025: exactly "1" on the `cf-shadow` preview (noindex + manifest key header). */
  PP_PREVIEW?: string;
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
      if (res.status === 404) {
        // #1025: only the Publisher's own "no pointer yet" answer is "none";
        // a plain 404 (Publisher off, wrong Worker/entrypoint) is a failure.
        if (await isNoPointer(res)) return null;
        throw new Error("pointer HTTP 404 without no_pointer");
      }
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

/** #1025: the body of a pointer 404 is exactly the Publisher's `no_pointer` answer. */
async function isNoPointer(res: Response): Promise<boolean> {
  try {
    const body = (await res.json()) as { ok?: unknown; error?: unknown } | null;
    return body !== null && body.ok === false && body.error === "no_pointer";
  } catch {
    return false;
  }
}

/** True when the request path is exactly a P URL (the server answers it from R2). */
function isExactlyServed(request: Request): boolean {
  try {
    return servedRepoPathForUrl(new URL(request.url).pathname) !== null;
  } catch {
    return false;
  }
}

/** #1025: true for P and for any spelling the server would treat as a disguised P path (#805). */
function isServedRequest(request: Request): boolean {
  try {
    const path = new URL(request.url).pathname;
    return servedRepoPathForUrl(path) !== null || nonCanonicalServedPath(path) !== null;
  } catch {
    return false;
  }
}

/** #1025: the preview's marks; production never sets `PP_PREVIEW`. */
function previewMarked(res: Response, manifestKey: string | null): Response {
  const out = new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: new Headers(res.headers),
  });
  out.headers.set("x-robots-tag", "noindex");
  if (manifestKey !== null && (out.status === 200 || out.status === 304)) {
    out.headers.set("x-pp-manifest-key", manifestKey);
  }
  return out;
}

export async function onRequest(context: PagesContextLike): Promise<Response> {
  let preview = false;
  try {
    preview = context.env.PP_PREVIEW === "1";
  } catch {
    preview = false;
  }
  const res = await answer(context);
  if (!preview) return res.response;
  try {
    return previewMarked(res.response, res.manifestKey);
  } catch {
    return res.response;
  }
}

interface Answer {
  response: Response;
  /** The manifest key behind an R2 answer for P; null for every other answer. */
  manifestKey: string | null;
}

async function answer(context: PagesContextLike): Promise<Answer> {
  const passThrough = async (): Promise<Answer> => ({
    response: await context.next(),
    manifestKey: null,
  });
  let channel: FunctionChannel | null;
  try {
    channel = functionChannel(context.env.PP_THEME_FUNCTION);
  } catch {
    // The setting cannot be read: serving is not on, so the static copy.
    return passThrough();
  }
  if (channel === null) return passThrough();
  let s: ThemeDataServer | null;
  try {
    s = serverFor(context.env, channel);
  } catch {
    // A binding getter or the server's construction threw with a channel open.
    return failClosedOrNext(context, passThrough);
  }
  // A missing binding: the deployment is not wired for serving (pass-through).
  if (s === null) return passThrough();
  try {
    const response = await s.handle(context.request);
    // Only P is answered from R2; the server hands everything else to the assets.
    const fromR2 = isExactlyServed(context.request);
    return { response, manifestKey: fromR2 ? s.servingManifestKey : null };
  } catch {
    // #1025: the server's deliberate 503s are answers, not throws. An
    // unexpected throw for P must not fall back to the static copy (§3.3,
    // #805): 503 `no-store`. Outside P the static assets answer as before.
    return failClosedOrNext(context, passThrough);
  }
}

async function failClosedOrNext(
  context: PagesContextLike,
  passThrough: () => Promise<Answer>,
): Promise<Answer> {
  if (!isServedRequest(context.request)) return passThrough();
  return {
    response: new Response("theme data unavailable", {
      status: 503,
      headers: unavailableHeaders(),
    }),
    manifestKey: null,
  };
}
