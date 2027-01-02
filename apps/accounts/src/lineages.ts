import { RESULT_IS_BLOCKED } from "./builds.js";
import { type Db, first, q, rows } from "./db.js";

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

/** Unreadable from this moment. The month's count does not come back. */
export async function deleteLineage(
  db: Db,
  input: { userId: string; lineageId: string },
): Promise<boolean> {
  const gone = await first(
    q(db, "DELETE FROM lineages WHERE id = :lineageId AND user_id = :userId RETURNING id", input),
  );
  return gone !== null;
}
