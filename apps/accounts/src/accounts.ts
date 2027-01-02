import { batch, type Db, first, q } from "./db.js";
import { newAccountNo, newId } from "./ids.js";
import { moveSubject, type Subject } from "./keyring.js";
import { DAY, SESSION_IDLE_DAYS } from "./limits.js";
import { dayOf, monthOf, SETTLED_AT } from "./time.js";

export type CreateAccountResult =
  | { status: "created"; userId: string; accountNo: string }
  | { status: "exists"; userId: string }
  /** The hash key changed after the sign-in check: sign in again. */
  | { status: "stale_key" };

/**
 * Creates an account for a subject that `resolveSubject` just returned (its
 * counts and its suspension were moved to the newest hash there, and apply at
 * once because they are keyed by the hash, not by the account).
 */
export async function createAccount(
  db: Db,
  input: { subject: Subject; displayName: string; noticeVersion: number; now: number },
): Promise<CreateAccountResult> {
  const { subject, now } = input;
  const displayName = input.displayName.trim() || "利用者";
  if ([...displayName].length > 20) throw new RangeError("display name: 20 characters at most");
  // A second try only matters if the random account number is taken.
  for (let attempt = 0; attempt < 3; attempt++) {
    const userId = newId();
    const accountNo = newAccountNo();
    const [made, , owner, newest] = await batch(db, [
      q(
        db,
        `INSERT INTO users (id, account_no, display_name, notice_version, created_at, last_login_month)
         SELECT :userId, :accountNo, :displayName, :notice, :now, :month
         WHERE NOT EXISTS (SELECT 1 FROM identities WHERE provider = :provider AND subject_hash = :hash)
           AND NOT EXISTS (SELECT 1 FROM users WHERE account_no = :accountNo)
           AND :version = (SELECT max(key_version) FROM hash_keys)
         RETURNING id`,
        {
          userId,
          accountNo,
          displayName,
          notice: input.noticeVersion,
          now,
          month: monthOf(now),
          provider: subject.provider,
          hash: subject.hash,
          version: subject.keyVersion,
        },
      ),
      q(
        db,
        `INSERT INTO identities (provider, subject_hash, key_version, user_id, created_at)
         SELECT :provider, :hash, :version, id, :now FROM users WHERE id = :userId`,
        {
          provider: subject.provider,
          hash: subject.hash,
          version: subject.keyVersion,
          now,
          userId,
        },
      ),
      q(db, "SELECT user_id FROM identities WHERE provider = :provider AND subject_hash = :hash", {
        provider: subject.provider,
        hash: subject.hash,
      }),
      q(db, "SELECT max(key_version) AS version FROM hash_keys"),
    ]);
    if (made?.[0]) return { status: "created", userId, accountNo };
    const existing = owner?.[0] as { user_id: string } | undefined;
    if (existing) return { status: "exists", userId: existing.user_id };
    if (newest?.[0]?.version !== subject.keyVersion) return { status: "stale_key" };
  }
  throw new Error("no free account number");
}

/**
 * Removes the account; sign-in methods, sessions, lineages and requests go
 * with it. The counts (`charges`) and the suspension (`blocks`) stay, keyed by
 * the hash. An administrator gives up the role first.
 *
 * The caller has just checked the person again with their provider.
 */
export async function deleteAccount(
  db: Db,
  userId: string,
  now: number,
): Promise<"deleted" | "admin" | "missing"> {
  const [, gone, left] = await batch(db, [
    // What has started is used up. What has not is released by the sweep, if
    // the ledger has no such build.
    q(
      db,
      `UPDATE charges SET state = 'spent', ${SETTLED_AT}
       WHERE state = 'held' AND id IN (
         SELECT r.id FROM requests r JOIN users u ON u.id = r.user_id
         WHERE r.user_id = :userId AND r.state = 'building' AND u.role <> 'admin')`,
      { userId, now },
    ),
    q(db, "DELETE FROM users WHERE id = :userId AND role <> 'admin' RETURNING id", { userId }),
    q(db, "SELECT 1 FROM users WHERE id = :userId", { userId }),
  ]);
  if (gone?.[0]) return "deleted";
  return left?.[0] ? "admin" : "missing";
}

export interface RelinkWindow {
  /** Sessions made after this moment cannot relink. */
  incidentAt: number;
  opensAt: number;
  closesAt: number;
  /** The key versions that were lost. */
  lostVersions: readonly number[];
}

const RELINK_MAX = 14 * DAY;

/**
 * Ties a signed-in account to a new hash after the key was lost (design 58
 * §4.3). `window` is null in normal times, and then this always refuses:
 * whoever holds a stolen session could otherwise attach their own Google
 * account. Needs a session older than the incident, works once per account in
 * a window, never for an administrator, and writes an audit row in the same
 * transaction.
 */
export async function relinkAccount(
  db: Db,
  input: { sessionHash: string; subject: Subject; window: RelinkWindow | null; now: number },
): Promise<"relinked" | "refused"> {
  const { window, subject, now } = input;
  if (!window || now < window.opensAt || now >= window.closesAt) return "refused";
  if (window.closesAt - window.opensAt > RELINK_MAX) return "refused";
  const old = await first<{ account_no: string; subject_hash: string; user_id: string }>(
    q(
      db,
      `SELECT u.account_no, i.subject_hash, i.user_id
       FROM sessions s JOIN users u ON u.id = s.user_id JOIN identities i ON i.user_id = u.id
       WHERE s.token_hash = :session AND s.expires_at > :now AND s.last_seen_day > :idle
         AND s.created_at < :incident
         AND u.role <> 'admin' AND i.provider = :provider
         AND i.key_version IN (SELECT value FROM json_each(:lost))`,
      {
        session: input.sessionHash,
        now,
        idle: dayOf(now - SESSION_IDLE_DAYS * DAY),
        incident: window.incidentAt,
        provider: subject.provider,
        lost: JSON.stringify(window.lostVersions),
      },
    ),
  );
  if (!old) return "refused";
  // The moves below happen only if this very call wrote the audit row.
  const mark = newId();
  const still = `EXISTS (SELECT 1 FROM identities WHERE provider = :provider
    AND subject_hash = :from AND user_id = :userId)`;
  const [done] = await batch(db, [
    q(
      db,
      `INSERT INTO admin_audit (at, actor, action, target, after, result)
       SELECT unixepoch(), 'self', 'relink', :accountNo, :mark, 'ok'
       WHERE ${still}
         AND :version = (SELECT max(key_version) FROM hash_keys)
         AND EXISTS (SELECT 1 FROM sessions WHERE token_hash = :session AND user_id = :userId)
         AND NOT EXISTS (SELECT 1 FROM users WHERE id = :userId AND role = 'admin')
         AND NOT EXISTS (SELECT 1 FROM identities WHERE provider = :provider AND subject_hash = :to)
         AND NOT EXISTS (SELECT 1 FROM admin_audit
           WHERE action = 'relink' AND target = :accountNo AND at >= :opens)
       RETURNING seq`,
      {
        mark,
        version: subject.keyVersion,
        accountNo: old.account_no,
        provider: subject.provider,
        from: old.subject_hash,
        userId: old.user_id,
        session: input.sessionHash,
        to: subject.hash,
        opens: window.opensAt,
      },
    ),
    ...moveSubject(db, subject.provider, old.subject_hash, subject, {
      sql: "EXISTS (SELECT 1 FROM admin_audit WHERE action = 'relink' AND after = :mark)",
      values: { mark },
    }),
  ]);
  return done?.[0] ? "relinked" : "refused";
}
