// Stage 1 global Pacer (design 56 §1.5, #742): the reservation ledger.
//
// Pure functions over a plain state object, so the rules are unit-testable
// in plain Node (like src/lib/quota.ts); src/durable/pacer-object.ts holds
// the state in a SQLite-backed Durable Object and calls these functions.
//
// Model (no held connections): a caller asks for the next time it may send
// one request to `resource`, gets {reservationId, notBefore}, waits on its
// own clock and then sends. Nothing here sleeps.
//
// - Spacing: the notBefore of every live slot of a resource is at least
//   `intervalMs` after the previous one. A slot whose notBefore has passed
//   counts as sent (it can no longer be cancelled); an unused reservation
//   expires `ttlMs` after notBefore and stays counted as sent — its slot is
//   never handed out again, so spacing never shrinks (§1.5).
// - Lanes: `quick` (a new field's first build, re-request of a published
//   theme) and `background` (rebuild, expand, regen, conference, collect).
//   * background holds at most ONE pending (not yet due) reservation per
//     resource, lane-wide; a second background reserve gets 429.
//   * quick takes over a pending background reservation that is earlier than
//     its own tail slot (preemption). The background id becomes invalid
//     (`preempted`) and the background caller reserves again.
//   * while quick is active on a resource, background is limited: arXiv is
//     blocked; S2 gets at most 1 of every N slots (`s2BackgroundShare`,
//     default 4, 0 = blocked). A slot granted under that share is not
//     preempted (otherwise the share would always be taken back).
//   * quick reservations are first come, first served among themselves.
// - commit = claim (#742 review): a background caller calls commit AT
//   notBefore and sends only when it answers 200. Until notBefore a quick
//   reserve may preempt the slot; commit then answers 409 `preempted` (or
//   409 `too_early` before notBefore, 404 once expired) and the caller
//   reserves again. Preemption needs notBefore > now and commit needs
//   now >= notBefore, and both run atomically in the DO, so a claimed slot
//   can never be preempted afterwards — a preempted background caller can
//   never send next to the quick one. The anchor moves to the claim time,
//   which only ever widens spacing.
//   quick callers do not commit (never preempted; saves a DO request on
//   the Free plan's 100k/day, which /api/themes shares). They wait `waitMs`
//   (the DO's clock) and give the slot up and reserve again when their
//   lateness — measured from before the reserve request — exceeds a small
//   grace (S2 150 ms, arXiv 1 s), since a late send shrinks the real gap to
//   the next slot.
//
// Intervals (pinned against the pipeline by test/lib/pacer.test.ts): a
// client may send up to its grace after notBefore (pipeline
// PACER_GRACE_*_MS, apps/pipeline/src/lineage/shared/pacerClient.ts), so
// each interval is the limit PLUS that grace (PR2b, #742 review):
// arXiv 16.5 s ≥ ARXIV_CRAWL_DELAY_MS (robots.txt Crawl-delay 15 s,
// apps/pipeline/src/lineage/theme/arxivPacer.ts) + 1 s; S2 1250 ms =
// S2_KEYED_INTERVAL_MS (#555, apps/pipeline/src/lineage/theme/s2Citations.ts)
// ≥ the 1 request/s key limit + 150 ms + a 100 ms margin. The S2 limit is
// per key and every PaperPilot caller uses the same key, so one global S2
// queue is the per-key spacing.

export const PACER_RESOURCES = ["s2", "arxiv"] as const;
export type PacerResource = (typeof PACER_RESOURCES)[number];
export const PACER_LANES = ["quick", "background"] as const;
export type PacerLane = (typeof PACER_LANES)[number];

export const PACER_INTERVAL_MS: Readonly<Record<PacerResource, number>> = {
  s2: 1250,
  arxiv: 16_500,
};
/** Reservation lifetime after notBefore; after it, unused = sent. */
export const PACER_RESERVATION_TTL_MS = 5_000;
/** How long after its latest slot a quick lane counts as active. Covers the
 * gap between one quick request and the caller's next reserve. */
export const PACER_QUICK_ACTIVE_MS: Readonly<Record<PacerResource, number>> = {
  s2: 10_000,
  arxiv: 30_000,
};
/** Upper bound on live reservations per resource (runaway callers). */
export const PACER_MAX_LIVE = 64;
/** How long an id that was preempted/cancelled answers with that reason. */
export const PACER_TOMBSTONE_MS = 120_000;
/** Tombstones kept per resource (oldest dropped first): bounds the stored
 * state however many cancels a runaway caller sends. */
export const PACER_MAX_TOMBSTONES = 256;
export const DEFAULT_S2_BACKGROUND_SHARE = 4;
const MAX_S2_BACKGROUND_SHARE = 1000;

export interface PacerConfig {
  intervalMs: Readonly<Record<PacerResource, number>>;
  ttlMs: number;
  quickActiveMs: Readonly<Record<PacerResource, number>>;
  maxLive: number;
  tombstoneMs: number;
  maxTombstones: number;
  /** S2 background gets at most 1 of every N slots while quick is active;
   * 0 = blocked, 1 = no limit. */
  s2BackgroundShare: number;
}

