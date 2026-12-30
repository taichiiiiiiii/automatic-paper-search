// In-flight dedup for POST /api/themes (request-flow integration test,
// 2026-10). Before this, two requests for the same NEW theme (a second tab,
// a reload during the 5-15 min generation, two visitors) each dispatched
// theme-on-demand.yml: the manifest only learns the slug once the first
// run has published, so the "exists" check cannot catch it. Every extra
// dispatch burns Actions minutes / API budget and races the promoter.
//
// The ledger records `inflight:<slug>` -> {request_id, expiresAt} for
// INFLIGHT_TTL_MS after a successful claim. A later request for the same
// slug inside that window gets the first request's id back (status
// "queued", `deduplicated: true`) so the browser follows the run already
// in progress, with no dispatch and no quota charge. A failed dispatch
// releases the claim so a retry can dispatch again. Lives in the same
// single QuotaCounter Durable Object as the quota buckets (one instance =
// exact, race-free claims), swept by the same alarm.

// #1108 (design 57 §19.9.4): the same rows also hold the requests the
// Cloudflare route builds (src/lib/route-ledger.ts). An OPEN row of that kind
// (`isOpenRow`) carries no expiry: neither `liveRow` nor the sweep may drop
// it. A row without `route` is a GitHub request, exactly as before.

import { isRequestId } from "./request-id.js";
import { THEME_INPUT_PATTERN } from "./slug.js";

export const INFLIGHT_KEY_PREFIX = "inflight:";
/** `request:<request_id>` -> slug, for rows the route ledger wrote. Written
 * and removed in the same transaction as the row. */
export const REQUEST_INDEX_PREFIX = "request:";

// theme-on-demand.yml's generate job has timeout-minutes: 40 (R2-43: a
// popular field took ~17 min to build, ~32 min end to end); the promote and
// release jobs follow. 50 minutes covers a normal run plus queueing; after
// that a retry is allowed even if the run silently died.
export const INFLIGHT_TTL_MS = 50 * 60 * 1000;

export interface InflightStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  /** The Durable Object always has it; a plain test Map may not. */
  transaction?<T>(fn: (txn: InflightTxn) => Promise<T>): Promise<T>;
}

export type InflightTxn = Pick<InflightStorage, "get" | "put" | "delete">;

interface InflightEntry {
  request_id: string;
  expiresAt: number;
}

/** Phases in which the Cloudflare route still has work to do. */
export const CLOUDFLARE_OPEN_PHASES = [
  "accepted",
  "building",
  "verified",
  "applying",
  "committed",
] as const;
export type CloudflareOpenPhase = (typeof CLOUDFLARE_OPEN_PHASES)[number];

