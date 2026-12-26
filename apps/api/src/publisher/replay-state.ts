/**
 * design 57 §5.6 (#992, stage 3 acceptance A1): the Publisher DO's record of
 * the replays of GitHub's promote commits P through the Container gate.
 *
 * The replay-verdict job (src/publisher/replay-verdict.ts) re-reads one
 * replay run, compares it with P on GitHub and calls the INTERNAL op
 * `record_replay` (never in the route's PUBLISHER_OPS: no bearer writes a
 * row). One row per P (`replay:<P>`): a second replay of the same P answers
 * `already_applied` and counts nothing, so a re-run can never pick its own
 * result. The counts and the two streaks (`rstats:all`) survive the row
 * bound:
 *
 *   streak        consecutive matches, a masked match (#970: `_quality.json`
 *                 differs only in `generated_at`) included — the A1 number
 *                 when the owner counts masked replays (#875 D1 ★)
 *   streak_exact  consecutive matches with every served byte equal
 *
 * Both are in recording order (the order the operator replays P). A
 * mismatch ends both and raises one `replay_mismatch` alert.
 *
 * Nothing here enqueues a job, writes GitHub or moves a pointer.
 */

import type {
  PublisherState,
  ReplayRecord,
  ReplayStats,
  RuleContext,
  RuleResult,
} from "./rules.js";
import { alert } from "./rules.js";

/** Bound on stored rows (the oldest go first; the counts and streaks stay). */
export const MAX_REPLAYS = 300;
/** Bound on the differing paths a row keeps. */
export const MAX_REPLAY_PATHS = 20;
export const REPLAY_STATS_ALL = "all";
/** Bound on the compact seen-P set (16-hex prefixes, ≈ 19 bytes each). */
export const MAX_REPLAY_SEEN = 2000;
/** #997: bound on the (P, run) keys a gap was already counted for. */
export const MAX_REPLAY_GAP_SEEN = 200;
/** Refusals of the replay-verdict job that are a gap (a replay with no usable verdict). */
const GAP_CODES = new Set([
  "verdict_missing",
  "verdict_invalid",
  "release_without_pass",
  "manifest_key_required",
  "verdict_unchanged",
  "verdict_not_passed",
  "verdict_tip_mismatch",
  "verdict_files_mismatch",
  "manifest_missing",
  "manifest_invalid",
  "object_missing",
  "object_mismatch",
]);
const QUALITY_PATH = "data/published/themes/_quality.json";

const SHA1_RE = /^[0-9a-f]{40}$/;
const SLOT_RE = /^shadow-[01]$/;
const RUN_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const PATH_RE = /^data\/published\/[A-Za-z0-9._/-]{1,300}$/;
const TIERS = ["audited", "unaudited", "blocked"] as const;
const GATES = ["input", "G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10"];
const RECORD_KEYS = [
  "as_of_match",
  "base",
  "compared",
  "differing",
  "differing_count",
  "first_failed",
  "masked",
  "match",
  "match_exact",
  "promoted",
  "run_id",
  "slot",
  "slugs",
  "tier_match",
  "tiers",
  "tree_match",
  "verdict",
].join(",");

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nullableBool = (v: unknown) => v === null || typeof v === "boolean";
const count = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;
const sortedUnique = (xs: readonly string[]) =>
  xs.length === new Set(xs).size && xs.every((x, i) => i === 0 || xs[i - 1]! < x);

/**
 * The row as the job built it, checked field by field (the DO trusts only
 * shapes, never a verdict's meaning): `match` must follow from the parts, so
 * a caller cannot record a "match" over a differing byte or tier.
 */
