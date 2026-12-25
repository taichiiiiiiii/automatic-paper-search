/**
 * design 57 §5.6・§12 PR8e-3b (#964, stage 3): the ingest shadows.
 *
 * The GitHub writers that stay on GitHub in stages 3–5 (`regen-themes`,
 * `theme-feeds`, `collect-weekly`; D-56-16 ★a) post the develop commit they
 * pushed to `POST /api/publisher-jobs/ingest` (src/routes/publisher-jobs.ts),
 * in shadow mode only (repo variable `PAPERPILOT_INGEST_SHADOW=on`, a side
 * job that the release never waits for). The notice carries numbers and hex
 * only:
 *
 *   served_blobs_sha256  sha256 of `servedFilesDigestText({path: git blob id})`
 *                        over the commit's served files P
 *   aggregates           the three aggregates rebuilt from the commit's own
 *                        tree at its as_of by the Publisher's code
 *                        (apps/pipeline aggregateRepro.ts `current`): match /
 *                        mismatch / missing per file
 *
 * The Worker then reads the commit itself with the App's `contents: read`
 * token (reachable from develop, its served blobs digest) and records ONE
 * row in the Publisher DO (`record_ingest_shadow`, an internal op: the
 * route's bearer cannot write rows). `match` is the ingest-shadow match of
 * §5.6 — "no diff, so no commit and `data_commit` = T" — measured as: on
 * develop ∧ the Worker's digest = the writer's ∧ every aggregate rebuilt to
 * the same bytes. The full ingest job (the gate's `--mode ingest` in the
 * Container and the cf/shadow commit) is PR8e-3c; until then the rebuild
 * half of `match` runs on the GitHub runner (same code, the writer's own
 * report), and the Worker checks only the bytes and the reachability.
 *
 * Nothing here enqueues a job, writes GitHub or moves a pointer.
 */

import { INGEST_SHADOW_SCHEMA, INGEST_SHADOW_SOURCES } from "@paperpilot/core/publisher-app";
import { SERVED_EXACT_PATHS } from "@paperpilot/core/served-paths";
import { applyStoredVerdicts } from "./ingest-verdict-state.js";
import {
  type AggregateVerdict,
  alert,
  type IngestShadowRecord,
  type IngestShadowStats,
  type PublisherState,
  type RuleContext,
  type RuleResult,
} from "./rules.js";

