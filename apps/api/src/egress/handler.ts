// Stage 2 outbound-intercept handler (design 56 §1.4 / §6.1, #758 PR3).
//
// A pure function of (request, registeredHost, deps) → Response, so every
// rule is unit-tested in plain Node. The Worker wiring (#816, PR4) is the
// thin `Egress` WorkerEntrypoint in src/pipeline/worker.ts →
// src/pipeline/egress-entry.ts, which calls `handle(request,
// { registeredHost: this.ctx.props.registeredHost })` with deps built from
// `env` (`egressDepsFromEnv`) and the global `fetch`.
//
// Checks, in order; each refusal is a small JSON error that never contains
// a key, a header value or the query string:
//  1. The URL parses; `https:` only (an `http:` request is refused, so a key
//     can never travel in clear text); no userinfo; default port only.
//  2. The hostname is on the allow-list (exact match, no suffixes).
//  3. Host spoofing: the intercept matches the TLS server name, but the URL
//     the handler sees comes from the Host header, which the Container
//     writes. Every intercept is registered per host with
//     `props.registeredHost`; the URL hostname (and a Host header, when one
//     is visible) must equal it. A `*` registration never reaches here.
//  4. Method and path prefix (or exact path) of the host's rule.
//  4b. Pacer origin (#823, design 56 §5.6): no query string (one naming
//     `consume` → 403 `consume_not_allowed_from_container`); the body (read
//     in 5b) must be a UTF-8 JSON object with no key containing `consume`
//     at any depth (403 `consume_not_allowed_from_container`). The intercept's
//     own consume (step 6) goes to the Durable Object directly, so only the
//     Container is barred from it; refused before the hook, with or without
//     EGRESS_PACER_ENABLED.
//  5. Credentials: every credential-looking header (authorization,
//     x-api-key, cookie, x-goog-*, x-amz-*, private-token, …) the Container
//     sent is stripped, for every host. A credential-looking query parameter
//     (api_key, token, …) is refused with 400 naming only the parameter
//     (#758 must-fix: silently dropping it changed the request, e.g. S2's
//     bulk-search `token` page cursor, which the host rule exempts). The
//     host's key is then set from the Worker secret (`always`, or
//     `on-request` when the Container asked for it by sending the key
//     header). A missing secret fails closed (503), it does not fall back to
//     a keyless request.
//  5b. Body (POST): a Content-Length over 1 MiB is refused before reading;
//     otherwise the stream is read with a 1 MiB byte cap and aborted (413)
//     as soon as it is exceeded — never buffered whole first.
//  6. Pacer (S2 keyed, arXiv): the Container's reservation id (header
//     EGRESS_PACER_RESERVATION_HEADER) is claimed through the hook before
//     the request goes out — single use: a reservation lets one request out;
//     reused / too early / preempted / expired → 429 with
//     `x-paperpilot-pacer: retry` (the client reserves again).
//  7. Forward with `redirect: "manual"`. A 3xx of a request that carried a
//     key, whose Location is another host / scheme / port, is refused (502):
//     the Container never sees the Location and the key never follows it. A
//     same-host 3xx is passed back; the Container's next request comes back
//     through this handler and is checked again.
//  8. Response: `set-cookie` is dropped, and any response header whose value
//     contains a secret is replaced (defence in depth: keys never reach the
//     Container or a log). The body of a 4xx/5xx answer to a keyed request
//     is read up to 64 KiB and redacted too (an upstream that echoes the
//     request headers into its error); a larger one is replaced by a small
//     JSON error with the same status.

import { parseReservationRef } from "../lib/pacer.js";
import type { EgressPacerHook, EgressPacerOutcome } from "./pacer-hook.js";
import {
  EGRESS_PACER_RESERVATION_HEADER,
  type EgressHostRule,
  type EgressSecrets,
} from "./policy.js";

/** Request headers never forwarded upstream (credentials of any host,
 * hop-by-hop, proxy and Cloudflare-internal headers). */
const STRIPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-goog-api-key",
  "private-token",
  "x-access-token",
  "cookie",
  "host",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  EGRESS_PACER_RESERVATION_HEADER,
]);
const STRIPPED_HEADER_PREFIXES = ["cf-", "proxy-", "x-goog-", "x-amz-"];
/** Recomputed by the runtime for the forwarded body; never copied. */
const RECOMPUTED_REQUEST_HEADERS = new Set(["content-length"]);

/** Query parameters treated as credentials (case-insensitive). */
const CREDENTIAL_PARAMS = new Set([
  "api_key",
  "apikey",
  "api-key",
  "key",
  "token",
  "access_token",
  "auth",
  "password",
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const EGRESS_MAX_BODY_BYTES = 1024 * 1024;
/** Error bodies (4xx/5xx) of keyed requests are redacted up to this size. */
export const EGRESS_MAX_ERROR_BODY_BYTES = 64 * 1024;
const REDACTED = "[redacted]";

export type EgressRefusal =
  | "invalid_url"
  | "https_required"
  | "userinfo_not_allowed"
  | "port_not_allowed"
  | "host_not_allowed"
  | "host_mismatch"
  | "method_not_allowed"
  | "path_not_allowed"
  | "query_not_allowed"
  | "consume_not_allowed_from_container"
  | "pacer_body_invalid"
  | "body_too_large"
  | "invalid_content_length"
  | "credential_param"
  | "key_unavailable"
  | "pacer_reservation_required"
  | "pacer_reservation_invalid"
  | "pacer_retry"
  | "pacer_unavailable"
  | "redirect_blocked"
  | "upstream_error"
  // #895: refused by the gate-phase lock (pipeline egress-entry.ts) before
  // this handler runs.
  | "gate_phase_locked"
  | "gate_phase_unbound"
  | "gate_phase_unavailable";

export interface EgressLogEvent {
  outcome: "forwarded" | "refused";
  reason?: EgressRefusal;
  /** Allow-listed host, or "-" when the URL did not parse. */
  host: string;
  source?: string;
  method: string;
  /** Path only: no query string (it may carry a credential). */
  path: string;
  status: number;
  keyInjected: boolean;
  strippedHeaders: string[];
  /** Name of a refused credential-looking query parameter (never its value). */
  refusedParam?: string;
  pacer?: EgressPacerOutcome | "off" | "not-paced";
}

export type EgressFetch = (request: Request) => Promise<Response>;

export interface EgressDeps {
  policy: ReadonlyMap<string, EgressHostRule>;
  secrets: EgressSecrets;
  fetchImpl: EgressFetch;
  /** null = the global Pacer is not wired yet (the run-local pacers still
   * space the requests). */
  pacer: EgressPacerHook | null;
  log?: (event: EgressLogEvent) => void;
}

export interface EgressContext {
  /** The host this intercept was registered for (`props.registeredHost`). */
  registeredHost: string;
}

/** Replaces every occurrence of a secret value in `text`. */
export function redactSecrets(text: string, secrets: EgressSecrets): string {
  let out = text;
  for (const value of Object.values(secrets)) {
    if (typeof value === "string" && value.length >= 4) out = out.split(value).join(REDACTED);
  }
  return out;
}

function headerStripped(name: string): boolean {
  return (
    STRIPPED_REQUEST_HEADERS.has(name) || STRIPPED_HEADER_PREFIXES.some((p) => name.startsWith(p))
  );
}

function normaliseHostHeader(value: string): string {
  const v = value.trim().toLowerCase();
  return v.endsWith(":443") ? v.slice(0, -4) : v;
}

/** A query parameter name as it may appear in a refusal: short and plain,
 * otherwise a placeholder (the name is the Container's input). */
function safeParamName(name: string): string {
  return /^[A-Za-z0-9_.[\]-]{1,64}$/.test(name) ? name : "(unprintable)";
}

/** Names that end like a credential (`client_secret`, `x-amz-signature`,
 * `refresh_token`, `private_key`, …). Not `mailto` (Crossref's polite pool
 * contact is a legitimate parameter). */
const CREDENTIAL_PARAM_RE =
  /(^|[_.-])(key|token|secret|password|passwd|signature|sig|credential|credentials)$|^(x-amz-|x-goog-)/i;

function isCredentialParam(name: string, rule: EgressHostRule, path: string): boolean {
  if (!CREDENTIAL_PARAMS.has(name.toLowerCase()) && !CREDENTIAL_PARAM_RE.test(name)) return false;
  return !(rule.queryParamExemptions ?? []).some((e) => e.path === path && e.param === name);
}

const mentionsConsumeText = (text: string) => text.toLowerCase().includes("consume");

/** True when any object key of parsed JSON (at any depth) contains
 * `consume`, case-insensitively (#823). Keys of the parsed value, so
 * `\u0063onsume` escapes and duplicate keys are seen as the Pacer route's
 * own JSON.parse sees them. String values are not checked: the DO reads
 * only the `consume` key, and a value (e.g. an operator-chosen runId such
 * as `consume-test`) must not block a legitimate reserve. */
function hasConsumeKey(value: unknown, depth = 0): boolean {
  if (depth > 32) return true;
  if (Array.isArray(value)) return value.some((v) => hasConsumeKey(v, depth + 1));
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).some(
      ([k, v]) => mentionsConsumeText(k) || hasConsumeKey(v, depth + 1),
    );
  }
  return false;
}

