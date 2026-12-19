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
// each interval is the minimum send gap PLUS that grace (PR2b, #742
// review): interval − grace ≥ PACER_MIN_GAP_MS (the provider limit plus a
// margin for the runners' differing one-way delays to the provider):
// arXiv 16.5 s − 1 s = 15.5 s ≥ ARXIV_CRAWL_DELAY_MS (robots.txt
// Crawl-delay 15 s, apps/pipeline/src/lineage/theme/arxivPacer.ts) + 500 ms;
// S2 1600 ms − 300 ms = 1300 ms ≥ the 1 request/s key limit + 300 ms
// (#768 review: a cold TLS connection, see below).
// The S2 limit is per key and every PaperPilot caller uses the same key,
// so one global S2 queue is the per-key spacing.
//
// #766 (the stage 1 measurement's livelock): the S2 grace was 150 ms with a
// 1250 ms interval, but the reserve round trip from GitHub runners alone is
// p50 140 / max 296 ms, so quick slots were often late and every committed
// background slot (reserve + commit ≈ 280 ms) was. Now:
//  - S2 grace 300 ms / interval 1400 ms (#768: 1600 ms; the run's own S2
//    pacer keeps 1250 ms, so with the Pacer off nothing changes).
//  - commit answers `sendWithinMs`: how long after the claim the caller may
//    still send. The claim time is the anchor of every later reservation,
//    so lateness of a committed slot is measured from before the commit
//    request, not from before the reserve: the caller sends only while
//    (time since it sent the commit) ≤ sendWithinMs, and
//      sendWithinMs = min(nb of every live slot after this one,
//                         this slot's tail + interval) − minGap − now,
//    so its send lands ≥ minGap before the next slot's notBefore.
//  - an unclaimed background slot (granted ahead of time, so its holder will
//    commit) stays the background lane's until its claim arrives (others
//    get `background_busy`, at most until it expires), and slots reserved
//    meanwhile count from its notBefore + PACER_CLAIM_ALLOWANCE_MS (S2) or
//    from now, whichever is later — so the claim, one round trip after
//    notBefore, keeps a send window of about interval − min gap.
//  - background runs are served first refused, first served
//    (`background_turn`), so two background runs cannot starve each other.
//  - `span` (reserve, optional, 1–4): a slot that keeps the next span − 1
//    slots empty. A client that keeps missing the grace (a slow runner)
//    asks for span 2 instead of leaving the Pacer: it may be up to
//    (span − 1) × interval later and the spacing still holds. Old clients
//    never send it (span 1, the old behaviour).
//    #768 review (L3): S2 only —
//    an arXiv request is clamped to span 1 (PACER_MAX_SPAN_BY_RESOURCE), so
//    no arXiv slot ever reaches further than its notBefore and a quick arXiv
//    wait stays ≤ one interval (a widened background arXiv slot could have
//    kept quick waiting up to 4 × 16.5 s = 66 s).
//
// #768 review (S2 min gap vs a cold connection): the gap the Pacer keeps is
// the gap between two SENDS; S2 counts arrivals. A runner whose connection
// to S2 went idle (undici closes idle sockets after 4 s; a background run
// often waits longer than that for its turn) pays DNS + TCP + TLS 1.3
// (≈ 2 extra round trips to S2, ≤ ~200 ms from GitHub's US runners) on its
// next send, so its request arrives later than a warm runner's would — and
// the gap to the NEXT run's (warm) send shrinks by that much. Keep-alive
// cannot be guaranteed across those idle waits, so the min gap is widened
// instead: S2 1300 ms = 1 req/s + 300 ms (cold handshake ~200 ms + one-way
// jitter ~100 ms), interval 1600 ms (grace 300 ms unchanged).

// #769 (old-client guard, before the Pacer is re-enabled): the client
// sends the protocol version `v` on every call; a reserve without
// `v >= PACER_PROTOCOL_VERSION` is refused with 429 `client_outdated`
// (retryAfterMs 10 min) before the ledger is touched — no slot, no place
// in the background queue, no state written. A re-run of a workflow run
// started before this change checks out its OLD SHA, and that client
// (#742 PR2b … #768) treats every 429 as Pacer pressure: it waits and
// asks again, never leaves the Pacer and never sends (verified in the
// pacerClient.ts history; design 56 §4.1). A 400 would have been wrong:
// those clients fall back to their own pacer on any other non-200 answer.
// commit/cancel do not require `v` (an old client never gets a slot, and
// the egress intercept's consume, #758, calls the DO directly).