export function parseReplayRecord(raw: unknown, now: number): ReplayRecord | null {
  if (!isRecord(raw)) return null;
  const r = raw as Record<string, unknown>;
  // `recorded_at` is the DO's own clock, never the caller's.
  if (Object.keys(r).sort().join(",") !== RECORD_KEYS) return null;
  if (typeof r.promoted !== "string" || !SHA1_RE.test(r.promoted)) return null;
  if (typeof r.base !== "string" || !SHA1_RE.test(r.base) || r.base === r.promoted) return null;
  if (typeof r.slot !== "string" || !SLOT_RE.test(r.slot)) return null;
  if (typeof r.run_id !== "string" || !RUN_ID_RE.test(r.run_id)) return null;
  if (r.verdict !== "pass" && r.verdict !== "fail") return null;
  if (
    r.first_failed !== null &&
    !(typeof r.first_failed === "string" && GATES.includes(r.first_failed))
  )
    return null;
  if ((r.verdict === "fail") !== (r.first_failed !== null)) return null;
  if (!Array.isArray(r.slugs) || r.slugs.length === 0 || r.slugs.length > MAX_REPLAY_PATHS)
    return null;
  if (!r.slugs.every((x) => typeof x === "string" && SLUG_RE.test(x))) return null;
  if (!sortedUnique(r.slugs as string[])) return null;
  for (const k of ["tree_match", "tier_match", "as_of_match"] as const)
    if (!nullableBool(r[k])) return null;
  if (!count(r.compared, 100_000) || !count(r.differing_count, 100_000)) return null;
  for (const k of ["differing", "masked"] as const) {
    const xs = r[k];
    if (!Array.isArray(xs) || xs.length > MAX_REPLAY_PATHS) return null;
    if (!xs.every((x) => typeof x === "string" && PATH_RE.test(x) && !x.includes("..")))
      return null;
    if (!sortedUnique(xs as string[])) return null;
  }
  const differing = r.differing as string[];
  const masked = r.masked as string[];
  if (differing.length !== Math.min(r.differing_count as number, MAX_REPLAY_PATHS)) return null;
  if (masked.some((p) => p !== QUALITY_PATH)) return null;
  if (masked.some((p) => differing.includes(p))) return null;
  if (!isRecord(r.tiers)) return null;
  const tiers = r.tiers as Record<string, unknown>;
  if (Object.keys(tiers).sort().join(",") !== (r.slugs as string[]).join(",")) return null;
  for (const t of Object.values(tiers)) {
    if (!isRecord(t) || Object.keys(t).sort().join(",") !== "container,github") return null;
    for (const v of [t.github, t.container])
      if (v !== null && !(typeof v === "string" && (TIERS as readonly string[]).includes(v)))
        return null;
  }
  // A failing verdict has no release: nothing was compared.
  if (
    r.verdict === "fail" &&
    (r.compared !== 0 ||
      r.differing_count !== 0 ||
      masked.length > 0 ||
      r.tree_match !== null ||
      r.tier_match !== null)
  )
    return null;
  // The tier verdict must follow from the tiers (P's row present and equal to the replay's).
  if (
    r.verdict === "pass" &&
    r.tier_match !==
      Object.values(tiers).every((t) => {
        const x = t as { github: unknown; container: unknown };
        return x.github !== null && x.github === x.container;
      })
  )
    return null;
  const match =
    r.verdict === "pass" &&
    r.differing_count === 0 &&
    (r.compared as number) > 0 &&
    r.tier_match === true &&
    r.as_of_match === true;
  if (r.match !== match) return null;
  if (r.match_exact !== (match && masked.length === 0)) return null;
  return {
    promoted: r.promoted,
    base: r.base,
    slot: r.slot,
    run_id: r.run_id,
    recorded_at: now,
    verdict: r.verdict,
    first_failed: r.first_failed as string | null,
    slugs: [...(r.slugs as string[])],
    tree_match: r.tree_match as boolean | null,
    compared: r.compared as number,
    differing: [...differing],
    differing_count: r.differing_count as number,
    masked: [...masked],
    tiers: Object.fromEntries(
      Object.entries(tiers).map(([k, t]) => {
        const x = t as { github: string | null; container: string | null };
        return [k, { github: x.github, container: x.container }];
      }),
    ),
    tier_match: r.tier_match as boolean | null,
    as_of_match: r.as_of_match as boolean | null,
    match,
    match_exact: match && masked.length === 0,
  };
}

const ok = (body: Record<string, unknown> = {}): RuleResult => ({
  status: 200,
  body: { ok: true, ...body },
});
const refuse = (status: number, error: string): RuleResult => ({
  status,
  body: { ok: false, error },
});

const emptyStats = (): ReplayStats => ({
  replayed: 0,
  matched: 0,
  matched_exact: 0,
  matched_masked: 0,
  mismatched: 0,
  streak: 0,
  streak_exact: 0,
  best_streak: 0,
  best_streak_exact: 0,
  gaps: 0,
  seen: [],
  gap_seen: [],
});

const seenKey = (p: string) => p.slice(0, 16);

/**
 * `record_replay` (internal op: only the replay-verdict job calls it, after
 * its own reads). The first row for P is stored and counted; any later one
 * for the same P answers `already_applied` with the stored row (nothing
 * counted again, whatever its run or result).
 */