type BodyRead =
  | { ok: true; body: Uint8Array<ArrayBuffer> }
  | { ok: false; reason: "body_too_large" | "invalid_content_length"; status: number };

/** The request body with a byte cap: a declared Content-Length over the cap
 * is refused before reading; the stream is cancelled as soon as the bytes
 * read exceed the cap (a missing or lying Content-Length cannot make the
 * handler buffer more than `limit` + one chunk). */
export async function readCappedBody(request: Request, limit: number): Promise<BodyRead> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^[0-9]{1,15}$/.test(declared.trim())) {
      await request.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "invalid_content_length", status: 400 };
    }
    if (Number(declared.trim()) > limit) {
      await request.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "body_too_large", status: 413 };
    }
  }
  if (request.body === null) return { ok: true, body: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, reason: "body_too_large", status: 413 };
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return { ok: true, body: out };
}

/** Reads at most `limit` bytes of a stream; `null` = longer (cancelled). */
async function readUpTo(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.byteLength === 0 || needle.byteLength > haystack.byteLength) return false;
  outer: for (let i = 0; i <= haystack.byteLength - needle.byteLength; i += 1) {
    for (let j = 0; j < needle.byteLength; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

const TEXT_CONTENT_TYPE =
  /^(text\/|application\/(json|xml|problem\+json|[a-z0-9.+-]*\+(json|xml))|application\/x-www-form-urlencoded)/i;

/** The error body (4xx/5xx) of a keyed request, safe to hand back: text is
 * redacted; a binary body holding a secret, or any body over the cap, is
 * replaced by a small JSON error. */
async function redactedErrorBody(
  upstream: Response,
  secrets: EgressSecrets,
): Promise<{ body: Uint8Array<ArrayBuffer> | string; replaced: boolean; json: boolean }> {
  const replacement = JSON.stringify({ ok: false, error: "egress_upstream_error_body_redacted" });
  if (upstream.body === null) return { body: new Uint8Array(0), replaced: false, json: false };
  const bytes = await readUpTo(upstream.body, EGRESS_MAX_ERROR_BODY_BYTES);
  if (bytes === null) return { body: replacement, replaced: true, json: true };
  const type = upstream.headers.get("content-type") ?? "";
  if (type === "" || TEXT_CONTENT_TYPE.test(type)) {
    const text = new TextDecoder().decode(bytes);
    const clean = redactSecrets(text, secrets);
    return clean === text
      ? { body: bytes, replaced: false, json: false }
      : { body: clean, replaced: true, json: false };
  }
  const encoder = new TextEncoder();
  for (const value of Object.values(secrets)) {
    if (
      typeof value === "string" &&
      value.length >= 4 &&
      containsBytes(bytes, encoder.encode(value))
    )
      return { body: replacement, replaced: true, json: true };
  }
  return { body: bytes, replaced: false, json: false };
}

function errorResponse(
  reason: EgressRefusal,
  status: number,
  extra: Record<string, string> = {},
  bodyExtra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ ok: false, error: `egress_${reason}`, ...bodyExtra }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-paperpilot-egress": reason,
      ...extra,
    },
  });
}

