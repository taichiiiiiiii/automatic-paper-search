import { batch, type Db, first, q } from "../db.js";
import { ACCOUNT_NO } from "../ids.js";

/**
 * Giving and removing the administrator role (design 58 §10.2, D-58-17).
 *
 * Only for a command that runs outside the web, with Cloudflare access and the
 * owner's approval. Not exported from src/index.ts, and no Worker may import
 * it (isolation.test.ts): a taken-over admin screen must not be able to
 * make administrators.
 */
export interface AccountSummary {
  account_no: string;
  created_at: number;
  role: "user" | "admin";
}

/** What the command shows before it asks for the number a second time. */
export function describeAccount(db: Db, accountNo: string): Promise<AccountSummary | null> {
  return first<AccountSummary>(
    q(db, "SELECT account_no, created_at, role FROM users WHERE account_no = :accountNo", {
      accountNo,
    }),
  );
}

export interface Approval {
  reason: string;
  /** The issue with the owner's approval. */
  issue: number;
}

/** What the audit row says; throws without a reason and an issue. */
export function approvedReason({ reason, issue }: Approval): string {
  const text = reason.trim();
  if (text === "" || text.length > 200) throw new RangeError("a reason is needed (1-200)");
  if (!Number.isInteger(issue) || issue <= 0) throw new RangeError("issue number");
  return `#${issue} ${text}`;
}

export type RoleOutcome = "changed" | "refused";

/**
 * Refuses a suspended or unknown account, an account that already has the
 * role, and removing the last administrator; the table's triggers refuse the
 * same. Removing the role also ends the person's admin sessions and passkeys.
 */
export async function setRole(
  db: Db,
  input: {
    accountNo: string;
    /** The number typed a second time. */
    confirmAccountNo: string;
    role: "user" | "admin";
  } & Approval,
): Promise<RoleOutcome> {
  const { accountNo, role } = input;
  if (!ACCOUNT_NO.test(accountNo)) throw new RangeError("account number");
  if (accountNo !== input.confirmAccountNo) throw new RangeError("the two numbers differ");
  if (role !== "user" && role !== "admin") throw new RangeError("role");
  const reason = approvedReason(input);
  const allowed = `u.account_no = :accountNo AND u.role <> :role AND CASE :role
    WHEN 'admin' THEN EXISTS (SELECT 1 FROM identities WHERE user_id = u.id)
      AND NOT EXISTS (SELECT 1 FROM identities i
        JOIN blocks b ON b.provider = i.provider AND b.subject_hash = i.subject_hash
        WHERE i.user_id = u.id AND b.suspended_at IS NOT NULL)
    ELSE (SELECT count(*) FROM users WHERE role = 'admin') > 1 END`;
  const at = { accountNo, role };
  const mine = `user_id IN (SELECT u.id FROM users u WHERE ${allowed})`;
  const audit = { ...at, reason };
  const results = await batch(db, [
    q(
      db,
      `INSERT INTO admin_audit (at, actor, action, target, reason, before, after, result)
       SELECT unixepoch(), 'operator', 'role', :accountNo, :reason, u.role, :role, 'ok'
       FROM users u WHERE ${allowed}`,
      audit,
    ),
    q(
      db,
      `INSERT INTO admin_audit (at, actor, action, target, reason, after, result)
       SELECT unixepoch(), 'operator', 'role', :accountNo, :reason, :role, 'refused'
       WHERE NOT EXISTS (SELECT 1 FROM users u WHERE ${allowed})`,
      audit,
    ),
    // Whichever way the role changes, old admin credentials do not carry over.
    q(db, `DELETE FROM admin_sessions WHERE ${mine}`, at),
    q(db, `DELETE FROM admin_passkeys WHERE ${mine}`, at),
    q(db, `DELETE FROM admin_enroll_codes WHERE ${mine}`, at),
    q(
      db,
      `UPDATE users SET role = :role
       WHERE id = (SELECT u.id FROM users u WHERE ${allowed}) RETURNING id`,
      at,
    ),
  ]);
  return results.at(-1)?.[0] ? "changed" : "refused";
}
