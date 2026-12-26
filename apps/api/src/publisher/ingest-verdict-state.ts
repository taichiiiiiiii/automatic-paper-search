/**
 * design 57 §5.6・§12 PR8e-3c-2 (#968, stage 3): the Publisher DO's side of
 * the Container ingest verdict.
 *
 * `record_ingest_verdict` (an INTERNAL op: only the operator route's job
 * calls it, holding the lease of the claimed ingest item) is the one place
 * where the ingest cursor may advance for a Container verdict. In ONE
 * transaction it
 *
 *   1. checks the binding against the DO's OWN cursor: the verdict's
 *      `cursor` (= its `base`) must equal the stored `cursor[shadow]`
 *      exactly — never the start body's or gate.json's word alone — so a
 *      newer-but-valid cursor, an unrelated one, or `cursor == T` while the
 *      DO is elsewhere are all refused (`cursor_mismatch`) and the cursor
 *      stays where it was;
 *   2. ends the job: `committed` = flip the job's committed cf/shadow
 *      version (the CAS on the claim's epoch; the flip moves the cursor to
 *      T, §5.4) then `done`; `unchanged` = `done(unchanged)` at T (cf/shadow
 *      already serves T's P; the cursor moves to T);
 *   3. stores the verdict (`iverdict:<run_id>`, bounded) and writes it onto
 *      every ingest-shadow row of commit T, replacing the runner's
 *      self-reported rebuild half (kept in `runner_report`) and moving the
 *      cumulative counts by the row's change.
 *
 * If any step refuses, none of the steps' writes land (they run on a copy
 * of the state); the caller ends the item `failed` and the cursor stays.
 */

import {
  containerVerdictJob,
  done,
  flip,
  type IngestContainerVerdict,
  type IngestShadowRecord,
  type IngestShadowStats,
  latestLiveLedger,
  leasedItem,
  type PublisherState,
  pointerOf,
  type RuleContext,
  type RuleResult,
  settleRepairRebuilds,
  type VersionRow,
} from "./rules.js";

/** Bound on stored verdicts (the oldest go first). */
export const MAX_INGEST_VERDICTS = 300;
/** Bound on the removed paths / removed_by entries one verdict keeps. */
export const MAX_VERDICT_REMOVED = 50;

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;

const refuse = (
  status: number,
  error: string,
  extra: Record<string, unknown> = {},
): RuleResult => ({
  status,
  body: { ok: false, error, ...extra },
});

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isStr = (v: unknown, max = 512): v is string => typeof v === "string" && v.length <= max;

function parseRemovedBy(raw: unknown): IngestContainerVerdict["removed_by"] | null {
  if (!Array.isArray(raw) || raw.length > MAX_VERDICT_REMOVED) return null;
  const out: IngestContainerVerdict["removed_by"] = [];
  for (const r of raw) {
    if (!isRecord(r) || !isStr(r.path) || r.landed !== null) return null;
    if (r.app !== null && typeof r.app !== "boolean") return null;
    let commit: IngestContainerVerdict["removed_by"][number]["commit"] = null;
    if (r.commit !== null) {
      const c = r.commit;
      if (
        !isRecord(c) ||
        typeof c.sha !== "string" ||
        !SHA1_RE.test(c.sha) ||
        !isStr(c.author, 256) ||
        !isStr(c.author_email, 256) ||
        typeof c.app !== "boolean"
      )
        return null;
      commit = { sha: c.sha, author: c.author, author_email: c.author_email, app: c.app };
    }
    // An entry nobody looked up says "unknown", never "not the App".
    if (commit === null && r.app !== null) return null;
    out.push({ path: r.path, commit, landed: null, app: r.app as boolean | null });
  }
  return out;
}

/** The verdict as the job sends it (without outcome / ids / time: the DO sets those). */
export type IngestVerdictInput = Omit<
  IngestContainerVerdict,
  "outcome" | "version_id" | "commit_sha" | "recorded_at"
>;