/** What every open row has (more fields: src/lib/route-ledger.ts). */
export interface OpenRow {
  request_id: string;
  route: "cloudflare" | "github";
  phase: CloudflareOpenPhase | "github";
  dispatch?: "pending";
  theme: string;
  hold: boolean;
  /** Raised by a takeover, so the previous owner's writes stop matching. */
  epoch: number;
  accepted_at: number;
  heartbeat_at: number;
  stuck?: { reason: string; at: number };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isTime = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * A complete row that must stay until someone finishes it: a Cloudflare row
 * in an open phase, or a hand-off whose GitHub run is not started yet. Any
 * other shape falls back to the expiry rule (no expiry = deleted).
 */
export function isOpenRow(value: unknown): value is OpenRow {
  if (!isRecord(value) || value.expiresAt !== undefined) return false;
  const open =
    value.route === "cloudflare"
      ? CLOUDFLARE_OPEN_PHASES.includes(value.phase as CloudflareOpenPhase) &&
        value.dispatch === undefined
      : value.route === "github" && value.phase === "github" && value.dispatch === "pending";
  const stuck = value.stuck;
  return (
    open &&
    isRequestId(value.request_id) &&
    typeof value.theme === "string" &&
    THEME_INPUT_PATTERN.test(value.theme) &&
    typeof value.hold === "boolean" &&
    Number.isSafeInteger(value.epoch) &&
    (value.epoch as number) >= 1 &&
    isTime(value.accepted_at) &&
    isTime(value.heartbeat_at) &&
    (stuck === undefined ||
      (isRecord(stuck) && typeof stuck.reason === "string" && isTime(stuck.at)))
  );
}

/** Ended without a theme: the slug may be requested again at once, while the
 * row itself stays until its expiry so the status can still be read. */
const RELEASED_PHASES: readonly unknown[] = ["failed", "closed"];

/** The row if it still holds its slug at `nowMs`, else null. */
export function liveRow(value: unknown, nowMs: number): { request_id: string } | null {
  if (isOpenRow(value)) return value;
  const entry = value as (InflightEntry & { phase?: unknown }) | null | undefined;
  if (!entry || typeof entry.expiresAt !== "number" || entry.expiresAt <= nowMs) return null;
  if (RELEASED_PHASES.includes(entry.phase)) return null;
  return typeof entry.request_id === "string" ? entry : null;
}

/** Deletes the index entry pointing at a row that ends or is overwritten.
 * Call in the row's transaction. A row of today's shape has none. */
export async function dropIndex(txn: InflightTxn, slug: string, row: unknown): Promise<void> {
  const requestId = (row as { request_id?: unknown } | null | undefined)?.request_id;
  if (typeof requestId === "string") {
    const indexKey = `${REQUEST_INDEX_PREFIX}${requestId}`;
    if ((await txn.get(indexKey)) === slug) await txn.delete(indexKey);
  }
}

/** Deletes a row together with its index entry. Call in a transaction. */
export async function dropRow(txn: InflightTxn, slug: string, row: unknown): Promise<void> {
  await dropIndex(txn, slug, row);
  await txn.delete(`${INFLIGHT_KEY_PREFIX}${slug}`);
}

function inTransaction<T>(
  storage: InflightStorage,
  fn: (txn: InflightTxn) => Promise<T>,
): Promise<T> {
  return storage.transaction ? storage.transaction(fn) : fn(storage);
}

export type ClaimResult = { claimed: true } | { claimed: false; requestId: string };

export class InflightLedger {
  constructor(
    private readonly storage: InflightStorage,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** The request id of a live in-flight run for `slug`, or null. */
  async peek(slug: string): Promise<string | null> {
    const row = await this.storage.get(`${INFLIGHT_KEY_PREFIX}${slug}`);
    return liveRow(row, this.now())?.request_id ?? null;
  }

  /** Claims `slug` for `requestId` unless a live claim exists (then
   * returns that claim's id). Atomic inside the Durable Object. */
  async claim(slug: string, requestId: string): Promise<ClaimResult> {
    const key = `${INFLIGHT_KEY_PREFIX}${slug}`;
    return inTransaction<ClaimResult>(this.storage, async (txn) => {
      const old = await txn.get(key);
      const existing = liveRow(old, this.now());
      if (existing) return { claimed: false, requestId: existing.request_id };
      if (old !== undefined) await dropIndex(txn, slug, old);
      await txn.put(key, { request_id: requestId, expiresAt: this.now() + INFLIGHT_TTL_MS });
      return { claimed: true };
    });
  }

  /** Drops the claim, but only if it still belongs to `requestId`. An open
   * row is never dropped here: it ends only through the route ledger. */
  async release(slug: string, requestId: string): Promise<void> {
    await inTransaction(this.storage, async (txn) => {
      const row = await txn.get<InflightEntry>(`${INFLIGHT_KEY_PREFIX}${slug}`);
      if (row && row.request_id === requestId && !isOpenRow(row)) await dropRow(txn, slug, row);
    });
  }
}

/** What the route handler depends on (Durable Object stub in production,
 * an InflightLedger over a Map in tests). */
export interface InflightBackend {
  peek(slug: string): Promise<string | null>;
  claim(slug: string, requestId: string): Promise<ClaimResult>;
  release(slug: string, requestId: string): Promise<void>;
}
