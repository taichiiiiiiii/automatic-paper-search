import { RESULT_IS_BLOCKED } from "./builds.js";
import { batch, type Db, first, q, rows } from "./db.js";
import { SETTLED_AT_DB } from "./time.js";

/**
 * What a person can do with their own lineages. Every statement here carries
 * `user_id = :userId`; lineages.test.ts fails if one does not. Another
 * person's ID gives exactly what a missing one gives.
 */
export type Visibility =
  | "ready"
  /** The result was stopped, or a removal request applies to it. */
  | "withheld";

/** Safe to send to the owner's browser: no result ID and no file name. */
export interface LineageView {
  id: string;
  title: string;
  stage: "first" | "quick" | "expanded";
  papers: number;
  builtAt: number;
  createdAt: number;
  visibility: Visibility;
}

interface LineageRow {
  id: string;
  title: string;
  stage: LineageView["stage"];
  papers: number;
  built_at: number;
  created_at: number;
  state: string;
  blocked: number;
  manifest_key: string;
  manifest_sha: string;
}

const COLUMNS = `l.id, l.title, r.stage, r.papers, r.built_at, l.created_at, r.state,
  ${RESULT_IS_BLOCKED} AS blocked, r.manifest_key, r.manifest_sha`;

const viewOf = (row: LineageRow): LineageView => ({
  id: row.id,
  title: row.title,
  stage: row.stage,
  papers: row.papers,
  builtAt: row.built_at,
  createdAt: row.created_at,
  visibility: row.state === "ready" && row.blocked === 0 ? "ready" : "withheld",
});

export async function listLineages(db: Db, userId: string): Promise<LineageView[]> {
  const found = await rows<LineageRow>(
    q(
      db,
      `SELECT ${COLUMNS} FROM lineages l JOIN results r ON r.id = l.result_id
       WHERE l.user_id = :userId ORDER BY l.created_at DESC, l.id`,
      { userId },
    ),
  );
  return found.map(viewOf);
}

/**
 * One lineage and, only if it may be shown, where its files are. `file` is
 * for reading R2 in the Worker and never goes into an answer.
 */
export async function openLineage(
  db: Db,
  input: { userId: string; lineageId: string },
): Promise<{
  view: LineageView;
  file: { manifestKey: string; manifestSha: string } | null;
} | null> {
  const row = await first<LineageRow>(
    q(
      db,
      `SELECT ${COLUMNS} FROM lineages l JOIN results r ON r.id = l.result_id
       WHERE l.id = :lineageId AND l.user_id = :userId`,
      input,
    ),
  );
  if (!row) return null;
  const view = viewOf(row);
  return {
    view,
    file:
      view.visibility === "ready"
        ? { manifestKey: row.manifest_key, manifestSha: row.manifest_sha }
        : null,
  };
}

type RequestState = {
  state: "waiting" | "building" | "failed" | "cancelled";
  reason: string | null;
};

export type PageView =
  /** Nothing to show yet. `reason` is set for `failed` only. */
  | ({ id: string; title: string; requestedAt: number } & RequestState)
  /** `rebuild` is the request for a new version, while there is one. */
  | (LineageView & { state: Visibility; rebuild: RequestState | null });

interface PageRow extends LineageRow {
  has_lineage: number;
  request_id: string | null;
  request_state: RequestState["state"];
  request_reason: string | null;
  request_title: string;
  requested_at: number;
}

/**
 * What the page `/my/lineage/?id=` shows, from the request to the finished
 * lineage. One statement, so a build that ends at this moment is seen either
 * before or after, never as missing. Null for a missing ID and for another
 * person's alike.
 *
 * Only `view` goes to the browser. `file` is for reading R2, and `requestId`
 * for `cancelRequest` and the ledger.
 */
export async function openPage(
  db: Db,
  input: { userId: string; lineageId: string },
): Promise<{
  view: PageView;
  file: { manifestKey: string; manifestSha: string } | null;
  requestId: string | null;
} | null> {
  const row = await first<PageRow>(
    q(
      db,
      `SELECT ${COLUMNS}, l.id IS NOT NULL AS has_lineage, w.id AS request_id,
         w.state AS request_state, w.reason AS request_reason, w.title AS request_title,
         w.created_at AS requested_at
       FROM (SELECT :lineageId AS id) p
       LEFT JOIN lineages l ON l.id = p.id AND l.user_id = :userId
       LEFT JOIN results r ON r.id = l.result_id
       LEFT JOIN requests w ON w.lineage_id = p.id AND w.user_id = :userId
       WHERE l.id IS NOT NULL OR w.id IS NOT NULL`,
      input,
    ),
  );
  if (!row) return null;
  const requestId = row.request_id;
  const request = { state: row.request_state, reason: row.request_reason };
  if (row.has_lineage === 0) {
    const { request_title: title, requested_at: requestedAt } = row;
    return {
      view: { id: input.lineageId, title, requestedAt, ...request },
      file: null,
      requestId,
    };
  }
  const view = viewOf(row);
  return {
    view: { ...view, state: view.visibility, rebuild: requestId === null ? null : request },
    file:
      view.visibility === "ready"
        ? { manifestKey: row.manifest_key, manifestSha: row.manifest_sha }
        : null,
    requestId,
  };
}

/**
 * Unreadable from this moment. The month's count does not come back. A rebuild
 * of it goes too, or its end would bring the lineage back under the same ID:
 * an open one is cancelled as `cancelRequest` does, and returned because the
 * caller gives a waiting one's whole-service count back in the ledger.
 */
export async function deleteLineage(
  db: Db,
  input: { userId: string; lineageId: string },
): Promise<{ cancelled: { requestId: string; was: "waiting" | "building" } | null } | null> {
  const [open, , , gone] = await batch(db, [
    q(
      db,
      `SELECT w.id, w.state FROM requests w JOIN lineages l ON l.id = w.lineage_id
       WHERE l.id = :lineageId AND l.user_id = :userId AND w.user_id = :userId
         AND w.state IN ('waiting', 'building')`,
      input,
    ),
    q(
      db,
      `UPDATE charges SET ${SETTLED_AT_DB}, state =
         CASE (SELECT state FROM requests WHERE id = charges.id) WHEN 'waiting' THEN 'released' ELSE 'spent' END
       WHERE state = 'held' AND id IN (
         SELECT w.id FROM requests w JOIN lineages l ON l.id = w.lineage_id
         WHERE l.id = :lineageId AND l.user_id = :userId AND w.user_id = :userId
           AND w.state IN ('waiting', 'building'))`,
      input,
    ),
    q(
      db,
      `DELETE FROM requests WHERE lineage_id = :lineageId AND user_id = :userId
         AND EXISTS (SELECT 1 FROM lineages WHERE id = :lineageId AND user_id = :userId)`,
      input,
    ),
    q(db, "DELETE FROM lineages WHERE id = :lineageId AND user_id = :userId RETURNING id", input),
  ]);
  if (!gone?.[0]) return null;
  const was = open?.[0] as { id: string; state: "waiting" | "building" } | undefined;
  return { cancelled: was ? { requestId: was.id, was: was.state } : null };
}
