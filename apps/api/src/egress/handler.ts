// Stage 2 outbound-intercept handler (design 56 §1.4 / §6.1, #758 PR3).
//
// A pure function of (request, registeredHost, deps) → Response, so every
// rule is unit-tested in plain Node. The Worker wiring (PR4, after Workers
// Paid) is a thin `WorkerEntrypoint` whose `fetch` calls `handle(request,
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
//  4. Method and path prefix of the host's rule.
//  5. Credentials: every credential-looking header (authorization,
//     x-api-key, cookie, …) and query parameter (api_key, token, …) the
//     Container sent is stripped, for every host. The host's key is then set
//     from the Worker secret (`always`, or `on-request` when the Container
//     asked for it by sending the key header). A missing secret fails closed
//     (503), it does not fall back to a keyless request.
//  6. Pacer (S2 keyed, arXiv): the Container's reservation id (header
//     EGRESS_PACER_RESERVATION_HEADER) is claimed through the hook before
//     the request goes out; too early / preempted / expired → 429 with
//     `x-paperpilot-pacer: retry` (the client reserves again).
//  7. Forward with `redirect: "manual"`. A 3xx of a request that carried a
//     key, whose Location is another host / scheme / port, is refused (502):
//     the Container never sees the Location and the key never follows it. A
//     same-host 3xx is passed back; the Container's next request comes back
//     through this handler and is checked again.
//  8. Response: `set-cookie` is dropped, and any response header whose value
//     contains a secret is replaced (defence in depth: keys never reach the
//     Container or a log).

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
const STRIPPED_HEADER_PREFIXES = ["cf-", "proxy-"];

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
  | "body_too_large"
  | "key_unavailable"
  | "pacer_reservation_required"
  | "pacer_reservation_invalid"
  | "pacer_retry"
  | "pacer_unavailable"
  | "redirect_blocked"
  | "upstream_error";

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
  strippedParams: string[];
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

function errorResponse(
  reason: EgressRefusal,
  status: number,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify({ ok: false, error: `egress_${reason}` }), {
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
      strippedParams: [],
    };
    const refuse = (
      reason: EgressRefusal,
      status: number,
      extra: Record<string, string> = {},
      fields: Partial<EgressLogEvent> = {},
    ) => {
      emit({ ...base, ...fields, outcome: "refused", reason, status });
      return errorResponse(reason, status, extra);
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

    // 5. Credentials: strip everything the Container sent, then add ours.
    const headers = new Headers();
    const strippedHeaders: string[] = [];
    request.headers.forEach((value, name) => {
      const n = name.toLowerCase();
      if (headerStripped(n)) strippedHeaders.push(n);
      else headers.set(n, value);
    });
    base.strippedHeaders = strippedHeaders.sort();
    const strippedParams: string[] = [];
    for (const name of [...new Set(url.searchParams.keys())]) {
      if (CREDENTIAL_PARAMS.has(name.toLowerCase())) {
        url.searchParams.delete(name);
        strippedParams.push(name);
      }
    }
    base.strippedParams = strippedParams.sort();

    const keyRule = rule.key;
    const wantsKey =
      keyRule !== undefined && (keyRule.mode === "always" || request.headers.has(keyRule.header));
    if (keyRule && wantsKey) {
      const secret = deps.secrets[keyRule.secret];
      if (typeof secret !== "string" || secret.length === 0) return refuse("key_unavailable", 503);
      headers.set(keyRule.header, keyRule.scheme === "bearer" ? `Bearer ${secret}` : secret);
    }

    let body: ArrayBuffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      body = await request.arrayBuffer();
      if (body.byteLength > EGRESS_MAX_BODY_BYTES) return refuse("body_too_large", 413);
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

    // 8. Response headers.
    const out = new Headers();
    upstream.headers.forEach((value, name) => {
      const n = name.toLowerCase();
      if (n === "set-cookie" || n === "set-cookie2") return;
      out.append(n, redactSecrets(value, deps.secrets) === value ? value : REDACTED);
    });
    emit({ ...base, outcome: "forwarded", status: upstream.status, keyInjected: wantsKey });
    return new Response(method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: out,
    });
  };
}