export const DEFAULT_PACER_CONFIG: PacerConfig = {
  intervalMs: PACER_INTERVAL_MS,
  ttlMs: PACER_RESERVATION_TTL_MS,
  quickActiveMs: PACER_QUICK_ACTIVE_MS,
  maxLive: PACER_MAX_LIVE,
  tombstoneMs: PACER_TOMBSTONE_MS,
  maxTombstones: PACER_MAX_TOMBSTONES,
  s2BackgroundShare: DEFAULT_S2_BACKGROUND_SHARE,
};

/** `PACER_S2_BACKGROUND_SHARE` (a Worker var): a non-negative integer, or
 * the default when unset/invalid. */
export function parseS2BackgroundShare(raw: string | undefined): number {
  if (raw === undefined || !/^(?:0|[1-9][0-9]{0,3})$/.test(raw)) {
    return DEFAULT_S2_BACKGROUND_SHARE;
  }
  return Math.min(Number(raw), MAX_S2_BACKGROUND_SHARE);
}

export interface Reservation {
  id: string;
  lane: PacerLane;
  runId: string;
  notBefore: number;
  expiresAt: number;
  /** background slot granted under the quick-active S2 share. */
  shared: boolean;
  committedAt?: number;
  /** First egress `consume` (#758): the one request this slot let out. */
  consumedAt?: number;
}

export interface Tombstone {
  id: string;
  reason: "preempted" | "cancelled";
  until: number;
}

export interface PacerResourceState {
  /** Latest time that counts as a send outside `reservations` (expired
   * slots, commits). 0 = none yet. */
  anchor: number;
  reservations: Reservation[];
  tombstones: Tombstone[];
  quickActiveUntil: number;
  quickSlotsSinceBackground: number;
}

export function emptyResourceState(): PacerResourceState {
  return {
    anchor: 0,
    reservations: [],
    tombstones: [],
    quickActiveUntil: 0,
    quickSlotsSinceBackground: 0,
  };
}

export interface PacerResult {
  status: number;
  body: Record<string, unknown>;
}