export { INGEST_SHADOW_SCHEMA };
/** The GitHub writers that post ingest shadows (design 57 §2.2, §5.6). */
export const INGEST_SOURCES = INGEST_SHADOW_SOURCES;
export type IngestSource = (typeof INGEST_SOURCES)[number];
/** Bound on stored rows (the oldest go first; the cumulative counts stay). */
export const MAX_INGEST_SHADOWS = 300;
/** #966: one source may post at most this many new rows per hour (more: 429). */
export const INGEST_SOURCE_HOURLY_CAP = 20;
const HOUR_MS = 3_600_000;
/** #966: this many unmeasured rows in a row (per source) raise one alert. */
export const INGEST_UNMEASURED_ALERT_STREAK = 3;
/** The stats row of all sources together. */
export const INGEST_STATS_ALL = "all";

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const RUN_ID_RE = /^[0-9]{1,20}$/;
const CODE_RE = /^[a-z0-9_]{1,64}$/;
const AS_OF_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{8,15}(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const VERDICTS: readonly AggregateVerdict[] = ["match", "match_masked", "mismatch", "missing"];
const NOTICE_KEYS = [
  "aggregates",
  "as_of",
  "commit",
  "error",
  "run_attempt",
  "run_id",
  "schema",
  "served_blobs_sha256",
  "served_files",
  "source",
].join(",");

/** What a GitHub writer posts (validated; unknown keys are refused). */
export interface IngestNotice {
  schema: typeof INGEST_SHADOW_SCHEMA;
  source: IngestSource;
  run_id: string;
  run_attempt: number;
  commit: string;
  served_blobs_sha256: string;
  served_files: number;
  as_of: string | null;
  aggregates: Record<string, AggregateVerdict> | null;
  error: string | null;
}

/** What the Worker read itself (src/routes/publisher-jobs.ts `measureIngestCommit`). */
export interface IngestPublisherSide {
  on_develop: boolean | null;
  served_blobs_sha256: string | null;
  served_files: number | null;
  error: string | null;
}

/** A refusal with a short, secret-free code (the route's `error`). */
export class IngestNoticeRefusal extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "IngestNoticeRefusal";
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isCount = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;

export function parseIngestNotice(raw: unknown): IngestNotice {
  const no = (code: string): never => {
    throw new IngestNoticeRefusal(code);
  };
  if (!isRecord(raw)) no("invalid_body");
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).sort().join(",") !== NOTICE_KEYS) no("invalid_body");
  if (r.schema !== INGEST_SHADOW_SCHEMA) no("bad_schema");
  if (typeof r.source !== "string" || !(INGEST_SOURCES as readonly string[]).includes(r.source))
    no("bad_source");
  if (typeof r.run_id !== "string" || !RUN_ID_RE.test(r.run_id)) no("bad_run_id");
  if (!isCount(r.run_attempt, 100) || r.run_attempt < 1) no("bad_run_attempt");
  if (typeof r.commit !== "string" || !SHA1_RE.test(r.commit)) no("bad_commit");
  if (typeof r.served_blobs_sha256 !== "string" || !SHA256_RE.test(r.served_blobs_sha256))
    no("bad_served_blobs_sha256");
  if (!isCount(r.served_files, 100_000)) no("bad_served_files");
  if (r.as_of !== null && (typeof r.as_of !== "string" || !AS_OF_RE.test(r.as_of))) no("bad_as_of");
  if (r.error !== null && (typeof r.error !== "string" || !CODE_RE.test(r.error))) no("bad_error");
  let aggregates: Record<string, AggregateVerdict> | null = null;
  if (r.aggregates !== null) {
    if (!isRecord(r.aggregates)) no("bad_aggregates");
    const a = r.aggregates as Record<string, unknown>;
    const keys = Object.keys(a).sort();
    if (keys.join("\n") !== [...SERVED_EXACT_PATHS].sort().join("\n")) no("bad_aggregates");
    for (const k of keys) {
      if (!(VERDICTS as readonly unknown[]).includes(a[k])) no("bad_aggregates");
      // #971 4: only `themes/_quality.json` (generated_at) has a masked comparison.
      if (a[k] === "match_masked" && !k.endsWith("/themes/_quality.json")) no("bad_aggregates");
    }
    aggregates = Object.fromEntries(keys.map((k) => [k, a[k] as AggregateVerdict]));
  }
  // A rebuild that failed has no verdicts; one that ran has no error.
  if ((aggregates === null) === (r.error === null)) no("bad_aggregates");
  return {
    schema: INGEST_SHADOW_SCHEMA,
    source: r.source as IngestSource,
    run_id: r.run_id as string,
    run_attempt: r.run_attempt as number,
    commit: r.commit as string,
    served_blobs_sha256: r.served_blobs_sha256 as string,
    served_files: r.served_files as number,
    as_of: r.as_of as string | null,
    aggregates,
    error: r.error as string | null,
  };
}

function parsePublisherSide(raw: unknown): IngestPublisherSide | null {
  if (!isRecord(raw)) return null;
  const { on_develop, served_blobs_sha256, served_files, error } = raw;
  if (on_develop !== null && typeof on_develop !== "boolean") return null;
  if (
    served_blobs_sha256 !== null &&
    (typeof served_blobs_sha256 !== "string" || !SHA256_RE.test(served_blobs_sha256))
  )
    return null;
  if (served_files !== null && !isCount(served_files, 100_000)) return null;
  if (error !== null && (typeof error !== "string" || !CODE_RE.test(error))) return null;
  return {
    on_develop: on_develop as boolean | null,
    served_blobs_sha256: served_blobs_sha256 as string | null,
    served_files: served_files as number | null,
    error: error as string | null,
  };
}

