import { batch, type Db, first, q, rows } from "./db.js";
import { newId, newRequestId } from "./ids.js";
import { MAX_LINEAGES_PER_USER, USER_MONTH_ATTEMPTS_MAX, USER_MONTH_MAX } from "./limits.js";
import { monthOf, nextMonthStart, SETTLED_AT } from "./time.js";

/** Suspended under any of the person's sign-in methods. */
const SUSPENDED = `EXISTS (SELECT 1 FROM blocks b
  JOIN identities i ON i.provider = b.provider AND i.subject_hash = b.subject_hash
  WHERE i.user_id = :userId AND b.suspended_at IS NOT NULL)`;

/** The person's own limit, or the default of everybody. */
const MONTH_LIMIT = `COALESCE((SELECT min(b.month_limit) FROM blocks b
  JOIN identities i ON i.provider = b.provider AND i.subject_hash = b.subject_hash
  WHERE i.user_id = :userId),
  (SELECT default_user_limit FROM settings WHERE only_row = 1))`;

/** The person's requests of this month, by hash: leaving and returning keeps them. */
const monthCount = (only = "") => `(SELECT count(*) FROM charges c
  JOIN identities i ON i.provider = c.provider AND i.subject_hash = c.subject_hash
  WHERE i.user_id = :userId AND c.month = :month AND c.kind = 'build' ${only})`;
/** New lineages counted this month. */
const MONTH_USED = monthCount("AND c.state IN ('held', 'spent')");
/** In any state: also those whose count came back. */
const MONTH_ATTEMPTS = monthCount();

const OPEN_REQUEST = `EXISTS (SELECT 1 FROM requests
  WHERE user_id = :userId AND state IN ('waiting', 'building'))`;

const OWNED = "(SELECT count(*) FROM lineages WHERE user_id = :userId)";

/** The person's lineage of this theme, which a rebuild keeps. */
const THEIR_LINEAGE = `(SELECT l.id FROM lineages l JOIN results r ON r.id = l.result_id
  WHERE l.user_id = :userId AND r.theme_key = :themeKey
  ORDER BY l.created_at DESC, l.id LIMIT 1)`;

const HAS_THEME = `EXISTS (SELECT 1 FROM lineages l JOIN results r ON r.id = l.result_id
  WHERE l.user_id = :userId AND r.theme_key = :themeKey)`;

export type Refusal =
  | "unknown_user"
  | "suspended"
  | "closed"
  | "open_request"
  | "already_have"
  | "lineages_full"
  | "user_month_limit"
  /** Too many requests this month, cancelled and refused ones included. */
  | "user_month_attempts"
  /** Anything unreadable, or a stored limit above its maximum. */
  | "unavailable";

export type CreateRequestResult =
  /**
   * `lineageId` is the page's address from now until the lineage is deleted.
   * `requestId` is for the ledger and the generation side only: it stays in
   * `charges` with the person's hash, so the two must never be stored, logged
   * or sent out together.
   */
  | { status: "created"; requestId: string; lineageId: string }
  | { status: "refused"; reason: Refusal; opensAt?: number };

const TITLE = /^[A-Za-z0-9 _-]{2,80}$/;
const THEME_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Step 3 of design 58 §7.2: counts the request and writes it, in one
 * transaction. Either both rows exist afterwards or neither does, and two
 * calls at once cannot both pass.
 *
 * The caller has already looked at the public themes and the theme denylist.
 * Next it reserves the whole-service count and the cost in the ledger under
 * the same number, and calls `withdrawRequest` if that is refused.
 *
 * @param rebuild the person asks for a new version of a theme they have. The
 * request then carries the ID of the lineage they have, and replaces an
 * earlier rebuild of it that failed or was cancelled.
 */
