import { type Db, first, q } from "../db.js";
import { checkValue, HashKeyError } from "../keyring.js";

/**
 * Registering and retiring the keys that hash a provider's subject (design 58
 * §4.3). Only for a command outside the web, like role.ts.
 */

/** Versions go up by one; the newest is used for new hashes. */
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

/** Forgets an old version once no row uses it. */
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