export const PACER_RESOURCES = ["s2", "arxiv"] as const;
export type PacerResource = (typeof PACER_RESOURCES)[number];
export const PACER_LANES = ["quick", "background"] as const;
export type PacerLane = (typeof PACER_LANES)[number];

export const PACER_INTERVAL_MS: Readonly<Record<PacerResource, number>> = {
  s2: 1600,
  arxiv: 16_500,
};
/** #766: the smallest gap between two sends of a resource, on the DO's
 * clock, that the Pacer guarantees: the provider limit (S2 key 1 req/s,
 * arXiv Crawl-delay 15 s) plus a margin for the runners' one-way delays to
 * the provider. interval − client grace ≥ this (pinned by the tests). */
export const PACER_MIN_GAP_MS: Readonly<Record<PacerResource, number>> = {
  s2: 1300,
  arxiv: 15_500,
};
/** #766: the widest slot a client may ask for (`span`). */
export const PACER_MAX_SPAN = 4;
/** #768 review (L3): the widest slot granted per resource. arXiv is never
 * widened (a request for more is granted span 1 and echoes it), so a quick
 * arXiv wait stays ≤ one interval. */
export const PACER_MAX_SPAN_BY_RESOURCE: Readonly<Record<PacerResource, number>> = {
  s2: PACER_MAX_SPAN,
  arxiv: 1,
};
/** #766: a slot reserved while a background slot is not claimed yet counts
 * from that slot's notBefore + this, so the claim (one round trip after
 * notBefore) keeps a send window of about interval − min gap. S2 only: the
 * arXiv window (16.5 − 15.5 s) is far wider than a round trip, and a quick
 * arXiv wait stays ≤ one interval. */
export const PACER_CLAIM_ALLOWANCE_MS: Readonly<Record<PacerResource, number>> = {
  s2: 200,
  arxiv: 0,
};
/** #766: retryAfterMs of a background reserve while another background
 * slot is due but not claimed yet (its claim is one round trip away). */
export const PACER_CLAIM_POLL_MS = 200;
/** #766: a refused background run counts as waiting until its retryAfter
 * plus this (then it went away). */
export const PACER_WAITER_SLACK_MS = 2_000;
/** #766: waiting background runs remembered per resource (bounded state). */
export const PACER_MAX_WAITERS = 16;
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
  /** #766: see PACER_MIN_GAP_MS. */
  minGapMs: Readonly<Record<PacerResource, number>>;
  ttlMs: number;
  quickActiveMs: Readonly<Record<PacerResource, number>>;
  maxLive: number;
  tombstoneMs: number;
  maxTombstones: number;
  /** S2 background gets at most 1 of every N slots while quick is active;
   * 0 = blocked, 1 = no limit. */
  s2BackgroundShare: number;
  /** #766: see PACER_MAX_WAITERS. */
  maxWaiters: number;
  /** #766: see PACER_CLAIM_ALLOWANCE_MS. */
  claimAllowanceMs: Readonly<Record<PacerResource, number>>;
}

export const DEFAULT_PACER_CONFIG: PacerConfig = {
  intervalMs: PACER_INTERVAL_MS,
  minGapMs: PACER_MIN_GAP_MS,
  ttlMs: PACER_RESERVATION_TTL_MS,
  quickActiveMs: PACER_QUICK_ACTIVE_MS,
  maxLive: PACER_MAX_LIVE,
  tombstoneMs: PACER_TOMBSTONE_MS,
  maxTombstones: PACER_MAX_TOMBSTONES,
  s2BackgroundShare: DEFAULT_S2_BACKGROUND_SHARE,
  maxWaiters: PACER_MAX_WAITERS,
  claimAllowanceMs: PACER_CLAIM_ALLOWANCE_MS,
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
  /** #766: this slot keeps the next span − 1 slots empty (absent = 1). */
  span?: number;
  /** #766: a background slot granted ahead of time: its holder claims it
   * with commit (at or after notBefore) before sending. */
  needsClaim?: boolean;
  /** First egress `consume` (#758): the one request this slot let out. */
  consumedAt?: number;
}