export const ingestShadowKey = (n: Pick<IngestNotice, "source" | "run_id" | "run_attempt">) =>
  `${n.source}:${n.run_id}:${n.run_attempt}`;

/**
 * The three verdicts of one row: `tree_match` (the Worker's served blobs
 * digest = the writer's), `rebuild_match` (every aggregate `match`), and
 * `match` (on develop ∧ both). Null = that side was not measured.
 */
export function ingestMatch(
  n: IngestNotice,
  p: IngestPublisherSide,
): Pick<IngestShadowRecord, "tree_match" | "rebuild_match" | "match"> {
  const rebuild_match =
    n.aggregates === null
      ? null
      : Object.values(n.aggregates).every((v) => v === "match" || v === "match_masked");
  if (p.on_develop === false) return { tree_match: null, rebuild_match, match: false };
  const tree_match =
    p.on_develop === true && p.served_blobs_sha256 !== null
      ? p.served_blobs_sha256 === n.served_blobs_sha256
      : null;
  const match = tree_match === null || rebuild_match === null ? null : tree_match && rebuild_match;
  return { tree_match, rebuild_match, match };
}

const ok = (body: Record<string, unknown> = {}): RuleResult => ({
  status: 200,
  body: { ok: true, ...body },
});
const refuse = (status: number, error: string): RuleResult => ({
  status,
  body: { ok: false, error },
});

function bump(
  s: PublisherState,
  key: string,
  measured: boolean,
  matched: boolean,
  masked: boolean,
): void {
  const st: IngestShadowStats = s.ingest_stats[key] ?? { received: 0, measured: 0, matched: 0 };
  s.ingest_stats[key] = {
    ...st,
    received: st.received + 1,
    measured: st.measured + (measured ? 1 : 0),
    matched: st.matched + (matched ? 1 : 0),
    ...(matched && masked ? { matched_masked: (st.matched_masked ?? 0) + 1 } : {}),
  };
}

/** New rows of `source` in the last hour (the cap's window). */
function recentRows(s: PublisherState, source: string, now: number): number {
  return Object.values(s.ingest_shadows ?? {}).filter(
    (r) => r.source === source && r.received_at > now - HOUR_MS,
  ).length;
}

/**
 * #966 (low): `precheck_ingest_shadow` (internal, read-only). The route asks
 * BEFORE it spends GitHub reads on `measureIngestCommit`: a key already
 * stored (a duplicate, or a conflict) or a source over its hourly cap is
 * answered by `record_ingest_shadow` without the Worker's side measured.
 */
export function precheckIngestShadow(
  s: PublisherState,
  ctx: RuleContext,
  body: Record<string, unknown>,
): RuleResult {
  let n: IngestNotice;
  try {
    n = parseIngestNotice(body.notice);
  } catch (err) {
    return refuse(400, err instanceof IngestNoticeRefusal ? err.code : "invalid_body");
  }
  if (s.ingest_shadows?.[ingestShadowKey(n)]) return ok({ skip: "duplicate" });
  if (recentRows(s, n.source, ctx.now) >= INGEST_SOURCE_HOURLY_CAP) {
    return ok({ skip: "rate_limited" });
  }
  return ok({ skip: null });
}

/**
 * `record_ingest_shadow` (internal op: only the ingest route calls it, after
 * its own reads): stores one row per writer run attempt. The same notice
 * again is a no-op (`duplicate`); a different notice under the same key is
 * refused (409). A measured mismatch raises a `ingest_shadow_mismatch` alert.
 */
