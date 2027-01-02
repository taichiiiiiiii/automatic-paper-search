import { type FailureReason, failBuild } from "./builds.js";
import { batch, type Db, first, q, rows } from "./db.js";
import { DAY, HOUR, MINUTE, SESSION_IDLE_DAYS } from "./limits.js";
import { addMonths, dayOf, SETTLED_AT } from "./time.js";

/**
 * The scheduled clean-up of design 58 §5.7 and §6.1, as functions. Nothing
 * schedules them yet. Each is safe to repeat and to interrupt.
 *
 * Where the privacy text promises a time, the limit is earlier by more than
 * one run: results go after 12 hours and ended requests after 22, for a
 * promise of 24.
 */

/** R2, reduced to what the sweeps need. */
export interface ResultFiles {
  /** Every stored result: its manifest, the build it came from, its age. */
  list(): AsyncIterable<{ manifestKey: string; buildId: string; uploadedAt: number }>;
  /** Deletes the manifest and every file it names. */
  remove(manifestKey: string): Promise<void>;
}

/** The private ledger (a Durable Object), reduced to three questions (#1203). They
 * throw if it cannot tell. */
export interface Ledger {
  /** Which of these numbers it has a build for: open, or started. Not one that it
   * gave back itself. */
  known(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** Which of them it ended after their start, and why: nobody told us. */
  failed(ids: readonly string[]): Promise<ReadonlyMap<string, FailureReason>>;
  /** Which of them it ended without having started anything. One it has no record
   * of is not among them. */
  unused(ids: readonly string[]): Promise<ReadonlySet<string>>;
}

const BATCH = 100;

/** The numbers of all build counts in this state, older than 15 minutes, in batches.
 * (A settled one carries the start of its month.) */
async function* buildCharges(db: Db, state: "held" | "spent", now: number) {
  let after = "";
  for (;;) {
    const found = await rows<{ id: string }>(
      q(
        db,
        `SELECT id FROM charges
         WHERE state = :state AND kind = 'build' AND created_at <= :before AND id > :after
         ORDER BY id LIMIT :size`,
        { state, before: now - 15 * MINUTE, after, size: BATCH },
      ),
    );
    const last = found.at(-1);
    if (!last) return;
    after = last.id;
    yield found.map((c) => c.id);
  }
}

/**
 * Brings the counts in line with the ledger. Only the ledger decides: a missing
 * request row is no reason, and if it cannot answer, nothing changes.
 *  - held, and the ledger has no build: a crash between the two writes. Released.
 *  - held, and the ledger's patrol ended the build: failed here too, or its
 *    request would stay open for ever.
 *  - spent, and the ledger says that nothing was started: the person cancelled, or
 *    left, between `startBuild` and the first Container. Released. Nothing was built
 *    for it, so nobody gets a build for free; and a number the ledger does not know
 *    stays spent, or a lost ledger would give every count back.
 * Returns how many were released.
 */
export async function sweepHeldCharges(db: Db, ledger: Ledger, now: number): Promise<number> {
  let released = 0;
  for await (const all of buildCharges(db, "held", now)) {
    const known = await ledger.known(all);
    for (const [id, reason] of await ledger.failed(all)) {
      const build = await first<{ build_id: string }>(
        q(db, "SELECT build_id FROM requests WHERE id = :id AND state = 'building'", { id }),
      );
      if (build) await failBuild(db, { buildId: build.build_id, reason, now });
    }
    const ids = JSON.stringify(all.filter((id) => !known.has(id)));
    const [, done] = await batch(db, [
      q(
        db,
        `UPDATE requests SET state = 'failed', reason = 'lost', updated_at = :now
         WHERE id IN (SELECT value FROM json_each(:ids)) AND state IN ('waiting', 'building')`,
        { ids, now },
      ),
      releaseCharges(db, "held", ids, now),
    ]);
    released += done?.length ?? 0;
  }
  for await (const all of buildCharges(db, "spent", now)) {
    const unused = await ledger.unused(all);
    if (unused.size === 0) continue;
    const ids = JSON.stringify(all.filter((id) => unused.has(id)));
    released += (await rows(releaseCharges(db, "spent", ids, now))).length;
  }
  return released;
}

const releaseCharges = (db: Db, from: "held" | "spent", ids: string, now: number) =>
  q(
    db,
    `UPDATE charges SET state = 'released', ${SETTLED_AT}
     WHERE id IN (SELECT value FROM json_each(:ids)) AND state = :from RETURNING id`,
    { from, ids, now },
  );

/** Failed and cancelled requests, kept only so that the person sees why. */
export async function sweepEndedRequests(db: Db, now: number): Promise<void> {
  await q(
    db,
    "DELETE FROM requests WHERE state IN ('failed', 'cancelled') AND updated_at <= :before",
    { before: now - 22 * HOUR },
  ).all();
}

/**
 * Results without an owner: first the row, on the condition that nobody owns
 * it at that moment, then the files of the rows that really went. Files left
 * by a failure here are found by `sweepOrphanFiles`.
 */
export async function sweepUnownedResults(
  db: Db,
  files: ResultFiles,
  now: number,
): Promise<number> {
  let removed = 0;
  const failures: unknown[] = [];
  for (;;) {
    const gone = await rows<{ manifest_key: string }>(
      q(
        db,
        `DELETE FROM results WHERE id IN (
           SELECT r.id FROM results r
           WHERE r.unowned_since <= :before
             AND NOT EXISTS (SELECT 1 FROM lineages WHERE result_id = r.id)
           LIMIT :size)
         RETURNING manifest_key`,
        { before: now - 12 * HOUR, size: BATCH },
      ),
    );
    for (const { manifest_key } of gone) {
      try {
        await files.remove(manifest_key);
      } catch (error) {
        failures.push(error);
      }
    }
    removed += gone.length;
    if (gone.length < BATCH) break;
  }
  if (failures.length > 0) throw new AggregateError(failures, "some result files are left");
  return removed;
}

/** Files without a row, except a running build's and those under 2 hours old. */
export async function sweepOrphanFiles(db: Db, files: ResultFiles, now: number): Promise<number> {
  const old: Array<{ manifestKey: string; buildId: string }> = [];
  for await (const file of files.list()) {
    if (file.uploadedAt <= now - 2 * HOUR) old.push(file);
  }
  let removed = 0;
  for (let i = 0; i < old.length; i += BATCH) {
    const some = old.slice(i, i + BATCH);
    const orphans = await rows<{ key: string }>(
      q(
        db,
        `SELECT json_extract(f.value, '$.manifestKey') AS key FROM json_each(:files) f
         WHERE NOT EXISTS (SELECT 1 FROM results
             WHERE manifest_key = json_extract(f.value, '$.manifestKey'))
           AND NOT EXISTS (SELECT 1 FROM requests
             WHERE state = 'building' AND build_id = json_extract(f.value, '$.buildId'))`,
        { files: JSON.stringify(some) },
      ),
    );
    for (const { key } of orphans) await files.remove(key);
    removed += orphans.length;
  }
  return removed;
}

/**
 * Counts stay until the end of the following month, and while their request
 * is open: its end still has to settle the count.
 */
export async function sweepCharges(db: Db, now: number): Promise<void> {
  await q(
    db,
    `DELETE FROM charges WHERE month < :oldest AND NOT EXISTS (
       SELECT 1 FROM requests WHERE id = charges.id AND state IN ('waiting', 'building'))`,
    { oldest: addMonths(now, -1) },
  ).all();
}

/**
 * Suspensions and personal limits. A row that says nothing any more goes at
 * once. Any other goes 365 days after the person left, never while an account
 * with that hash exists.
 */
export async function sweepBlocks(db: Db, now: number): Promise<void> {
  await q(
    db,
    `DELETE FROM blocks
     WHERE (suspended_at IS NULL AND month_limit IS NULL)
        OR (updated_at <= :before AND NOT EXISTS (SELECT 1 FROM identities i
          WHERE i.provider = blocks.provider AND i.subject_hash = blocks.subject_hash))`,
    { before: now - 365 * DAY },
  ).all();
}

/** Sessions, half-finished sign-ins and admin credentials past their time. */
export async function sweepExpired(db: Db, now: number): Promise<void> {
  await batch(db, [
    q(db, "DELETE FROM sessions WHERE expires_at <= :now OR last_seen_day <= :idle", {
      now,
      idle: dayOf(now - SESSION_IDLE_DAYS * DAY),
    }),
    q(db, "DELETE FROM auth_flows WHERE expires_at <= :now", { now }),
    q(db, "DELETE FROM admin_sessions WHERE expires_at <= :now", { now }),
    q(db, "DELETE FROM admin_enroll_codes WHERE expires_at <= :now", { now }),
  ]);
}

/** Accounts nobody signed in to for 24 months. Administrators stay. */
export async function sweepIdleAccounts(db: Db, now: number): Promise<number> {
  const gone = await rows(
    q(db, "DELETE FROM users WHERE role <> 'admin' AND last_login_month < :oldest RETURNING id", {
      oldest: addMonths(now, -24),
    }),
  );
  return gone.length;
}

/**
 * The restore log after 35 days and the audit rows after a year, copied to R2
 * or not: the recovery window is 30 days, and the privacy text promises these
 * times. The audit limit is a day past the trigger's 366, which reads the
 * database's own clock.
 */
export async function sweepRecords(db: Db, now: number): Promise<void> {
  await batch(db, [
    q(db, "DELETE FROM deletions WHERE at <= :before", { before: now - 35 * DAY }),
    q(db, "DELETE FROM admin_audit WHERE at <= :before", { before: now - 367 * DAY }),
  ]);
}

export interface SweepDeps {
  db: Db;
  files: ResultFiles;
  ledger: Ledger;
}

/** One failing sweep does not stop the others; the caller reports `failed`. */
async function runAll(
  sweeps: Record<string, () => Promise<unknown>>,
): Promise<{ failed: string[] }> {
  const failed: string[] = [];
  for (const [name, sweep] of Object.entries(sweeps)) {
    try {
      await sweep();
    } catch {
      failed.push(name);
    }
  }
  return { failed };
}

/** Every 15 minutes. */
export function sweepOften({ db, ledger }: SweepDeps, now: number) {
  return runAll({ heldCharges: () => sweepHeldCharges(db, ledger, now) });
}

/** Every hour. */
export function sweepHourly({ db, files }: SweepDeps, now: number) {
  return runAll({
    unownedResults: () => sweepUnownedResults(db, files, now),
    endedRequests: () => sweepEndedRequests(db, now),
    expired: () => sweepExpired(db, now),
  });
}

/** Every day. */
export function sweepDaily({ db, files }: SweepDeps, now: number) {
  return runAll({
    idleAccounts: () => sweepIdleAccounts(db, now),
    orphanFiles: () => sweepOrphanFiles(db, files, now),
    charges: () => sweepCharges(db, now),
    blocks: () => sweepBlocks(db, now),
    records: () => sweepRecords(db, now),
  });
}