export interface Tombstone {
  id: string;
  reason: "preempted" | "cancelled";
  until: number;
}

/** #766: a background run that was refused and will come back. */
export interface BackgroundWaiter {
  runId: string;
  /** When it was first refused (its place in the queue). */
  since: number;
  /** Its retry time + PACER_WAITER_SLACK_MS; gone after that. */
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
  /** #766: background runs waiting for a slot, first refused first served
   * (absent in states stored before #766). */
  backgroundWaiters?: BackgroundWaiter[];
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
  /** #766: optional wide slot (1–PACER_MAX_SPAN); absent = 1. */
  span?: number;
  /** #769: the client's protocol version; absent = a pre-#769 client. */
  v?: number;
}

/** #769: the protocol version a client must send (`v`) to get a slot. */
export const PACER_PROTOCOL_VERSION = 2;
/** #769: retryAfterMs of `client_outdated` (bounds an old client's polls:
 * one reserve per 10 min until its step times out). */
export const PACER_CLIENT_OUTDATED_RETRY_MS = 600_000;
const MAX_PROTOCOL_VERSION = 1000;

/** #769: the refusal for a client older than {@link PACER_PROTOCOL_VERSION}
 * (see the header), or null for a current one. Pure; the DO answers it
 * before {@link reserve} runs, so the ledger state is untouched. */
