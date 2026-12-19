// Global Pacer hook of the egress handler (design 56 §1.5, #758 PR3).
//
// Reuses the stage 1 Pacer protocol unchanged (apps/api/src/lib/pacer.ts,
// /api/pacer/*): the Container's client reserves a slot and waits on its own
// clock as today, then sends the paced request with the reservation id in
// EGRESS_PACER_RESERVATION_HEADER. The intercept claims the slot with the
// existing `commit` op before forwarding:
//   200                 → admitted (the slot is this request's; a second
//                         commit of an already-claimed slot is idempotent,
//                         so a background client that committed itself is
//                         admitted too)
//   409 too_early       → too_early  (the Container sent before notBefore)
//   409 preempted       → preempted  (a quick reservation took the slot)
//   404, 409 cancelled  → expired    (unknown / expired / cancelled id)
//   anything else/throw → unavailable (fail closed: 503, nothing is sent)
// commit only ever moves the anchor forward, so the intercept's claim can
// only widen the spacing (§1.5). Quick reservations are claimed here too:
// that costs one DO request per paced send (Workers Paid in stage 2), and it
// is what makes "a request earlier than its reservation gets a 429" (§1.5)
// enforceable at the egress instead of trusting the Container's clock.
//
// The Container's Pacer client sends the header from PR4 on (it is not
// sent yet); until then the hook stays unwired (`pacer: null`).

import type { PacerBackend } from "../durable/pacer-object.js";
import type { PacerResource } from "../lib/pacer.js";

export type EgressPacerOutcome = "admitted" | "too_early" | "preempted" | "expired" | "unavailable";

export interface EgressPacerHook {
  admit(resource: PacerResource, reservationId: string): Promise<EgressPacerOutcome>;
}

/** Adapter over the Pacer Durable Object backend (`productionPacerBackend`
 * in production, the in-memory DO in tests). */
export function pacerHookFromBackend(backend: PacerBackend): EgressPacerHook {
  return {
    async admit(_resource, reservationId) {
      let response: Response;
      let body: unknown;
      try {
        response = await backend("commit", { reservationId });
        body = await response.json();
      } catch {
        return "unavailable";
      }
      const error =
        typeof body === "object" && body !== null
          ? (body as Record<string, unknown>).error
          : undefined;
      if (response.status === 200) return "admitted";
      if (response.status === 409 && error === "too_early") return "too_early";
      if (response.status === 409 && error === "preempted") return "preempted";
      if (response.status === 404 || (response.status === 409 && error === "cancelled"))
        return "expired";
      return "unavailable";
    },
  };
}
