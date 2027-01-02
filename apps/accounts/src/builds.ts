import { batch, type Db, first, q, type Statement } from "./db.js";
import { REFUNDS_PER_MONTH } from "./limits.js";
import { SETTLED_AT } from "./time.js";

/**
 * The generation side. It knows requests and builds by number and never
 * learns or returns whose they are.
 */

/**
 * Marks a waiting request as started. True again when the same call is
 * repeated; false if it was cancelled meanwhile or has another build.
 */
export async function startBuild(
  db: Db,
  input: { requestId: string; buildId: string; now: number },
): Promise<boolean> {
  const started = await first(
    q(
      db,
      `UPDATE requests SET state = 'building', build_id = :buildId, updated_at = :now
       WHERE id = :requestId
         AND (state = 'waiting' OR (state = 'building' AND build_id = :buildId))
       RETURNING id`,
      input,
    ),
  );
  return started !== null;
}

export interface NewResult {
  id: string;
  themeKey: string;
  /** The canonical title, never what the person typed. */
  theme: string;
  stage: "quick" | "expanded";
  rulesVersion: string;
  manifestKey: string;
  manifestSha: string;
  papers: number;
  builtAt: number;
  /** The newest `item_blocks.seq` the build took into account. */
  blocksSeen: number;
  /** `paper:<id>` and `author:<id>` of everything in the result. */
  items: readonly string[];
}

/**
 * - `stored`: the result is saved and its owners point at it (also when the
 *   same call is repeated after a lost answer, or the files are in use under
 *   another result ID).
 * - `blocked`: a removal request arrived during the build. Nothing changed.
 * - `nobody`: no one waits for it any more. Nothing was written, so the
 *   caller deletes the files.
 */
export type StoreOutcome = "stored" | "blocked" | "nobody";

/** A removal that applies to a result: newer than its build, or of the whole item. */
const applies = (seen: string) => `b.lifted_at IS NULL AND (b.scope = 'all' OR b.seq > ${seen})`;

export const RESULT_IS_BLOCKED = `EXISTS (SELECT 1 FROM result_items ri
  JOIN item_blocks b ON b.item_key = ri.item_key
  WHERE ri.result_id = r.id AND ${applies("r.blocks_seen")})`;

const NEW_RESULT_IS_BLOCKED = `EXISTS (SELECT 1 FROM item_blocks b
  WHERE b.item_key IN (SELECT value FROM json_each(:items)) AND ${applies(":blocksSeen")})`;

const ITEM = /^(paper|author):\S{1,200}$/;

function insertResult(
  db: Db,
  result: NewResult,
  wanted: string,
  values: Record<string, string>,
): Statement[] {
  const bad = result.items.find((item) => !ITEM.test(item));
  if (bad !== undefined) throw new TypeError("a result item is paper:<id> or author:<id>");
  if (!result.items.some((item) => item.startsWith("paper:"))) {
    throw new TypeError("a result names its papers, or no removal request can find it");
  }
  const items = JSON.stringify([...new Set(result.items)]);
  return [
    q(
      db,
      `INSERT INTO results (id, theme_key, theme, stage, rules_version, manifest_key,
         manifest_sha, papers, state, built_at, blocks_seen)
       SELECT :id, :themeKey, :theme, :stage, :rulesVersion, :manifestKey,
         :manifestSha, :papers, 'ready', :builtAt,
         min(:blocksSeen, (SELECT COALESCE(max(seq), 0) FROM item_blocks))
       WHERE ${wanted} AND NOT ${NEW_RESULT_IS_BLOCKED}
         AND NOT EXISTS (SELECT 1 FROM results WHERE id = :id)`,
      { ...result, items, ...values },
    ),
    q(
      db,
      `INSERT INTO result_items (result_id, item_key)
       SELECT :id, value FROM json_each(:items)
       WHERE EXISTS (SELECT 1 FROM results WHERE id = :id)
       ON CONFLICT DO NOTHING`,
      { id: result.id, items },
    ),
  ];
}

function readOutcome(db: Db, result: NewResult): Statement {
  return q(
    db,
    `SELECT EXISTS (SELECT 1 FROM results
         WHERE id = :id OR manifest_key = :manifestKey) AS stored,
       ${NEW_RESULT_IS_BLOCKED} AS blocked`,
    {
      id: result.id,
      manifestKey: result.manifestKey,
      items: JSON.stringify(result.items),
      blocksSeen: result.blocksSeen,
    },
  );
}

function outcomeOf(results: Array<Array<Record<string, unknown>>>): StoreOutcome {
  const row = results.at(-1)?.[0];
  if (row?.stored === 1) return "stored";
  return row?.blocked === 1 ? "blocked" : "nobody";
}