export function outdatedClientRefusal(request: ReserveRequest): PacerResult | null {
  if ((request.v ?? 0) >= PACER_PROTOCOL_VERSION) return null;
  return refused("client_outdated", PACER_CLIENT_OUTDATED_RETRY_MS);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseReserveRequest(value: unknown): ReserveRequest | null {
  if (!isRecord(value)) return null;
  const { resource, lane, runId, span, v } = value;
  if (!PACER_RESOURCES.includes(resource as PacerResource)) return null;
  if (!PACER_LANES.includes(lane as PacerLane)) return null;
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return null;
  const parsed: ReserveRequest = {
    resource: resource as PacerResource,
    lane: lane as PacerLane,
    runId,
  };
  // #769: absent = an old client (refused by outdatedClientRefusal, never
  // here: a 400 would make it fall back to its own pacer).
  if (v !== undefined) {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_PROTOCOL_VERSION) {
      return null;
    }
    parsed.v = v;
  }
  if (span === undefined || span === 1) return parsed;
  if (typeof span !== "number" || !Number.isInteger(span) || span < 1 || span > PACER_MAX_SPAN) {
    return null;
  }
  return { ...parsed, span };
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
export function prune(state: PacerResourceState, now: number, interval = 0): void {
  const live: Reservation[] = [];
  for (const r of state.reservations) {
    if (r.expiresAt <= now) {
      state.anchor = Math.max(
        state.anchor,
        tailOf(r, interval),
        r.committedAt ?? 0,
        r.consumedAt ?? 0,
      );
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

/** #766: the last moment a slot occupies: notBefore, plus the empty slots
 * a wide (`span` > 1) reservation keeps behind it. */
function tailOf(r: Reservation, interval: number): number {
  return r.notBefore + Math.max(0, (r.span ?? 1) - 1) * interval;
}

/** #766: a due background slot whose claim has not arrived yet — the claim
 * (if any) will come at `now` or later. */
function awaitingClaim(r: Reservation, now: number): boolean {
  return r.needsClaim === true && r.committedAt === undefined && r.notBefore <= now;
}

function nextSlot(
  state: PacerResourceState,
  interval: number,
  now: number,
  claimAllowance = 0,
): number {
  let tail = state.anchor;
  for (const r of state.reservations) {
    tail = Math.max(tail, tailOf(r, interval), r.committedAt ?? 0);
    if (r.needsClaim === true && r.committedAt === undefined) {
      // #766: an unclaimed background slot: its claim comes one round trip
      // after notBefore (and never before now), and its send window is
      // counted from the claim — so do not hand out a slot that would cut
      // that window.
      const extra = tailOf(r, interval) - r.notBefore;
      tail = Math.max(tail, r.notBefore + claimAllowance + extra);
      if (awaitingClaim(r, now)) tail = Math.max(tail, now + extra);
    }
  }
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
      // #766: echoed so a client knows the wide slot was honoured (an
      // older Pacer omits it: the client then assumes span 1).
      span: r.span ?? 1,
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
  const { resource, lane, runId } = request;
  const interval = config.intervalMs[resource];
  prune(state, now, interval);
  // #768 (L3): arXiv slots are never wide (see PACER_MAX_SPAN_BY_RESOURCE).
  const span = Math.min(request.span ?? 1, PACER_MAX_SPAN_BY_RESOURCE[resource]);
  if (state.reservations.length >= config.maxLive) {
    return refused("queue_full", interval);
  }
  const make = (notBefore: number, shared: boolean): Reservation => ({
    id: `${resource}_${newId()}`,
    lane,
    runId,
    notBefore,
    // A wide slot stays claimable until its own tail (+ ttl).
    expiresAt: notBefore + (span - 1) * interval + config.ttlMs,
    shared,
    ...(span > 1 ? { span } : {}),
  });

  const allowance = config.claimAllowanceMs[resource];
  if (lane === "quick") {
    let slot = nextSlot(state, interval, now, allowance);
    // At most one pending background reservation exists (see below). A
    // wide quick slot (#766) never preempts: the victim's place is only one
    // interval wide.
    const victim =
      span > 1
        ? undefined
        : state.reservations.find(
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

  // #766: background runs are served first refused, first served, so no
  // run starves another (the measured livelock had two background runs
  // racing for the same slots).
  const waiters = (state.backgroundWaiters ?? []).filter((w) => w.until > now);
  state.backgroundWaiters = waiters;
  const wait = (error: string, retryAfterMs: number): PacerResult => {
    const retry = Math.max(1, retryAfterMs);
    const mine = waiters.find((w) => w.runId === runId);
    if (mine) {
      mine.until = now + retry + PACER_WAITER_SLACK_MS;
    } else {
      // #768 review: a full queue drops the NEWCOMER (it is refused anyway
      // and keeps retrying; it gets a place once one frees up) — never the
      // head, which has waited longest and would lose its turn.
      if (waiters.length < config.maxWaiters) {
        waiters.push({ runId, since: now, until: now + retry + PACER_WAITER_SLACK_MS });
      }
    }
    return refused(error, retry);
  };
  // #768: the runs refused before this one (first refused, first served).
  // Each needs a slot (≥ one interval apart) before this one can get one,
  // so this one need not come back sooner than that (Worker requests).
  const mineNow = waiters.find((w) => w.runId === runId);
  const queuedAhead = waiters.filter(
    (w) => w.runId !== runId && w.since < (mineNow?.since ?? now + 1),
  ).length;
  const pending = state.reservations.find((r) => r.lane === "background" && r.notBefore > now);
  if (pending) {
    return wait("background_busy", pending.notBefore - now + queuedAhead * interval);
  }
  // #766: a due background slot is still the lane's until its claim arrives
  // (one round trip; at most its ttl if the holder went away), so the next
  // background slot counts from the claim and the holder keeps its whole
  // send window (interval − min gap) instead of losing it to a slot handed
  // out one round trip too early.
  if (state.reservations.some((r) => r.lane === "background" && awaitingClaim(r, now))) {
    return wait("background_busy", PACER_CLAIM_POLL_MS + queuedAhead * interval);
  }
  let shared = false;
  if (state.quickActiveUntil > now) {
    const share = resource === "arxiv" ? 0 : config.s2BackgroundShare;
    if (share === 0) return wait("background_blocked", state.quickActiveUntil - now);
    if (state.quickSlotsSinceBackground < share - 1) {
      return wait("background_share", interval);
    }
    shared = true;
  }
  const mine = waiters.find((w) => w.runId === runId);
  const aheadAll = waiters
    .filter((w) => w.runId !== runId && w.since < (mine?.since ?? now))
    .sort((a, b) => a.since - b.since);
  const ahead = aheadAll[0];
  if (ahead) {
    // Its turn: it comes back by its retry time (until − slack). #768: a
    // run k places back cannot be served before the k − 1 runs between it
    // and the head got their slots (≥ one interval each), so it need not
    // poll sooner (bounds the Worker requests of ≥ 3 background runs).
    return wait(
      "background_turn",
      Math.max(
        PACER_CLAIM_POLL_MS,
        ahead.until - PACER_WAITER_SLACK_MS - now + 50,
        (aheadAll.length - 1) * interval,
      ),
    );
  }
  state.backgroundWaiters = waiters.filter((w) => w.runId !== runId);
  const slot = nextSlot(state, interval, now, allowance);
  const r = { ...make(slot, shared), ...(slot > now ? { needsClaim: true } : {}) };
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
  prune(state, now, config.intervalMs[resourceOf(id)]);
  const r = state.reservations.find((x) => x.id === id);
  if (!r) return invalid(state, id);
  if (r.notBefore <= now) return { status: 409, body: { ok: false, error: "already_started" } };
  state.reservations = state.reservations.filter((x) => x !== r);
  addTombstone(state, { id, reason: "cancelled", until: now + config.tombstoneMs }, config);
  return { status: 200, body: { ok: true } };
}

function resourceOf(id: string): PacerResource {
  return id.startsWith("arxiv_") ? "arxiv" : "s2";
}

/** #766: how long after `now` the holder of committed slot `r` may still
 * send so that its send lands at least minGap before the next slot's
 * notBefore: every live slot after it, and every slot reserved later
 * (≥ max(r's tail, claim time) + interval, see nextSlot). Can be negative
 * (then the caller must not send). */
export function sendWithinMs(
  state: PacerResourceState,
  r: Reservation,
  now: number,
  interval: number,
  minGap: number,
): number {
  // This slot's own latest claim (a plain commit, or the egress consume).
  const claim = Math.max(r.committedAt ?? now, r.consumedAt ?? 0);
  let next = Math.max(tailOf(r, interval), claim) + interval;
  for (const o of state.reservations) {
    if (o !== r && o.notBefore > r.notBefore) next = Math.min(next, o.notBefore);
  }
  // A send counted after this slot's claim (another slot's commit or an
  // expired slot folded into the anchor) bounds it too.
  if (state.anchor > claim) next = Math.min(next, state.anchor);
  return next - minGap - now;
}

/** The background claim (see the header): at/after notBefore, 200 = the
 * slot is the caller's and it may send within `sendWithinMs` (#766) of this
 * answer — measured by the caller from before its commit request; 409
 * preempted / too_early or 404 = do not send, reserve again. Later slots
 * are counted from the claim time (never from an earlier time). quick
 * callers skip it.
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
 *    exactly one request out. A consume also claims the slot: the first
 *    commit of either kind sets `committedAt` (so it is the claim of a
 *    `needsClaim` slot, #766), and the first consume also moves the anchor
 *    to its time (#766 review): the egress forwards right after it, so
 *    that is the real send time; later reservations count from it, which
 *    only widens the spacing. Every 200 carries `sendWithinMs` (for a
 *    consume: how long the egress may still take to forward; PR4 should
 *    refuse when it is negative). */
export function commit(
  state: PacerResourceState,
  id: string,
  now: number,
  config: PacerConfig = DEFAULT_PACER_CONFIG,
  options: { consume?: boolean } = {},
): PacerResult {
  const resource = resourceOf(id);
  const interval = config.intervalMs[resource];
  prune(state, now, interval);
  const r = state.reservations.find((x) => x.id === id);
  if (!r) return invalid(state, id);
  if (now < r.notBefore) return { status: 409, body: { ok: false, error: "too_early" } };
  const firstCommit = r.committedAt === undefined;
  if (firstCommit) {
    r.committedAt = now;
    state.anchor = Math.max(state.anchor, now);
  }
  let firstClaim = firstCommit;
  if (options.consume === true) {
    firstClaim = r.consumedAt === undefined;
    if (firstClaim) {
      r.consumedAt = now;
      state.anchor = Math.max(state.anchor, now);
    }
  }
  return {
    status: 200,
    body: {
      ok: true,
      firstClaim,
      sendWithinMs: Math.round(sendWithinMs(state, r, now, interval, config.minGapMs[resource])),
    },
  };
}