export function recordIngestShadow(
  s: PublisherState,
  ctx: RuleContext,
  body: Record<string, unknown>,
): RuleResult {
  let n: IngestNotice;
  try {
    n = parseIngestNotice(body.notice);
  } catch (err) {
    return refuse(400, err instanceof IngestNoticeRefusal ? err.code : "invalid_body");
  }
  const p = parsePublisherSide(body.publisher);
  if (p === null) return refuse(400, "bad_publisher_side");
  // States stored before #964 have no such tables.
  s.ingest_shadows ??= {};
  s.ingest_stats ??= {};
  const key = ingestShadowKey(n);
  const prev = s.ingest_shadows[key];
  if (prev) {
    const same =
      prev.commit === n.commit &&
      JSON.stringify(prev.github) ===
        JSON.stringify({
          served_blobs_sha256: n.served_blobs_sha256,
          served_files: n.served_files,
          as_of: n.as_of,
          aggregates: n.aggregates,
          error: n.error,
        });
    if (!same) return refuse(409, "ingest_shadow_conflict");
    return ok({ recorded: false, duplicate: true, record: prev });
  }
  // #971 1: the route skipped the Worker's reads because the key was stored (or the source
  // capped) at precheck time; the row is gone / the window moved since. Storing it would
  // count an unmeasured row the Worker never tried to measure: refuse, store and bump nothing.
  if (
    p.error === "precheck_skipped" &&
    recentRows(s, n.source, ctx.now) < INGEST_SOURCE_HOURLY_CAP
  ) {
    return refuse(409, "ingest_precheck_stale");
  }
  if (recentRows(s, n.source, ctx.now) >= INGEST_SOURCE_HOURLY_CAP) {
    // #966: counted per source (and in all); one alert per source per hour window.
    for (const k of [INGEST_STATS_ALL, n.source]) {
      const cur: IngestShadowStats = s.ingest_stats[k] ?? { received: 0, measured: 0, matched: 0 };
      s.ingest_stats[k] = { ...cur, rate_limited: (cur.rate_limited ?? 0) + 1 };
    }
    const lim = s.ingest_stats[n.source]!;
    if (lim.rate_limit_alert_at === undefined || ctx.now - lim.rate_limit_alert_at >= HOUR_MS) {
      lim.rate_limit_alert_at = ctx.now;
      alert(
        s,
        ctx.now,
        "ingest_shadow_rate_limited",
        "shadow",
        `${n.source}: over ${INGEST_SOURCE_HOURLY_CAP} new ingest shadows an hour (${lim.rate_limited} refused so far; further alerts wait for the next hour)`,
      );
    }
    return refuse(429, "ingest_shadow_rate_limited");
  }
  const m = ingestMatch(n, p);
  const record: IngestShadowRecord = {
    key,
    source: n.source,
    run_id: n.run_id,
    run_attempt: n.run_attempt,
    commit: n.commit,
    received_at: ctx.now,
    github: {
      served_blobs_sha256: n.served_blobs_sha256,
      served_files: n.served_files,
      as_of: n.as_of,
      aggregates: n.aggregates,
      error: n.error,
    },
    publisher: p,
    ...m,
  };
  s.ingest_shadows[key] = record;
  const measured = m.match !== null;
  const masked = Object.values(n.aggregates ?? {}).includes("match_masked");
  bump(s, INGEST_STATS_ALL, measured, m.match === true, masked);
  bump(s, n.source, measured, m.match === true, masked);
  const rows = Object.values(s.ingest_shadows);
  if (rows.length > MAX_INGEST_SHADOWS) {
    rows.sort((a, b) => a.received_at - b.received_at || (a.key < b.key ? -1 : 1));
    for (const r of rows.slice(0, rows.length - MAX_INGEST_SHADOWS)) delete s.ingest_shadows[r.key];
  }
  const st = s.ingest_stats[n.source]!;
  // #966: one alert per (source, reason) until a matching row arrives.
  if (m.match === true) {
    delete st.open_mismatch;
    delete st.first_mismatch_commit;
    delete st.latest_mismatch_commit;
  } else if (m.match === false || m.rebuild_match === false) {
    st.first_mismatch_commit ??= n.commit;
    st.latest_mismatch_commit = n.commit;
    const reasons = [
      p.on_develop === false ? "commit_not_on_develop" : null,
      m.tree_match === false ? "served_blobs_differ" : null,
      m.rebuild_match === false ? "aggregates_mismatch" : null,
    ].filter((x): x is string => x !== null);
    const open = new Set(st.open_mismatch ?? []);
    if (reasons.some((r) => !open.has(r))) {
      for (const r of reasons) open.add(r);
      st.open_mismatch = [...open].sort();
      const why = [
        p.on_develop === false ? "commit not on develop" : null,
        m.tree_match === false ? "served blobs differ" : null,
        m.rebuild_match === false
          ? `aggregates: ${Object.entries(n.aggregates ?? {})
              .filter(([, v]) => v !== "match" && v !== "match_masked")
              .map(([k, v]) => `${k.split("/").pop()}=${v}`)
              .join(",")}`
          : null,
      ]
        .filter((x) => x !== null)
        .join("; ");
      alert(
        s,
        ctx.now,
        "ingest_shadow_mismatch",
        "shadow",
        `${n.source} run ${n.run_id}/${n.run_attempt} ${n.commit.slice(0, 12)}: ${why} (further alerts for these reasons wait for a matching row)`,
      );
    }
  }
  // #966: silent failures — consecutive unmeasured rows, one alert per streak.
  if (m.match === null) {
    const error = p.error ?? n.error;
    st.last_error = error;
    st.unmeasured_streak = (st.unmeasured_streak ?? 0) + 1;
    if (st.unmeasured_streak >= INGEST_UNMEASURED_ALERT_STREAK && !st.unmeasured_alerted) {
      st.unmeasured_alerted = true;
      alert(
        s,
        ctx.now,
        "ingest_shadow_unmeasured",
        "shadow",
        `${n.source}: ${st.unmeasured_streak} unmeasured ingest shadows in a row (last error ${error ?? "none"})`,
      );
    }
  } else {
    delete st.unmeasured_streak;
    delete st.unmeasured_alerted;
  }
  // #968: a Container verdict already accepted for this commit replaces the rebuild half.
  applyStoredVerdicts(s, record);
  return ok({
    recorded: true,
    duplicate: false,
    key,
    match: m.match,
    tree_match: m.tree_match,
    rebuild_match: m.rebuild_match,
  });
}

