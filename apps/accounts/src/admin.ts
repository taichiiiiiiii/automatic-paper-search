import { batch, type Db, first, q, type Statement, type Value } from "./db.js";
import { ACCOUNT_NO } from "./ids.js";
import { USER_MONTH_MAX } from "./limits.js";

/**
 * Changes an administrator makes to somebody's account (design 58 §10). Each
 * one writes its audit row in the same transaction: no record, no change. The
 * row's time is the database's own, so a wrong `now` cannot make it deletable.
 * The role is checked inside the statement, not taken from the caller.
 *
 * There is no way to change a role here. That is src/operator/role.ts, which
 * index.ts does not export.
 */
export interface AdminAction {
  /** The signed-in administrator. */
  actorId: string;
  targetAccountNo: string;
  reason: string;
  now: number;
}

export type AdminOutcome = "done" | "refused";

const ALLOWED = `EXISTS (SELECT 1 FROM users a WHERE a.id = :actorId AND a.role = 'admin')
  AND EXISTS (SELECT 1 FROM users t JOIN identities i ON i.user_id = t.id
    WHERE t.account_no = :target AND t.role <> 'admin')`;

async function changeAccount(
  db: Db,
  action: AdminAction,
  name: string,
  after: Record<string, Value>,
  change: Statement[],
): Promise<AdminOutcome> {
  const { actorId, targetAccountNo: target } = action;
  const reason = action.reason.trim();
  if (!ACCOUNT_NO.test(target)) throw new RangeError("account number");
  if (reason === "" || reason.length > 200) throw new RangeError("a reason is needed (1-200)");
  const audit = {
    actorId,
    target,
    name,
    reason,
    after: JSON.stringify(after),
  };
  const before = `(SELECT json_object('suspended', max(b.suspended_at IS NOT NULL),
      'month_limit', min(b.month_limit))
    FROM users t JOIN identities i ON i.user_id = t.id
    JOIN blocks b ON b.provider = i.provider AND b.subject_hash = i.subject_hash
    WHERE t.account_no = :target)`;
  const [done] = await batch(db, [
    q(
      db,
      `INSERT INTO admin_audit (at, actor, action, target, reason, before, after, result)
       SELECT unixepoch(), u.account_no, :name, :target, :reason, ${before}, :after, 'ok'
       FROM users u WHERE u.id = :actorId AND ${ALLOWED}
       RETURNING seq`,
      audit,
    ),
    q(
      db,
      `INSERT INTO admin_audit (at, actor, action, target, reason, after, result)
       SELECT unixepoch(), u.account_no, :name, :target, :reason, :after, 'refused'
       FROM users u WHERE u.id = :actorId AND NOT (${ALLOWED})`,
      audit,
    ),
    ...change,
  ]);
  return done?.[0] ? "done" : "refused";
}

/** One row of `blocks` per sign-in method of the target. */
const TARGET = `FROM users t JOIN identities i ON i.user_id = t.id
  WHERE t.account_no = :target AND ${ALLOWED}`;

/**
 * Stops new lineages and signs the person out everywhere. They can still sign
 * in, read, export and leave. Kept by hash, so leaving and coming back does
 * not lift it.
 */
export function suspendAccount(db: Db, action: AdminAction): Promise<AdminOutcome> {
  const at = { actorId: action.actorId, target: action.targetAccountNo };
  return changeAccount(db, action, "suspend", { suspended: 1 }, [
    q(
      db,
      `INSERT INTO blocks (provider, subject_hash, key_version, suspended_at, updated_at)
       SELECT i.provider, i.subject_hash, i.key_version, :now, :now ${TARGET}
       ON CONFLICT (provider, subject_hash) DO UPDATE SET
         suspended_at = COALESCE(suspended_at, excluded.suspended_at), updated_at = excluded.updated_at`,
      { ...at, now: action.now },
    ),
    q(db, `DELETE FROM sessions WHERE user_id IN (SELECT t.id ${TARGET})`, at),
  ]);
}

export function resumeAccount(db: Db, action: AdminAction): Promise<AdminOutcome> {
  return changeAccount(db, action, "resume", { suspended: 0 }, [
    q(
      db,
      `UPDATE blocks SET suspended_at = NULL, updated_at = :now
       WHERE (provider, subject_hash) IN (SELECT i.provider, i.subject_hash ${TARGET})`,
      { actorId: action.actorId, target: action.targetAccountNo, now: action.now },
    ),
  ]);
}

/** @param limit 0 to USER_MONTH_MAX, or null for the default of everybody. */
export function setMonthLimit(
  db: Db,
  action: AdminAction,
  limit: number | null,
): Promise<AdminOutcome> {
  if (limit !== null && !(Number.isInteger(limit) && limit >= 0 && limit <= USER_MONTH_MAX)) {
    throw new RangeError(`the limit is a whole number from 0 to ${USER_MONTH_MAX}`);
  }
  return changeAccount(db, action, "month_limit", { month_limit: limit }, [
    q(
      db,
      `INSERT INTO blocks (provider, subject_hash, key_version, month_limit, updated_at)
       SELECT i.provider, i.subject_hash, i.key_version, :limit, :now ${TARGET}
       ON CONFLICT (provider, subject_hash) DO UPDATE SET
         month_limit = excluded.month_limit, updated_at = excluded.updated_at`,
      { actorId: action.actorId, target: action.targetAccountNo, now: action.now, limit },
    ),
  ]);
}

/** The role as it is now. Ask on every request; never keep the answer. */
export async function isAdmin(db: Db, userId: string): Promise<boolean> {
  return (
    (await first(
      q(db, "SELECT 1 FROM users WHERE id = :userId AND role = 'admin'", { userId }),
    )) !== null
  );
}