export function parseIngestVerdictInput(raw: unknown): IngestVerdictInput | null {
  if (!isRecord(raw)) return null;
  const v = raw;
  if (!isStr(v.run_id) || !RUN_ID_RE.test(v.run_id)) return null;
  if (!isStr(v.slot, 32) || !isStr(v.manifest_key, 256)) return null;
  for (const k of ["tip", "cursor", "tree"] as const) {
    if (typeof v[k] !== "string" || !SHA1_RE.test(v[k] as string)) return null;
  }
  if (typeof v.files_sha256 !== "string" || !SHA256_RE.test(v.files_sha256)) return null;
  if (
    !Array.isArray(v.aggregate_changes) ||
    v.aggregate_changes.length > 16 ||
    !v.aggregate_changes.every((p) => isStr(p))
  )
    return null;
  if (typeof v.rebuild_match !== "boolean") return null;
  if (v.rebuild_match !== (v.aggregate_changes.length === 0)) return null;
  if (
    !Array.isArray(v.removed) ||
    v.removed.length > MAX_VERDICT_REMOVED ||
    !v.removed.every((p) => isStr(p))
  )
    return null;
  if (
    typeof v.removed_count !== "number" ||
    !Number.isInteger(v.removed_count) ||
    v.removed_count < v.removed.length
  )
    return null;
  const removedBy = parseRemovedBy(v.removed_by);
  if (removedBy === null || typeof v.removed_by_known !== "boolean") return null;
  return {
    run_id: v.run_id,
    slot: v.slot,
    manifest_key: v.manifest_key,
    tip: v.tip as string,
    cursor: v.cursor as string,
    tree: v.tree as string,
    files_sha256: v.files_sha256,
    aggregate_changes: [...(v.aggregate_changes as string[])],
    rebuild_match: v.rebuild_match,
    removed: [...(v.removed as string[])],
    removed_count: v.removed_count,
    removed_by: removedBy,
    removed_by_known: v.removed_by_known,
  };
}

export interface RecordIngestVerdictRequest {
  lease_id: string;
  outcome: "committed" | "unchanged";
  /** For `committed`: the job's committed version and the claim's epoch (flip CAS). */
  version_id?: string;
  expected_epoch?: number;
  verdict: unknown;
}

function bumpStats(
  s: PublisherState,
  key: string,
  before: boolean | null,
  after: boolean | null,
  maskedBefore: boolean,
): void {
  const st: IngestShadowStats | undefined = s.ingest_stats[key];
  if (!st) return;
  const measured = (after !== null ? 1 : 0) - (before !== null ? 1 : 0);
  const matched = (after === true ? 1 : 0) - (before === true ? 1 : 0);
  const next: IngestShadowStats = {
    ...st,
    measured: Math.max(0, st.measured + measured),
    matched: Math.max(0, st.matched + matched),
  };
  // #966's `matched_masked` (a subset of `matched`) counted this row through
  // the runner's masked match; the Container's verdict takes it out of there.
  if (maskedBefore && typeof st.matched_masked === "number")
    next.matched_masked = Math.max(0, st.matched_masked - 1);
  s.ingest_stats[key] = next;
}

/**
 * Writes a stored verdict onto one ingest-shadow row of its commit: the
 * rebuild half becomes the Container's, the runner's report stays in
 * `runner_report`, and the counts move by the row's change. A row that
 * already carries this run's verdict is left alone.
 */
export function applyVerdictToRow(
  s: PublisherState,
  row: IngestShadowRecord,
  v: IngestContainerVerdict,
): boolean {
  if (row.commit !== v.tip) return false;
  if (row.container_verdict?.run_id === v.run_id) return false;
  const before = row.match;
  const maskedBefore =
    row.runner_report === undefined &&
    before === true &&
    Object.values(row.github.aggregates ?? {}).includes("match_masked");
  row.runner_report ??= {
    aggregates: row.github.aggregates,
    rebuild_match: row.rebuild_match,
    match: row.match,
  };
  row.container_verdict = {
    run_id: v.run_id,
    cursor: v.cursor,
    rebuild_match: v.rebuild_match,
    aggregate_changes: [...v.aggregate_changes],
    outcome: v.outcome,
    version_id: v.version_id,
    commit_sha: v.commit_sha,
    recorded_at: v.recorded_at,
  };
  row.rebuild_match = v.rebuild_match;
  row.match =
    row.publisher.on_develop === false
      ? false
      : row.tree_match === null
        ? null
        : row.tree_match && v.rebuild_match;
  bumpStats(s, "all", before, row.match, maskedBefore);
  bumpStats(s, row.source, before, row.match, maskedBefore);
  return true;
}

