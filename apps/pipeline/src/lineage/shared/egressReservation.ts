/**
 * Stage 2 PR4 (design 56 §1.4 / §1.5, #816, #758): inside the pipeline
 * Container, every paced request carries the id of the global Pacer
 * reservation it was sent on, in the header {@link EGRESS_PACER_RESERVATION_HEADER}.
 * The outbound-intercept Worker (`apps/api/src/egress/`) claims that
 * reservation (`commit` + `consume`) before it forwards the request and
 * refuses a request without one (428), so the Container cannot send S2 /
 * arXiv faster than the Pacer allows even if its own pacers were wrong.
 *
 * Off unless `PAPERPILOT_EGRESS_PACER_HEADER=1` (set only by the Container's
 * start env, `apps/api/src/pipeline/container-env.ts`) AND the global Pacer
 * client is configured. GitHub runs never set it: not one byte of their
 * requests changes (pinned by
 * `apps/pipeline/test/lineage/shared/egressReservation816.test.ts`).
 *
 * How the id reaches the request: `PacerClient.acquire()` returns nothing
 * (its callers in s2Citations / arxivPacer / withPacerGate send right after
 * it), so the client queues the id of every slot it hands out
 * (`egressTickets`) and this module wraps `globalThis.fetch` — which those
 * callers resolve at send time — to take the oldest fresh id for the
 * request's resource. When two slots of one resource are in flight at once
 * the ids may swap between the two requests; both slots were granted and
 * waited for, so either id is admitted (each is used once). A slot that was
 * granted but never sent leaves a stale id: ids older than
 * {@link EGRESS_TICKET_MAX_AGE_MS} are dropped (the DO expires the slot by
 * then anyway). A request with no id still goes out and the intercept
 * answers 428 — visible, never a silent unpaced send.
 *
 * Which requests are paced must match the intercept's policy
 * (`STATIC_EGRESS_RULES` `pacer`): arxiv.org always (Crawl-delay is per
 * host), api.semanticscholar.org only when it carries the key header (the
 * key's 1 req/s; keyless `fetchRelated` calls stay outside the Pacer).
 * `apps/api/test/pipeline/pipeline.test.ts` ("image contract") pins both
 * tables equal.
 */

// Self-contained on purpose (no import of pacerClient.ts): apps/api's test
// imports this file to pin the tables, and must not type-check the whole
// pipeline. Same union as pacerClient.ts's PacerResource.
type PacerResource = "s2" | "arxiv";

/** Same value as `EGRESS_PACER_RESERVATION_HEADER` in apps/api (pinned). */
export const EGRESS_PACER_RESERVATION_HEADER = "x-paperpilot-pacer-reservation";

/** Env flag the Container's start env sets (exactly "1"). */
export const EGRESS_PACER_HEADER_ENV = "PAPERPILOT_EGRESS_PACER_HEADER";

/** A granted id older than this is not attached any more (ms). */
export const EGRESS_TICKET_MAX_AGE_MS = 5_000;

export interface EgressPacedHost {
  resource: PacerResource;
  /** `keyed`: only requests carrying `keyHeader`. */
  when: "always" | "keyed";
  keyHeader?: string;
}

/** host → pacing rule; mirrors apps/api's STATIC_EGRESS_RULES `pacer`. */
export const EGRESS_PACED_HOSTS: Readonly<Record<string, EgressPacedHost>> = {
  "api.semanticscholar.org": { resource: "s2", when: "keyed", keyHeader: "x-api-key" },
  "arxiv.org": { resource: "arxiv", when: "always" },
};

/** What the wrapper needs from the Pacer client. */
export interface EgressTicketSource {
  takeEgressTicket(resource: PacerResource): string | null;
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** The Pacer resource of a request, or null when it is not paced. */
export function egressPacedResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): PacerResource | null {
  let host: string;
  try {
    host = new URL(requestUrl(input)).hostname.toLowerCase();
  } catch {
    return null;
  }
  const rule = EGRESS_PACED_HOSTS[host];
  if (rule === undefined) return null;
  if (rule.when === "always") return rule.resource;
  const headers = new Headers(
    init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined),
  );
  return rule.keyHeader !== undefined && headers.has(rule.keyHeader) ? rule.resource : null;
}

/** `base` with the reservation header added to paced requests. */
export function withEgressReservationHeader(
  base: typeof fetch,
  tickets: EgressTicketSource,
): typeof fetch {
  const wrapped = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const resource = egressPacedResource(input, init);
    if (resource === null) return base(input, init);
    const id = tickets.takeEgressTicket(resource);
    if (id === null) return base(input, init);
    const headers = new Headers(
      init?.headers ??
        (typeof input === "object" && "headers" in input ? input.headers : undefined),
    );
    headers.set(EGRESS_PACER_RESERVATION_HEADER, id);
    return base(input, { ...init, headers });
  };
  return wrapped as typeof fetch;
}

/** Installs the wrapper on `globalThis.fetch` when the env asks for it.
 * Returns true when installed. */
export function installEgressReservationHeader(
  tickets: EgressTicketSource | null,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (tickets === null || env[EGRESS_PACER_HEADER_ENV]?.trim() !== "1") return false;
  globalThis.fetch = withEgressReservationHeader(globalThis.fetch, tickets);
  return true;
}