/**
 * Saves a result that passed every check and gives it to everybody waiting
 * for the build, in one transaction. The requests are deleted and their
 * counts become used. A person who already had this theme keeps one row, which
 * now points at the new version.
 */
export async function finishBuild(
  db: Db,
  input: { buildId: string; result: NewResult; now: number },
): Promise<StoreOutcome> {
  const { buildId, result, now } = input;
  const waiting = `SELECT id FROM requests
    WHERE build_id = :buildId AND state = 'building' AND theme_key = :themeKey`;
  const saved = "EXISTS (SELECT 1 FROM results WHERE id = :resultId)";
  const at = { buildId, themeKey: result.themeKey, resultId: result.id };
  return outcomeOf(
    await batch(db, [
      ...insertResult(db, result, `EXISTS (${waiting})`, { buildId }),
      q(
        db,
        `UPDATE lineages SET result_id = :resultId
         WHERE ${saved}
           AND user_id IN (SELECT user_id FROM requests WHERE id IN (${waiting}))
           AND id = (SELECT l.id FROM lineages l JOIN results r ON r.id = l.result_id
             WHERE l.user_id = lineages.user_id AND r.theme_key = :themeKey
             ORDER BY l.created_at DESC, l.id LIMIT 1)`,
        at,
      ),
      q(
        db,
        `INSERT INTO lineages (id, user_id, result_id, title, created_at)
         SELECT lower(hex(randomblob(16))), w.user_id, :resultId, w.title, :now
         FROM requests w
         WHERE w.id IN (${waiting}) AND ${saved}
           AND NOT EXISTS (SELECT 1 FROM lineages l
             WHERE l.user_id = w.user_id AND l.result_id = :resultId)`,
        { ...at, now },
      ),
      q(
        db,
        `UPDATE charges SET state = 'spent', ${SETTLED_AT}
         WHERE state = 'held' AND id IN (${waiting}) AND ${saved}`,
        { ...at, now },
      ),
      q(db, `DELETE FROM requests WHERE id IN (${waiting}) AND ${saved}`, at),
      readOutcome(db, result),
    ]),
  );
}

/**
 * Replaces a result by its expanded version for everybody who still points at
 * it. Costs no count. The earlier version has no owner then and is swept. A
 * stopped result is not replaced: that would show it again.
 */
export async function replaceResult(
  db: Db,
  input: { previousId: string; result: NewResult },
): Promise<StoreOutcome> {
  const { previousId, result } = input;
  return outcomeOf(
    await batch(db, [
      ...insertResult(
        db,
        result,
        `EXISTS (SELECT 1 FROM lineages l JOIN results p ON p.id = l.result_id
           WHERE p.id = :previousId AND p.theme_key = :themeKey AND p.state = 'ready')`,
        { previousId },
      ),
      q(
        db,
        `UPDATE lineages SET result_id = :id
         WHERE result_id = :previousId AND EXISTS (SELECT 1 FROM results WHERE id = :id)
           AND EXISTS (SELECT 1 FROM results WHERE id = :previousId AND state = 'ready')`,
        { previousId, id: result.id },
      ),
      readOutcome(db, result),
    ]),
  );
}

/** Codes only: free text could carry a theme name into the logs. */
export type FailureReason =
  | "too_few_papers"
  | "upstream_busy"
  | "checks_failed"
  | "item_blocked"
  | "lost";

/**
 * Ends a build that produced nothing. The count comes back at most
 * REFUNDS_PER_MONTH times per person and month (of the charge, not of today);
 * after that it stays used. Repeating the call changes nothing.
 */
export async function failBuild(
  db: Db,
  input: { buildId: string; reason: FailureReason; now: number },
): Promise<number> {
  const { buildId, reason, now } = input;
  const [, failed] = await batch(db, [
    q(
      db,
      `UPDATE charges SET ${SETTLED_AT}, state = CASE WHEN (
           SELECT count(*) FROM charges c
           WHERE c.provider = charges.provider AND c.subject_hash = charges.subject_hash
             AND c.month = charges.month AND c.state = 'refunded'
         ) < :refunds THEN 'refunded' ELSE 'spent' END
       WHERE state = 'held'
         AND id IN (SELECT id FROM requests WHERE build_id = :buildId AND state = 'building')`,
      { buildId, now, refunds: REFUNDS_PER_MONTH },
    ),
    q(
      db,
      `UPDATE requests SET state = 'failed', reason = :reason, updated_at = :now
       WHERE build_id = :buildId AND state = 'building' RETURNING id`,
      { buildId, reason, now },
    ),
  ]);
  return failed?.length ?? 0;
}