export function createEgressHandler(
  deps: EgressDeps,
): (request: Request, ctx: EgressContext) => Promise<Response> {
  const emit = (event: EgressLogEvent) => {
    if (!deps.log) return;
    // Belt and braces: nothing a secret could hide in reaches the log.
    const safe = JSON.parse(redactSecrets(JSON.stringify(event), deps.secrets)) as EgressLogEvent;
    deps.log(safe);
  };

  return async function handle(request, ctx) {
    const method = request.method.toUpperCase();
    const base: EgressLogEvent = {
      outcome: "refused",
      host: "-",
      method,
      path: "-",
      status: 0,
      keyInjected: false,
      strippedHeaders: [],
    };
    const refuse = (
      reason: EgressRefusal,
      status: number,
      extra: Record<string, string> = {},
      fields: Partial<EgressLogEvent> = {},
      bodyExtra: Record<string, string> = {},
    ) => {
      emit({ ...base, ...fields, outcome: "refused", reason, status });
      return errorResponse(reason, status, extra, bodyExtra);
    };

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return refuse("invalid_url", 400);
    }
    base.path = url.pathname;
    if (url.protocol !== "https:") return refuse("https_required", 403);
    if (url.username !== "" || url.password !== "") return refuse("userinfo_not_allowed", 403);
    if (url.port !== "") return refuse("port_not_allowed", 403);

    const host = url.hostname.toLowerCase();
    const rule = deps.policy.get(host);
    if (!rule) return refuse("host_not_allowed", 403);
    base.host = host;
    base.source = rule.source;

    const registered = ctx.registeredHost.trim().toLowerCase();
    if (registered !== host) return refuse("host_mismatch", 403);
    const hostHeader = request.headers.get("host");
    if (hostHeader !== null && normaliseHostHeader(hostHeader) !== host)
      return refuse("host_mismatch", 403);

    if (!(rule.methods as readonly string[]).includes(method)) {
      return refuse("method_not_allowed", 405, { allow: rule.methods.join(", ") });
    }
    if (rule.pathPrefixes && !rule.pathPrefixes.some((p) => url.pathname.startsWith(p))) {
      return refuse("path_not_allowed", 403);
    }
    if (rule.exactPaths && !rule.exactPaths.includes(url.pathname)) {
      return refuse("path_not_allowed", 403);
    }
    if (rule.pathPattern && !rule.pathPattern.test(url.pathname)) {
      return refuse("path_not_allowed", 403);
    }
    // #886 re-review (low): a rule with one exact resource takes no query
    // (`?` with an empty query included: nothing may ride along).
    if (rule.noQuery && (url.search !== "" || url.href.includes("?"))) {
      return refuse("query_not_allowed", 403);
    }
    if (rule.pacerControl && (url.search !== "" || url.href.includes("?"))) {
      const decoded = [...url.searchParams].flat();
      return [url.search, ...decoded].some(mentionsConsumeText)
        ? refuse("consume_not_allowed_from_container", 403)
        : refuse("query_not_allowed", 403);
    }

    // 5. Credentials: a credential-looking query parameter is refused (the
    // request would change meaning if it were dropped); credential headers
    // the Container sent are stripped, then ours is added.
    for (const name of [...new Set(url.searchParams.keys())].sort()) {
      if (isCredentialParam(name, rule, url.pathname)) {
        const shown = safeParamName(name);
        return refuse("credential_param", 400, {}, { refusedParam: shown }, { param: shown });
      }
    }
    const headers = new Headers();
    const strippedHeaders: string[] = [];
    request.headers.forEach((value, name) => {
      const n = name.toLowerCase();
      if (RECOMPUTED_REQUEST_HEADERS.has(n)) return;
      if (headerStripped(n)) strippedHeaders.push(n);
      else headers.set(n, value);
    });
    base.strippedHeaders = strippedHeaders.sort();

    const keyRule = rule.key;
    const wantsKey =
      keyRule !== undefined && (keyRule.mode === "always" || request.headers.has(keyRule.header));
    if (keyRule && wantsKey) {
      const secret = deps.secrets[keyRule.secret];
      if (typeof secret !== "string" || secret.length === 0) return refuse("key_unavailable", 503);
      headers.set(keyRule.header, keyRule.scheme === "bearer" ? `Bearer ${secret}` : secret);
    }

    let body: Uint8Array<ArrayBuffer> | undefined;
    if (method !== "GET" && method !== "HEAD") {
      const read = await readCappedBody(request, EGRESS_MAX_BODY_BYTES);
      if (!read.ok) return refuse(read.reason, read.status);
      body = read.body;
    }
    if (rule.pacerControl) {
      // Same decoding as the Pacer route (bounded-body.ts: fatal UTF-8).
      let parsed: unknown;
      try {
        parsed = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(body ?? new Uint8Array(0)),
        );
      } catch {
        return refuse("pacer_body_invalid", 400);
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        return refuse("pacer_body_invalid", 400);
      if (hasConsumeKey(parsed)) return refuse("consume_not_allowed_from_container", 403);
    }

    // 6. Global Pacer.
    const paced = rule.pacer !== undefined && (rule.pacer.when === "always" || wantsKey);
    if (!paced) base.pacer = "not-paced";
    else if (deps.pacer === null) base.pacer = "off";
    else {
      const id = request.headers.get(EGRESS_PACER_RESERVATION_HEADER);
      if (id === null) return refuse("pacer_reservation_required", 428);
      const ref = parseReservationRef({ reservationId: id.trim() });
      if (!ref || ref.resource !== rule.pacer?.resource)
        return refuse("pacer_reservation_invalid", 400);
      let outcome: EgressPacerOutcome;
      try {
        outcome = await deps.pacer.admit(ref.resource, ref.reservationId);
      } catch {
        outcome = "unavailable";
      }
      base.pacer = outcome;
      if (outcome === "unavailable") return refuse("pacer_unavailable", 503);
      if (outcome !== "admitted") {
        return refuse("pacer_retry", 429, {
          "x-paperpilot-pacer": "retry",
          "x-paperpilot-pacer-reason": outcome,
        });
      }
    }

    // 7. Forward without following redirects.
    let upstream: Response;
    try {
      upstream = await deps.fetchImpl(
        new Request(url.toString(), { method, headers, body, redirect: "manual" }),
      );
    } catch {
      return refuse("upstream_error", 502, {}, { keyInjected: wantsKey });
    }

    if (REDIRECT_STATUSES.has(upstream.status) && wantsKey) {
      const location = upstream.headers.get("location");
      if (location !== null) {
        let target: URL | null;
        try {
          target = new URL(location, url);
        } catch {
          target = null;
        }
        if (
          target === null ||
          target.protocol !== "https:" ||
          target.hostname.toLowerCase() !== host ||
          target.port !== "" ||
          target.username !== "" ||
          target.password !== ""
        ) {
          await upstream.body?.cancel().catch(() => undefined);
          return refuse("redirect_blocked", 502, {}, { keyInjected: true });
        }
      }
    }

    // 8. Response headers (and the error body of a keyed request).
    let responseBody: ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer> | string | null =
      method === "HEAD" ? null : upstream.body;
    let bodyReplaced = false;
    let bodyIsOurJson = false;
    if (wantsKey && upstream.status >= 400 && method !== "HEAD") {
      const redacted = await redactedErrorBody(upstream, deps.secrets);
      responseBody = redacted.body;
      bodyReplaced = redacted.replaced;
      bodyIsOurJson = redacted.json;
    }
    const out = new Headers();
    upstream.headers.forEach((value, name) => {
      const n = name.toLowerCase();
      if (n === "set-cookie" || n === "set-cookie2") return;
      if (bodyReplaced && (n === "content-length" || n === "content-encoding")) return;
      out.append(n, redactSecrets(value, deps.secrets) === value ? value : REDACTED);
    });
    if (bodyIsOurJson) out.set("content-type", "application/json; charset=utf-8");
    emit({ ...base, outcome: "forwarded", status: upstream.status, keyInjected: wantsKey });
    return new Response(responseBody, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: out,
    });
  };
}