const RUN_ID = /^[A-Za-z0-9._:/-]{1,128}$/;
const RESERVATION_ID = /^(s2|arxiv)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ReserveRequest {
  resource: PacerResource;
  lane: PacerLane;
  runId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseReserveRequest(value: unknown): ReserveRequest | null {
  if (!isRecord(value)) return null;
  const { resource, lane, runId } = value;
  if (!PACER_RESOURCES.includes(resource as PacerResource)) return null;
  if (!PACER_LANES.includes(lane as PacerLane)) return null;
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return null;
  return { resource: resource as PacerResource, lane: lane as PacerLane, runId };
}

/** `{reservationId}` of cancel/commit; the resource is the id's prefix. */
export function parseReservationRef(
  value: unknown,
): { reservationId: string; resource: PacerResource } | null {
  if (!isRecord(value) || typeof value.reservationId !== "string") return null;
  const match = RESERVATION_ID.exec(value.reservationId);
  if (!match) return null;
  return { reservationId: value.reservationId, resource: match[1] as PacerResource };
}

/** `{reservationId, consume?}` of commit (#758): `consume: true` is the
 * egress intercept's single-use claim; any other value (or none) is the
 * stage 1 idempotent commit, so existing clients are unchanged. */
export function parseCommitRequest(
  value: unknown,
): { reservationId: string; resource: PacerResource; consume: boolean } | null {
  const ref = parseReservationRef(value);
  if (!ref) return null;
  return { ...ref, consume: (value as Record<string, unknown>).consume === true };
}

/** Drops expired reservations (folding them into the anchor: unused =
 * sent) and old tombstones. */
export function prune(state: PacerResourceState, now: number): void {
  const live: Reservation[] = [];
  for (const r of state.reservations) {
    if (r.expiresAt <= now) {
      state.anchor = Math.max(state.anchor, r.notBefore, r.committedAt ?? 0);
    } else {
      live.push(r);
    }
  }
  state.reservations = live;
  state.tombstones = state.tombstones.filter((t) => t.until > now);
}

function addTombstone(state: PacerResourceState, tomb: Tombstone, config: PacerConfig): void {
  state.tombstones.push(tomb);
  const excess = state.tombstones.length - Math.max(0, config.maxTombstones);
  if (excess > 0) state.tombstones.splice(0, excess);
}

function nextSlot(state: PacerResourceState, interval: number, now: number): number {
  let tail = state.anchor;
  for (const r of state.reservations) tail = Math.max(tail, r.notBefore, r.committedAt ?? 0);
  return tail === 0 ? now : Math.max(now, tail + interval);
}

function granted(r: Reservation, interval: number, now: number): PacerResult {
  return {
    status: 200,
    body: {
      ok: true,
      reservationId: r.id,
      notBefore: r.notBefore,
      waitMs: Math.max(0, r.notBefore - now),
      expiresAt: r.expiresAt,
      intervalMs: interval,
    },
  };
}

function refused(error: string, retryAfterMs: number): PacerResult {
  return { status: 429, body: { ok: false, error, retryAfterMs: Math.max(1, retryAfterMs) } };
}

export function reserve(
  state: PacerResourceState,
  request: ReserveRequest,
  now: number,
  newId: () => string,
  config: PacerConfig = DEFAULT_PACER_CONFIG,
): PacerResult {
  prune(state, now);
  const { resource, lane, runId } = request;
  const interval = config.intervalMs[resource];
  if (state.reservations.length >= config.maxLive) {
    return refused("queue_full", interval);
  }
  const make = (notBefore: number, shared: boolean): Reservation => ({
    id: `${resource}_${newId()}`,
    lane,
    runId,
    notBefore,
    expiresAt: notBefore + config.ttlMs,
    shared,
  });

  if (lane === "quick") {
    let slot = nextSlot(state, interval, now);
    // At most one pending background reservation exists (see below).
    const victim = state.reservations.find(
      (r) => r.lane === "background" && r.notBefore > now && !r.shared && r.notBefore < slot,
    );
    if (victim) {
      state.reservations = state.reservations.filter((r) => r !== victim);
      addTombstone(
        state,
        { id: victim.id, reason: "preempted", until: now + config.tombstoneMs },
        config,
      );
      slot = victim.notBefore;
    }
    const r = make(slot, false);
    state.reservations.push(r);
    state.quickSlotsSinceBackground += 1;
    state.quickActiveUntil = Math.max(
      state.quickActiveUntil,
      slot + config.quickActiveMs[resource],
    );
    return granted(r, interval, now);
  }

  const pending = state.reservations.find((r) => r.lane === "background" && r.notBefore > now);
  if (pending) return refused("background_busy", pending.notBefore - now);
  let shared = false;
  if (state.quickActiveUntil > now) {
    const share = resource === "arxiv" ? 0 : config.s2BackgroundShare;
    if (share === 0) return refused("background_blocked", state.quickActiveUntil - now);
    if (state.quickSlotsSinceBackground < share - 1) {
      return refused("background_share", interval);
    }
    shared = true;
  }
  const r = make(nextSlot(state, interval, now), shared);
  state.reservations.push(r);
  state.quickSlotsSinceBackground = 0;
  return granted(r, interval, now);
}

function invalid(state: PacerResourceState, id: string): PacerResult {
  const tomb = state.tombstones.find((t) => t.id === id);
  if (tomb) return { status: 409, body: { ok: false, error: tomb.reason } };
  return { status: 404, body: { ok: false, error: "unknown_or_expired" } };
}

/** Gives a slot back before its notBefore. After notBefore it counts as
 * sent and cannot be returned. */
export function cancel(
  state: PacerResourceState,
  id: string,
  now: number,
  config: PacerConfig = DEFAULT_PACER_CONFIG,
): PacerResult {
  prune(state, now);
  const r = state.reservations.find((x) => x.id === id);
  if (!r) return invalid(state, id);
  if (r.notBefore <= now) return { status: 409, body: { ok: false, error: "already_started" } };
  state.reservations = state.reservations.filter((x) => x !== r);
  addTombstone(state, { id, reason: "cancelled", until: now + config.tombstoneMs }, config);
  return { status: 200, body: { ok: true } };
}

/** The background claim (see the header): at/after notBefore, 200 = the
 * slot is the caller's and it may send now; 409 preempted / too_early or
 * 404 = do not send, reserve again. Later slots are counted from the claim
 * time (never from an earlier time). quick callers skip it.
 *
 * Single use (#758 PR4 must-fix): the 200 body carries `firstClaim`.
 *  - plain commit (`consume` unset; the stage 1 pipeline client): stays
 *    idempotent — a repeat answers 200 with `firstClaim: false`, so a
 *    client that already claimed is never told to reserve again. Clients
 *    that do not read the field see the old `{ ok: true }` contract.
 *  - `consume: true` (the egress intercept, one per forwarded request):
 *    `firstClaim` is true only for the first consume of the reservation,
 *    whether or not the client committed it itself before. The egress
 *    forwards only on `firstClaim === true`, so one reservation lets
 *    exactly one request out. A consume also claims the slot (anchor). */
export function commit(
  state: PacerResourceState,
  id: string,
  now: number,
  options: { consume?: boolean } = {},
): PacerResult {
  prune(state, now);
  const r = state.reservations.find((x) => x.id === id);
  if (!r) return invalid(state, id);
  if (now < r.notBefore) return { status: 409, body: { ok: false, error: "too_early" } };
  const firstCommit = r.committedAt === undefined;
  if (firstCommit) {
    r.committedAt = now;
    state.anchor = Math.max(state.anchor, now);
  }
  if (options.consume === true) {
    const firstConsume = r.consumedAt === undefined;
    if (firstConsume) r.consumedAt = now;
    return { status: 200, body: { ok: true, firstClaim: firstConsume } };
  }
  return { status: 200, body: { ok: true, firstClaim: firstCommit } };
}