export async function createRequest(
  db: Db,
  input: { userId: string; themeKey: string; title: string; rebuild?: boolean; now: number },
): Promise<CreateRequestResult> {
  const { userId, themeKey, title, now } = input;
  if (!TITLE.test(title)) throw new RangeError("title: 2-80 letters, digits, spaces, _ or -");
  if (!THEME_KEY.test(themeKey) || themeKey.length > 64) throw new RangeError("theme key");
  const requestId = newRequestId();
  const [, , made] = await batch(db, [
    q(
      db,
      `INSERT INTO charges
         (id, provider, subject_hash, key_version, month, kind, state, created_at, updated_at)
       SELECT :requestId, me.provider, me.subject_hash, me.key_version, :month, 'build', 'held', :now, :now
       FROM identities me
       WHERE me.user_id = :userId
         AND (SELECT accepting FROM settings WHERE only_row = 1) = 1
         AND NOT ${SUSPENDED}
         AND NOT ${OPEN_REQUEST}
         AND CASE WHEN ${HAS_THEME} THEN :rebuild = 1 ELSE ${OWNED} < :maxOwned END
         AND ${MONTH_LIMIT} BETWEEN 0 AND :maxLimit
         AND ${MONTH_USED} < ${MONTH_LIMIT}
         AND ${MONTH_ATTEMPTS} < :maxAttempts
       ORDER BY me.created_at, me.provider, me.subject_hash LIMIT 1`,
      {
        requestId,
        month: monthOf(now),
        now,
        userId,
        themeKey,
        rebuild: input.rebuild ? 1 : 0,
        maxOwned: MAX_LINEAGES_PER_USER,
        maxLimit: USER_MONTH_MAX,
        maxAttempts: USER_MONTH_ATTEMPTS_MAX,
      },
    ),
    q(
      db,
      `DELETE FROM requests
       WHERE user_id = :userId AND state IN ('failed', 'cancelled') AND lineage_id = ${THEIR_LINEAGE}
         AND EXISTS (SELECT 1 FROM charges WHERE id = :requestId)`,
      { requestId, userId, themeKey },
    ),
    q(
      db,
      `INSERT INTO requests (id, lineage_id, user_id, theme_key, title, state, created_at, updated_at)
       SELECT :requestId, COALESCE(${THEIR_LINEAGE}, :newLineageId), :userId, :themeKey, :title,
         'waiting', :now, :now
       WHERE EXISTS (SELECT 1 FROM charges WHERE id = :requestId)
       RETURNING lineage_id`,
      { requestId, newLineageId: newId(), userId, themeKey, title, now },
    ),
  ]);
  if (made?.[0]) {
    return { status: "created", requestId, lineageId: made[0].lineage_id as string };
  }
  const reason = await refusalReason(db, userId, themeKey, input.rebuild === true, now);
  return reason === "user_month_limit" || reason === "user_month_attempts"
    ? { status: "refused", reason, opensAt: nextMonthStart(now) }
    : { status: "refused", reason };
}

export interface Allowance {
  accepting: boolean;
  suspended: boolean;
  openRequest: boolean;
  /** Null when the stored limit is out of range: nothing can be made. */
  limit: number | null;
  used: number;
  owned: number;
  nextMonthAt: number;
}

/** What the screen shows. The decision is always the one in `createRequest`. */
export async function readAllowance(
  db: Db,
  userId: string,
  now: number,
): Promise<Allowance | null> {
  const row = await first<{
    accepting: number;
    suspended: number;
    open_request: number;
    month_limit: number;
    used: number;
    owned: number;
  }>(
    q(
      db,
      `SELECT (SELECT accepting FROM settings WHERE only_row = 1) AS accepting,
         ${SUSPENDED} AS suspended, ${OPEN_REQUEST} AS open_request,
         ${MONTH_LIMIT} AS month_limit, ${MONTH_USED} AS used, ${OWNED} AS owned
       FROM users WHERE id = :userId`,
      { userId, month: monthOf(now) },
    ),
  );
  if (!row) return null;
  return {
    accepting: row.accepting === 1,
    suspended: row.suspended === 1,
    openRequest: row.open_request === 1,
    limit: row.month_limit >= 0 && row.month_limit <= USER_MONTH_MAX ? row.month_limit : null,
    used: row.used,
    owned: row.owned,
    nextMonthAt: nextMonthStart(now),
  };
}

async function refusalReason(
  db: Db,
  userId: string,
  themeKey: string,
  rebuild: boolean,
  now: number,
): Promise<Refusal> {
  const state = await readAllowance(db, userId, now);
  if (!state) return "unknown_user";
  if (state.suspended) return "suspended";
  if (!state.accepting) return "closed";
  if (state.openRequest) return "open_request";
  const has = await first<{ has: number }>(
    q(db, `SELECT ${HAS_THEME} AS has`, { userId, themeKey }),
  );
  if (has?.has === 1 && !rebuild) return "already_have";
  if (has?.has !== 1 && state.owned >= MAX_LINEAGES_PER_USER) return "lineages_full";
  if (state.limit !== null && state.used >= state.limit) return "user_month_limit";
  const tried = await first<{ n: number }>(
    q(db, `SELECT ${MONTH_ATTEMPTS} AS n`, { userId, month: monthOf(now) }),
  );
  if (state.limit !== null && tried && tried.n >= USER_MONTH_ATTEMPTS_MAX)
    return "user_month_attempts";
  return "unavailable";
}

