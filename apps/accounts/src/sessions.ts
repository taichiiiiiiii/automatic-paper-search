import { batch, type Db, first, q } from "./db.js";
import { newToken, sha256Hex } from "./ids.js";
import { DAY, FLOW_TTL, SESSION_IDLE_DAYS, SESSION_MAX_DAYS } from "./limits.js";
import { dayOf, monthOf } from "./time.js";

/** Cookie values go in; only their SHA-256 is stored (design 58 §5.3). */
export interface Session {
  userId: string;
  role: "user" | "admin";
  sessionHash: string;
  createdAt: number;
}

/** Signs in: a new session, and the one this browser had before is removed. */
export async function createSession(
  db: Db,
  input: { userId: string; previousToken?: string; now: number },
): Promise<string> {
  const { userId, now } = input;
  const token = newToken();
  const previous = input.previousToken === undefined ? null : await sha256Hex(input.previousToken);
  await batch(db, [
    q(db, "DELETE FROM sessions WHERE token_hash = :previous", { previous }),
    q(
      db,
      `INSERT INTO sessions (token_hash, user_id, created_at, last_seen_day, expires_at)
       VALUES (:hash, :userId, :now, :day, :expires)`,
      {
        hash: await sha256Hex(token),
        userId,
        now,
        day: dayOf(now),
        expires: now + SESSION_MAX_DAYS * DAY,
      },
    ),
    q(db, "UPDATE users SET last_login_month = :month WHERE id = :userId", {
      month: monthOf(now),
      userId,
    }),
  ]);
  return token;
}

/** The live session of a cookie value, with the role as it is now. */
export async function findSession(db: Db, token: string, now: number): Promise<Session | null> {
  const hash = await sha256Hex(token);
  const found = await first<{ user_id: string; role: "user" | "admin"; created_at: number }>(
    q(
      db,
      `SELECT s.user_id, u.role, s.created_at FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = :hash AND s.expires_at > :now AND s.last_seen_day > :idle`,
      { hash, now, idle: dayOf(now - SESSION_IDLE_DAYS * DAY) },
    ),
  );
  if (!found) return null;
  return {
    userId: found.user_id,
    role: found.role,
    sessionHash: hash,
    createdAt: found.created_at,
  };
}

/** Records use, at most one write per session and day. */
export async function touchSession(db: Db, session: Session, now: number): Promise<void> {
  await q(
    db,
    "UPDATE sessions SET last_seen_day = :day WHERE token_hash = :hash AND last_seen_day < :day",
    { hash: session.sessionHash, day: dayOf(now) },
  ).all();
}

export async function signOut(db: Db, token: string): Promise<void> {
  await q(db, "DELETE FROM sessions WHERE token_hash = :hash", {
    hash: await sha256Hex(token),
  }).all();
}

export async function signOutEverywhere(db: Db, userId: string): Promise<void> {
  await q(db, "DELETE FROM sessions WHERE user_id = :userId", { userId }).all();
}

export type FlowPurpose =
  | "login"
  | "signup"
  | "delete"
  | "relink"
  | "admin_enter"
  | "admin_step_up"
  | "admin_enroll";

/** What a flow is tied to. Using it must name exactly the same things. */
export interface FlowBinding {
  purpose: FlowPurpose;
  sessionHash?: string;
  /** The one operation and target a re-check is good for. */
  operation?: string;
  stateHash?: string;
}

export interface FlowSecrets {
  nonce: string | null;
  pkce_verifier: string | null;
  challenge: string | null;
  provider: string | null;
  subject_hash: string | null;
  key_version: number | null;
}

/** Starts a step that lasts up to 10 minutes; returns the browser's value. */
export async function createFlow(
  db: Db,
  binding: FlowBinding,
  secrets: Partial<FlowSecrets>,
  now: number,
  ttl: number = FLOW_TTL,
): Promise<string> {
  if (!(ttl > 0 && ttl <= FLOW_TTL)) throw new RangeError("a flow lasts up to 10 minutes");
  const token = newToken();
  await q(
    db,
    `INSERT INTO auth_flows (flow_hash, purpose, session_hash, operation, state_hash, nonce,
       pkce_verifier, challenge, provider, subject_hash, key_version, expires_at)
     VALUES (:hash, :purpose, :session, :operation, :state, :nonce,
       :pkce, :challenge, :provider, :subject, :version, :expires)`,
    {
      hash: await sha256Hex(token),
      purpose: binding.purpose,
      session: binding.sessionHash ?? null,
      operation: binding.operation ?? null,
      state: binding.stateHash ?? null,
      nonce: secrets.nonce ?? null,
      pkce: secrets.pkce_verifier ?? null,
      challenge: secrets.challenge ?? null,
      provider: secrets.provider ?? null,
      subject: secrets.subject_hash ?? null,
      version: secrets.key_version ?? null,
      expires: now + ttl,
    },
  ).all();
  return token;
}

/** Uses a flow up. Null for any mismatch, a second use, or after its time. */
export async function useFlow(
  db: Db,
  token: string,
  binding: FlowBinding,
  now: number,
): Promise<FlowSecrets | null> {
  return first<FlowSecrets>(
    q(
      db,
      `UPDATE auth_flows SET used_at = :now
       WHERE flow_hash = :hash AND used_at IS NULL AND expires_at > :now AND purpose = :purpose
         AND session_hash IS :session AND operation IS :operation AND state_hash IS :state
       RETURNING nonce, pkce_verifier, challenge, provider, subject_hash, key_version`,
      {
        hash: await sha256Hex(token),
        now,
        purpose: binding.purpose,
        session: binding.sessionHash ?? null,
        operation: binding.operation ?? null,
        state: binding.stateHash ?? null,
      },
    ),
  );
}