/** #968: a newly recorded ingest-shadow row picks up a verdict already stored for its commit. */
export function applyStoredVerdicts(s: PublisherState, row: IngestShadowRecord): void {
  const verdicts = Object.values(s.ingest_verdicts ?? {})
    .filter((v) => v.tip === row.commit)
    .sort((a, b) => a.recorded_at - b.recorded_at);
  const latest = verdicts[verdicts.length - 1];
  if (latest) applyVerdictToRow(s, row, latest);
}

export function recordIngestVerdict(
  s: PublisherState,
  ctx: RuleContext,
  req: RecordIngestVerdictRequest,
): RuleResult {
  // All or nothing: the steps run on a copy, which replaces the state only
  // when every step succeeded (a flip followed by a refusal leaves no trace).
  const w = structuredClone(s);
  const r = recordOn(w, ctx, req);
  if (r.status === 200) Object.assign(s, w);
  return r;
}

/**
 * #973 (d): `flipped` was built on a stranded commit (X' [X, T]) and serves
 * T's whole P, so X's committed-but-never-flipped version is settled with no
 * rebuild (it is not a refusal: the flipped commit replaces it), and so is
 * the rebuild its refused repair queued when the repair came first. A run
 * stranded more than once leaves a chain; it is walked through the ingest
 * versions that never flipped. Past the first step only ingest versions are
 * settled: a committed version of another kind stays for the repair, which
 * supersedes it with a rebuild.
 *
 * #986 2: an abandoned ingest version whose commit is on the ref (S6: the
 * ref update landed, the answer was lost, `ref_observed` found it and queued
 * a rebuild) is a link of the chain too. `flipped` serves T's whole P over
 * it exactly as over a stranded committed ingest, so the rebuild its finding
 * asked for is settled with the others and the walk goes on below it
 * (before, the walk stopped there and the repair rebuilds of the versions
 * below stayed pending). An abandoned version of another kind (a theme
 * build's bytes) still stops the walk and keeps its rebuild.
 */
function settleStranded(s: PublisherState, ctx: RuleContext, flipped: VersionRow): void {
  const parentOf = (sha: string | null): string | undefined =>
    sha === null ? undefined : s.ledger[sha]?.parent_shas[0];
  const settled: string[] = [];
  const abandonedOnRef: string[] = [];
  const seen = new Set<string>();
  let sha = parentOf(flipped.publisher_commit);
  let first = true;
  while (sha !== undefined && !seen.has(sha)) {
    seen.add(sha);
    let stranded = false;
    for (const old of Object.values(s.versions)) {
      if (
        old.version_id === flipped.version_id ||
        old.channel !== flipped.channel ||
        old.publisher_commit !== sha
      )
        continue;
      if (old.state === "committed" && (first || old.kind === "ingest")) old.state = "superseded";
      if (old.kind === "ingest" && old.state === "superseded" && old.flipped_at === null) {
        settled.push(old.version_id);
        stranded = true;
      } else if (
        old.kind === "ingest" &&
        old.state === "abandoned" &&
        old.flipped_at === null &&
        s.ledger[sha]?.state === "on_ref"
      ) {
        abandonedOnRef.push(old.version_id);
        stranded = true;
      }
    }
    sha = stranded ? parentOf(sha) : undefined;
    first = false;
  }
  if (settled.length > 0 || abandonedOnRef.length > 0)
    settleRepairRebuilds(s, ctx.now, flipped.channel, settled, abandonedOnRef);
}