/**
 * The ledger refused the request (whole-service count, day, cost), so nothing
 * started: the count comes back and the row goes. Does nothing to a request
 * that has started.
 */
export async function withdrawRequest(db: Db, requestId: string, now: number): Promise<boolean> {
  const [, gone] = await batch(db, [
    q(
      db,
      `UPDATE charges SET state = 'released', ${SETTLED_AT}
       WHERE id = :requestId AND state = 'held'
         AND EXISTS (SELECT 1 FROM requests WHERE id = :requestId AND state = 'waiting')`,
      { requestId, now },
    ),
    q(db, "DELETE FROM requests WHERE id = :requestId AND state = 'waiting' RETURNING id", {
      requestId,
    }),
  ]);
  return gone?.[0] !== undefined;
}

/**
 * The person's own cancel. Before the build started the count comes back;
 * afterwards it stays used. Says which of the two it was, because only a
 * waiting one also gives the whole-service count back in the ledger. Null for
 * another person's request, a missing one, and one that is over: the caller
 * answers all three the same.
 */
export async function cancelRequest(
  db: Db,
  input: { userId: string; requestId: string; now: number },
): Promise<"waiting" | "building" | null> {
  const mine = "id = :requestId AND user_id = :userId";
  const [was, , cancelled] = await batch(db, [
    q(db, `SELECT state FROM requests WHERE ${mine} AND state IN ('waiting', 'building')`, {
      userId: input.userId,
      requestId: input.requestId,
    }),
    q(
      db,
      `UPDATE charges SET ${SETTLED_AT}, state =
         CASE (SELECT state FROM requests WHERE ${mine}) WHEN 'waiting' THEN 'released' ELSE 'spent' END
       WHERE id = :requestId AND state = 'held'
         AND EXISTS (SELECT 1 FROM requests WHERE ${mine} AND state IN ('waiting', 'building'))`,
      input,
    ),
    q(
      db,
      `UPDATE requests SET state = 'cancelled', updated_at = :now
       WHERE ${mine} AND state IN ('waiting', 'building') RETURNING id`,
      input,
    ),
  ]);
  return cancelled?.[0] ? (was?.[0]?.state as "waiting" | "building") : null;
}

/**
 * Takes a failed or cancelled request off the person's list before the sweep
 * does. The count was settled when the request ended and is not touched. False
 * for an open one (cancel it first), a missing one and another person's. After
 * a rebuild only the request goes; the lineage stays.
 */
export async function removeEndedRequest(
  db: Db,
  input: { userId: string; lineageId: string },
): Promise<boolean> {
  const gone = await first(
    q(
      db,
      `DELETE FROM requests WHERE lineage_id = :lineageId AND user_id = :userId
         AND state IN ('failed', 'cancelled') RETURNING id`,
      input,
    ),
  );
  return gone !== null;
}

/** Safe to send to the owner's browser: no charge number. */
export interface RequestView {
  /** The page's address, `lineage_id` in the table. */
  id: string;
  title: string;
  requestedAt: number;
  state: "waiting" | "building" | "failed" | "cancelled";
  /** Set for `failed` only. */
  reason: string | null;
}

/**
 * The person's requests that are not finished, newest first. Only `view` goes
 * to the browser; `requestId` is for `cancelRequest` and the ledger.
 */
export async function listRequests(
  db: Db,
  userId: string,
): Promise<Array<{ view: RequestView; requestId: string }>> {
  const found = await rows<RequestView & { request_id: string; created_at: number }>(
    q(
      db,
      `SELECT id AS request_id, lineage_id AS id, title, state, reason, created_at FROM requests
       WHERE user_id = :userId ORDER BY created_at DESC, request_id`,
      { userId },
    ),
  );
  return found.map(({ request_id: requestId, created_at: requestedAt, ...rest }) => ({
    view: { ...rest, requestedAt },
    requestId,
  }));
}
