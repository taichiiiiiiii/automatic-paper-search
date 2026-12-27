// design 57 §3.5・§12 PR8f-1 (#1012, D-57-30): the Publisher pointer read
// for the Pages Function (`PUBLISHER_POINTER` in pages-function/entry.ts).
//
// NOT on the public route table (app.ts): it is served only by the
// `PublisherPointer` named entrypoint (src/pointer-entrypoint.ts), which a
// Cloudflare service binding can reach and the internet cannot. So it needs
// no bearer token, and no Pages secret has to exist for it. It still checks
// everything as if it were public:
//
//  1. PUBLISHER_ENABLED must be exactly "1"; otherwise the plain 404 every
//     publisher route answers while the Publisher is off.
//  2. Only `GET /pointer?channel=<c>`, with `channel` the only query key and
//     `c` in POINTER_READ_CHANNELS (stage 3: `shadow`; `prod` stays closed
//     until stage 4): other paths/methods 404, other channels 400.
//  3. The answer is exactly `{version_id, manifest_key}` (re-validated here
//     against the DO's formats) — nothing else of the DO's state. No pointer
//     yet: 404. DO unavailable, an error or a malformed answer: 503 (fail
//     closed; the Function then answers 503 for P, never a guess).
//  4. `cache-control: no-store` on every answer: the Function keeps its own
//     10 s per-isolate copy (FUNCTION_LIMITS.pointerTtlMs) and nothing else
//     may cache a pointer (a stale one would outlive a rollback).

import type { PublisherBackend } from "../durable/publisher-object.js";
import type { Env } from "../types.js";
import { publisherEnabled } from "./publisher.js";

/** Channels the pointer read answers for. Stage 4 adds `prod` with its serving switch. */
export const POINTER_READ_CHANNELS: readonly string[] = Object.freeze(["shadow"]);

const VERSION_ID_RE = /^v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const MANIFEST_KEY_RE =
  /^releases\/(prod|shadow)\/[0-9]{8}T[0-9]{6}Z-(v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6})\.json$/;

const HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

function answer(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...HEADERS } });
}

function notFound(): Response {
  return new Response("Not Found", { status: 404 });
}

export interface PublisherPointerDeps {
  publisher?: (env: Env) => PublisherBackend;
}

export function createPublisherPointerHandler(
  deps: PublisherPointerDeps,
): (request: Request, env: Env) => Promise<Response> {
  return async function handlePointer(request, env) {
    if (!publisherEnabled(env)) return notFound();
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return notFound();
    }
    if (request.method !== "GET" || url.pathname !== "/pointer") return notFound();
    const keys = [...url.searchParams.keys()];
    const channel = url.searchParams.get("channel");
    if (
      keys.length !== 1 ||
      keys[0] !== "channel" ||
      channel === null ||
      !POINTER_READ_CHANNELS.includes(channel)
    ) {
      return answer({ ok: false, error: "bad_channel" }, 400);
    }
    let status: number;
    let body: Record<string, unknown>;
    try {
      if (!deps.publisher) throw new TypeError("no publisher backend");
      const res = await deps.publisher(env)("pointer_read", { channel });
      status = res.status;
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      return answer({ ok: false, error: "pointer_unavailable" }, 503);
    }
    if (status === 404 && body?.error === "no_pointer") {
      return answer({ ok: false, error: "no_pointer" }, 404);
    }
    if (status !== 200 || typeof body !== "object" || body === null) {
      return answer({ ok: false, error: "pointer_unavailable" }, 503);
    }
    const { version_id, manifest_key } = body;
    const m = typeof manifest_key === "string" ? MANIFEST_KEY_RE.exec(manifest_key) : null;
    if (
      typeof version_id !== "string" ||
      !VERSION_ID_RE.test(version_id) ||
      m === null ||
      m[1] !== channel ||
      m[2] !== version_id
    ) {
      return answer({ ok: false, error: "pointer_unavailable" }, 503);
    }
    return answer({ version_id, manifest_key: manifest_key as string }, 200);
  };
}