const rate = (st: IngestShadowStats | undefined) =>
  st && st.measured > 0 ? st.matched / st.measured : null;

/** `/api/publisher/state` → `ingest_shadow`: the counts, the match rate per source, the latest rows. */
export function ingestShadowSummary(s: PublisherState): Record<string, unknown> {
  const stats = s.ingest_stats ?? {};
  const all = stats[INGEST_STATS_ALL] ?? { received: 0, measured: 0, matched: 0 };
  const recent = Object.values(s.ingest_shadows ?? {})
    .sort((a, b) => b.received_at - a.received_at || (a.key < b.key ? 1 : -1))
    .slice(0, 10)
    .map((r) => ({
      key: r.key,
      commit: r.commit,
      received_at: r.received_at,
      match: r.match,
      tree_match: r.tree_match,
      rebuild_match: r.rebuild_match,
      error: r.publisher.error ?? r.github.error,
    }));
  return {
    ...all,
    match_rate: rate(all),
    matched_masked: all.matched_masked ?? 0,
    rate_limited: all.rate_limited ?? 0,
    unmeasured: all.received - all.measured,
    by_source: Object.fromEntries(
      INGEST_SOURCES.map((src) => {
        const st = stats[src] ?? { received: 0, measured: 0, matched: 0 };
        return [
          src,
          {
            received: st.received,
            measured: st.measured,
            matched: st.matched,
            match_rate: rate(st),
            unmeasured: st.received - st.measured,
            matched_masked: st.matched_masked ?? 0,
            rate_limited: st.rate_limited ?? 0,
            open_mismatch: st.open_mismatch ?? [],
            first_mismatch_commit: st.open_mismatch ? (st.first_mismatch_commit ?? null) : null,
            latest_mismatch_commit: st.open_mismatch ? (st.latest_mismatch_commit ?? null) : null,
            unmeasured_streak: st.unmeasured_streak ?? 0,
            last_error: st.last_error ?? null,
          },
        ];
      }),
    ),
    recent,
  };
}
