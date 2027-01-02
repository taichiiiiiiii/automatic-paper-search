import { batch, type Db, first, q, rows, type Statement, type Value } from "./db.js";
import { hmacHex } from "./ids.js";

/**
 * The versions of the key that hashes a provider's subject (design 58 §4.3).
 *
 * A wrong key is worse than a lost one: everybody looks new and gets an empty
 * account. So nothing signs in or signs up until every registered version has
 * a key whose check value matches.
 */
export class HashKeyError extends Error {
  override name = "HashKeyError";
}

/** The one issuer string per provider: Google sends two spellings of its own. */
const ISSUERS = { google: "https://accounts.google.com" } as const;
export type Provider = keyof typeof ISSUERS;

export interface Subject {
  provider: Provider;
  hash: string;
  keyVersion: number;
}

export interface Keyring {
  current: number;
  keys: ReadonlyMap<number, string>;
}

const checkValue = (secret: string) => hmacHex(secret, "paperpilot-accounts/hash-key-check");

/**
 * @param secrets key version -> secret.
 * @param lost versions the operator declared lost, only while relinking is
 *   open. Any other missing key stops sign-in.
 */
export async function openKeyring(
  db: Db,
  secrets: ReadonlyMap<number, string>,
  lost: readonly number[] = [],
): Promise<Keyring> {
  const registered = await rows<{ key_version: number; check_value: string }>(
    q(db, "SELECT key_version, check_value FROM hash_keys ORDER BY key_version"),
  );
  const keys = new Map<number, string>();
  for (const { key_version: version, check_value: expected } of registered) {
    const secret = secrets.get(version);
    if (secret === undefined && lost.includes(version)) continue;
    if (secret === undefined) throw new HashKeyError(`hash key ${version} is missing`);
    if ((await checkValue(secret)) !== expected) {
      throw new HashKeyError(`hash key ${version} does not match its check value`);
    }
    keys.set(version, secret);
  }
  const current = registered.at(-1)?.key_version;
  if (current === undefined) throw new HashKeyError("no hash key is registered");
  if (!keys.has(current)) throw new HashKeyError("the newest hash key cannot be a lost one");
  return { current, keys };
}

/** Operator only. Versions go up by one; the newest is used for new hashes. */
export async function registerHashKey(
  db: Db,
  version: number,
  secret: string,
  now: number,
): Promise<void> {
  if (secret.length < 32) throw new HashKeyError("a hash key needs at least 32 characters");
  const made = await first(
    q(
      db,
      `INSERT INTO hash_keys (key_version, check_value, created_at)
       SELECT :version, :check, :now
       WHERE :version = (SELECT COALESCE(max(key_version), 0) + 1 FROM hash_keys)
       RETURNING key_version`,
      { version, check: await checkValue(secret), now },
    ),
  );
  if (!made) throw new HashKeyError("the next hash key version is the newest one plus 1");
}

/** Operator only. Forgets an old version once no row uses it. */
export async function retireHashKey(db: Db, version: number): Promise<boolean> {
  const gone = await first(
    q(
      db,
      `DELETE FROM hash_keys
       WHERE key_version = :version AND key_version < (SELECT max(key_version) FROM hash_keys)
         AND NOT EXISTS (SELECT 1 FROM identities WHERE key_version = :version)
         AND NOT EXISTS (SELECT 1 FROM charges WHERE key_version = :version)
         AND NOT EXISTS (SELECT 1 FROM blocks WHERE key_version = :version)
       RETURNING key_version`,
      { version },
    ),
  );
  return gone !== null;
}

function hashSubject(ring: Keyring, version: number, provider: Provider, sub: string) {
  return hmacHex(ring.keys.get(version) as string, `${ISSUERS[provider]}\n${sub}`);
}

/**
 * Moves everything known about one person from an old hash to a new one.
 * `guard` is an extra condition on every statement. The identity goes last,
 * so a guard may look at it.
 */
export function moveSubject(
  db: Db,
  provider: Provider,
  from: string,
  to: { hash: string; keyVersion: number },
  guard: { sql: string; values: Record<string, Value> } = { sql: "1 = 1", values: {} },
): Statement[] {
  const at = { provider, from, ...guard.values };
  const target = { to: to.hash, version: to.keyVersion };
  return [
    q(
      db,
      `UPDATE charges SET subject_hash = :to, key_version = :version
       WHERE provider = :provider AND subject_hash = :from AND ${guard.sql}`,
      { ...at, ...target },
    ),
    // An INSERT, not an UPDATE of the key: the restore log (`deletions`) is
    // written by triggers on insert and on the two values only. Where both
    // hashes have a row, the stricter value wins.
    q(
      db,
      `INSERT INTO blocks (provider, subject_hash, key_version, suspended_at, month_limit, updated_at)
       SELECT provider, :to, :version, suspended_at, month_limit, updated_at FROM blocks
       WHERE provider = :provider AND subject_hash = :from
         AND (suspended_at IS NOT NULL OR month_limit IS NOT NULL) AND ${guard.sql}
       ON CONFLICT (provider, subject_hash) DO UPDATE SET
         suspended_at = COALESCE(min(suspended_at, excluded.suspended_at), suspended_at, excluded.suspended_at),
         month_limit = COALESCE(min(month_limit, excluded.month_limit), month_limit, excluded.month_limit),
         updated_at = max(updated_at, excluded.updated_at)`,
      { ...at, ...target },
    ),
    // Cleared before it goes, so that replaying the log after a restore does
    // not bring a suspension back under the old hash.
    q(
      db,
      `UPDATE blocks SET suspended_at = NULL, month_limit = NULL
       WHERE provider = :provider AND subject_hash = :from AND ${guard.sql}`,
      at,
    ),
    q(
      db,
      `DELETE FROM blocks WHERE provider = :provider AND subject_hash = :from AND ${guard.sql}`,
      at,
    ),
    q(
      db,
      `UPDATE identities SET subject_hash = :to, key_version = :version
       WHERE provider = :provider AND subject_hash = :from AND ${guard.sql}
         AND NOT EXISTS (SELECT 1 FROM identities WHERE provider = :provider AND subject_hash = :to)`,
      { ...at, ...target },
    ),
  ];
}

/**
 * Finds who a verified provider subject is. Every older key version is moved
 * to the newest one on the way, account or not: a person who left while
 * suspended must not come back unsuspended because the key changed.
 *
 * Call it in the sign-in callback, the only moment the subject itself is
 * known. It is never stored or returned.
 */
export async function resolveSubject(
  db: Db,
  ring: Keyring,
  provider: Provider,
  sub: string,
): Promise<{ subject: Subject; userId: string | null }> {
  if (sub === "") throw new TypeError("empty subject");
  const hash = await hashSubject(ring, ring.current, provider, sub);
  const moves: Statement[] = [];
  for (const version of [...ring.keys.keys()].sort((a, b) => b - a)) {
    if (version === ring.current) continue;
    const from = await hashSubject(ring, version, provider, sub);
    moves.push(...moveSubject(db, provider, from, { hash, keyVersion: ring.current }));
  }
  const results = await batch(db, [
    ...moves,
    q(db, "SELECT user_id FROM identities WHERE provider = :provider AND subject_hash = :hash", {
      provider,
      hash,
    }),
  ]);
  const found = results.at(-1)?.[0] as { user_id: string } | undefined;
  return {
    subject: { provider, hash, keyVersion: ring.current },
    userId: found?.user_id ?? null,
  };
}