export function recordReplay(
  s: PublisherState,
  ctx: RuleContext,
  body: Record<string, unknown>,
): RuleResult {
  const rec = parseReplayRecord(body.record, ctx.now);
  if (rec === null) return refuse(400, "bad_replay_record");
  // States stored before #992 have no such tables.
  s.replays ??= {};
  s.replay_stats ??= {};
  const prev = s.replays[rec.promoted];
  if (prev) return ok({ recorded: false, already_applied: true, record: prev });
  const st = { ...emptyStats(), ...(s.replay_stats[REPLAY_STATS_ALL] ?? {}) };
  st.seen = [...(st.seen ?? [])];
  // A P whose row the bound evicted is still counted once.
  if (st.seen.includes(seenKey(rec.promoted)))
    return ok({ recorded: false, already_applied: true, record: null });
  s.replays[rec.promoted] = rec;
  st.seen.push(seenKey(rec.promoted));
  if (st.seen.length > MAX_REPLAY_SEEN) st.seen.splice(0, st.seen.length - MAX_REPLAY_SEEN);
  st.replayed += 1;
  if (rec.match) {
    st.matched += 1;
    if (rec.match_exact) st.matched_exact += 1;
    else st.matched_masked += 1;
    st.streak += 1;
    st.streak_exact = rec.match_exact ? st.streak_exact + 1 : 0;
  } else {
    st.mismatched += 1;
    st.streak = 0;
    st.streak_exact = 0;
  }
  st.best_streak = Math.max(st.best_streak, st.streak);
  st.best_streak_exact = Math.max(st.best_streak_exact, st.streak_exact);
  s.replay_stats[REPLAY_STATS_ALL] = st;
  const rows = Object.values(s.replays);
  if (rows.length > MAX_REPLAYS) {
    rows.sort((a, b) => a.recorded_at - b.recorded_at || (a.promoted < b.promoted ? -1 : 1));
    for (const r of rows.slice(0, rows.length - MAX_REPLAYS)) delete s.replays[r.promoted];
  }
  if (!rec.match) {
    const why = [
      rec.verdict === "fail" ? `the Container gate failed at ${rec.first_failed}` : null,
      rec.differing_count > 0
        ? `${rec.differing_count} served file(s) differ (${rec.differing
            .slice(0, 3)
            .map((p) => p.split("/").slice(-2).join("/"))
            .join(", ")})`
        : null,
      rec.tier_match === false ? "the publication tier differs" : null,
      rec.as_of_match === false ? "as_of differs" : null,
    ]
      .filter((x) => x !== null)
      .join("; ");
    alert(
      s,
      ctx.now,
      "replay_mismatch",
      "shadow",
      `replay of ${rec.promoted.slice(0, 12)} (run ${rec.run_id}): ${why || "not comparable"}; the streak is back to 0`,
    );
  }
  return ok({
    recorded: true,
    already_applied: false,
    match: rec.match,
    match_exact: rec.match_exact,
    streak: st.streak,
    streak_exact: st.streak_exact,
  });
}

/**
 * `record_replay_gap` (internal op: the replay-verdict job, after it refused a
 * replay for want of a usable verdict). Only a fixed set of codes counts;
 * `not_a_replay` (a run that is not P's replay) and the input / GitHub-side
 * refusals record nothing. A bounded counter: it never writes a row or an alert.
 */
export function recordReplayGap(
  s: PublisherState,
  _ctx: RuleContext,
  body: Record<string, unknown>,
): RuleResult {
  if (typeof body.code !== "string" || !GAP_CODES.has(body.code))
    return refuse(400, "bad_replay_gap");
  s.replay_stats ??= {};
  const st = { ...emptyStats(), ...(s.replay_stats[REPLAY_STATS_ALL] ?? {}) };
  // #997: one gap per (P, run): repeating a call (or a made-up run_id again and again)
  // for the same pair must not grow the counter. Without a run_id it counts every call.
  if (typeof body.run_id === "string" && body.run_id.length > 0 && body.run_id.length <= 128) {
    const key = `${typeof body.promoted === "string" ? body.promoted.slice(0, 16) : ""}:${body.run_id}`;
    const gs = [...(st.gap_seen ?? [])];
    if (gs.includes(key)) return ok({ gaps: st.gaps ?? 0, duplicate: true });
    gs.push(key);
    if (gs.length > MAX_REPLAY_GAP_SEEN) gs.splice(0, gs.length - MAX_REPLAY_GAP_SEEN);
    st.gap_seen = gs;
  }
  st.gaps = Math.min((st.gaps ?? 0) + 1, 1_000_000);
  s.replay_stats[REPLAY_STATS_ALL] = st;
  return ok({ gaps: st.gaps });
}

/**
 * `/api/publisher/state` → `replay`: the counts, the streaks (A1), the
 * newest rows, and the promote commits a theme-on-demand run listed
 * (ingest-shadow rows of that source) that no replay has recorded yet.
 */
export function replaySummary(s: PublisherState): Record<string, unknown> {
  const {
    seen,
    gap_seen: _gapSeen,
    ...st
  } = {
    ...emptyStats(),
    ...((s.replay_stats ?? {})[REPLAY_STATS_ALL] ?? {}),
  };
  const replays = s.replays ?? {};
  const rows = Object.values(replays).sort(
    (a, b) => b.recorded_at - a.recorded_at || (a.promoted < b.promoted ? 1 : -1),
  );
  const listed = Object.values(s.ingest_shadows ?? {})
    .filter((r) => r.source === "theme-on-demand")
    .sort((a, b) => a.received_at - b.received_at);
  const pending = [...new Set(listed.map((r) => r.commit))].filter(
    (c) => !replays[c] && !(seen ?? []).includes(seenKey(c)),
  );
  return {
    ...st,
    seen_count: (seen ?? []).length,
    // pending = listed Ps with no row; a P the row bound evicted is not pending.
    pending_count: pending.length,
    pending: pending.slice(-10),
    recent: rows.slice(0, 10).map((r) => ({
      promoted: r.promoted,
      run_id: r.run_id,
      recorded_at: r.recorded_at,
      verdict: r.verdict,
      match: r.match,
      match_exact: r.match_exact,
      masked: r.masked,
      differing_count: r.differing_count,
      tier_match: r.tier_match,
      tree_match: r.tree_match,
    })),
  };
}
