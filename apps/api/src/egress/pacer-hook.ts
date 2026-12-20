// Global Pacer hook of the egress handler (design 56 §1.5, #758 PR3).
//
// Reuses the stage 1 Pacer protocol (apps/api/src/lib/pacer.ts,
// /api/pacer/*): the Container's client reserves a slot and waits on its own
// clock as today, then sends the paced request with the reservation id in
// EGRESS_PACER_RESERVATION_HEADER. The intercept claims the slot with
// `commit` + `consume: true` (#758 must-fix: single use) before forwarding:
//   200 firstClaim:true  → admitted (the first consume of this reservation;
//                          a client that already committed the slot itself
//                          with a plain commit is still admitted once)
//   200 firstClaim:false → already_used (a second request on the same
//                          reservation: 429 retry, the client reserves again
//                          — one reservation lets exactly one request out)
//   200 without a boolean firstClaim → unavailable (a Pacer older than the
//                          single-use change: fail closed rather than admit
//                          an unlimited reuse)
//   409 too_early        → too_early  (the Container sent before notBefore)
//   409 preempted        → preempted  (a quick reservation took the slot)
//   404, 409 cancelled   → expired    (unknown / expired / cancelled id)
//   anything else/throw  → unavailable (fail closed: 503, nothing is sent)
// commit only ever moves the anchor forward, so the intercept's claim can
// only widen the spacing (§1.5). Quick reservations are claimed here too:
// that costs one DO request per paced send (Workers Paid in stage 2), and it
// is what makes "a request earlier than its reservation gets a 429" (§1.5)
// enforceable at the egress instead of trusting the Container's clock.
// The public /api/pacer/commit route never forwards `consume`, so the
// stage 1 pipeline client keeps its idempotent commit and cannot use up the
// egress claim of its own reservation.
//
//   200 firstClaim:true but sendWithinMs < 0 → late (#816, PR4: the claim
//                          came after the point where a send still keeps the
//                          min gap to the next slot; the slot stays counted
//                          as sent, nothing is forwarded, the client
//                          reserves again — spacing only widens)
// The Container's Pacer client sends the header from PR4 on (#816,
// apps/pipeline/src/lineage/shared/egressReservation.ts); the pipeline
// Worker wires the hook only when EGRESS_PACER_ENABLED is "1".

import type { PacerBackend } from "../durable/pacer-object.js";
import type { PacerResource } from "../lib/pacer.js";

export type EgressPacerOutcome =
  | "admitted"
  | "already_used"
  | "late"
  | "too_early"
  | "preempted"
  | "expired"
  | "unavailable";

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
        response = await backend("commit", { reservationId, consume: true });
        body = await response.json();
      } catch {
        return "unavailable";
      }
      const record =
        typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
      const error = record.error;
      if (response.status === 200) {
        if (record.firstClaim === true) {
          // #816: a consume past its own send window must not be forwarded.
          const within = record.sendWithinMs;
          if (typeof within === "number" && Number.isFinite(within) && within < 0) return "late";
          return "admitted";
        }
        if (record.firstClaim === false) return "already_used";
        return "unavailable";
      }
      if (response.status === 409 && error === "too_early") return "too_early";
      if (response.status === 409 && error === "preempted") return "preempted";
      if (response.status === 404 || (response.status === 409 && error === "cancelled"))
        return "expired";
      return "unavailable";
    },
  };
}