function recordOn(
  s: PublisherState,
  ctx: RuleContext,
  req: RecordIngestVerdictRequest,
): RuleResult {
  const item = leasedItem(s, req.lease_id, ctx.now);
  if (!item) return refuse(409, "stale_lease");
  if (item.kind !== "ingest" || item.channel !== "shadow") return refuse(409, "not_an_ingest_job");
  // #986 1: a verdict is recorded only for a job the DO marked as a Container job.
  if (!containerVerdictJob(item)) return refuse(409, "not_a_container_job");
  const v = parseIngestVerdictInput(req.verdict);
  if (v === null) return refuse(400, "bad_verdict");
  // The verdict is about this item's run (its payload, set at enqueue).
  if (
    item.payload.run_id !== v.run_id ||
    item.payload.slot !== v.slot ||
    item.payload.manifest_key !== v.manifest_key
  )
    return refuse(409, "verdict_of_another_run");
  s.ingest_verdicts ??= {};
  if (s.ingest_verdicts[v.run_id]) return refuse(409, "verdict_already_recorded");
  // (1) The binding, against the DO's own cursor at the moment it moves.
  const stored = s.cursor[item.channel] ?? null;
  if (stored === null) return refuse(409, "cursor_unset");
  if (v.cursor !== stored) {
    return refuse(409, "cursor_mismatch", { cursor: stored, verdict_cursor: v.cursor });
  }
  // (2) End the job.
  let versionId: string | null = null;
  let commitSha: string | null = null;
  if (req.outcome === "committed") {
    const ver = typeof req.version_id === "string" ? s.versions[req.version_id] : undefined;
    if (!ver || ver.queue_item_id !== item.item_id || ver.kind !== "ingest")
      return refuse(409, "unknown_version");
    if (ver.base_tip !== v.tip || ver.gate?.tip !== v.tip || ver.gate?.tree !== v.tree)
      return refuse(409, "version_not_of_verdict");
    if (ver.gate?.files_sha256 !== v.files_sha256) return refuse(409, "version_not_of_verdict");
    const f = flip(s, ctx, req.lease_id, {
      version_id: ver.version_id,
      expected_epoch: typeof req.expected_epoch === "number" ? req.expected_epoch : -1,
    });
    if (f.status !== 200) return f;
    if (s.cursor[item.channel] !== v.tip) {
      // advanceCursor refused (the ledger parent is not T): never end `done` then.
      return refuse(409, "cursor_not_advanced");
    }
    settleStranded(s, ctx, ver);
    const d = done(s, ctx, req.lease_id, { outcome: "done" });
    if (d.status !== 200) return d;
    versionId = ver.version_id;
    commitSha = ver.publisher_commit;
  } else if (req.outcome === "unchanged") {
    // #973 1c: "unchanged" was measured against the ref's tip; it must hold against the
    // version the pointer serves. A shadow version committed but not flipped, or a pointer
    // that is not on the newest live Publisher commit, means the ref is ahead of the pointer.
    const ptr = pointerOf(s, item.channel);
    const pv = ptr.version_id === null ? undefined : s.versions[ptr.version_id];
    const newest = latestLiveLedger(s, item.channel);
    const unflipped = Object.values(s.versions).some(
      (x) => x.channel === item.channel && x.state === "committed",
    );
    if (
      unflipped ||
      (newest !== null && (pv === undefined || pv.publisher_commit !== newest.commit_sha))
    ) {
      return refuse(409, "shadow_ref_ahead_of_pointer");
    }
    // #973 5: v.cursor equals the stored cursor (checked above); the job compared it with T.
    const d = done(s, ctx, req.lease_id, {
      outcome: "unchanged",
      tip: v.tip,
      cursor_from: v.cursor,
    });
    if (d.status !== 200) return d;
  } else {
    return refuse(400, "bad_outcome");
  }
  // (3) Store and apply.
  const verdict: IngestContainerVerdict = {
    ...v,
    outcome: req.outcome,
    version_id: versionId,
    commit_sha: commitSha,
    recorded_at: ctx.now,
  };
  s.ingest_verdicts[v.run_id] = verdict;
  const all = Object.values(s.ingest_verdicts);
  if (all.length > MAX_INGEST_VERDICTS) {
    all.sort((a, b) => a.recorded_at - b.recorded_at || (a.run_id < b.run_id ? -1 : 1));
    for (const old of all.slice(0, all.length - MAX_INGEST_VERDICTS))
      delete s.ingest_verdicts[old.run_id];
  }
  let rows = 0;
  for (const row of Object.values(s.ingest_shadows ?? {})) {
    if (applyVerdictToRow(s, row, verdict)) rows += 1;
  }
  return {
    status: 200,
    body: { ok: true, cursor: s.cursor[item.channel], outcome: req.outcome, rows, verdict },
  };
}

/** `/api/publisher/state` → `ingest_verdicts`: the count and the latest 10. */
export function ingestVerdictSummary(s: PublisherState): Record<string, unknown> {
  const all = Object.values(s.ingest_verdicts ?? {});
  return {
    count: all.length,
    recent: all
      .sort((a, b) => b.recorded_at - a.recorded_at)
      .slice(0, 10)
      .map((v) => ({
        run_id: v.run_id,
        tip: v.tip,
        cursor: v.cursor,
        outcome: v.outcome,
        rebuild_match: v.rebuild_match,
        aggregate_changes: v.aggregate_changes,
        removed_count: v.removed_count,
        removed_by_known: v.removed_by_known,
        commit_sha: v.commit_sha,
        recorded_at: v.recorded_at,
      })),
  };
}
