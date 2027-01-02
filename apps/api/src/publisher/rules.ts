/**
 * design 57 §4 — the Publisher's rules as pure functions over a plain,
 * JSON-serialisable state (the DO shell in src/durable/publisher-object.ts
 * only loads/stores it and injects the clock, ids and the R2 reader).
 *
 * One queue, one lease (fencing by `lease_id`), merged ingests, the version
 * state machine (built → committing → committed → flipped / superseded /
 * abandoned), the ledger written BEFORE the ref update (I11), the manifest
 * recorded BEFORE the ref update (§5.1 step 9, N1), the pointer CAS on
 * `(version_id, epoch)`, the auto-repair outside the lease (§4.3, four
 * conditions; condition 4's R2 read is done by the caller and passed in),
 * and the rollback with its hold and epoch bump (§7, #782 S1–S4).
 *
 * Every operation is synchronous: the caller does any async read (the
 * manifest check) FIRST and then calls the rule, which re-reads the hold and
 * the pointer from the state it is handed before it writes (#782 S4). Nothing
 * here calls R2 or GitHub.
 */

import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  servedThemeSlug,
} from "@paperpilot/core/served-paths";

// ------------------------------------------------------------------ types

export type Channel = "prod" | "shadow";
export const CHANNELS: readonly Channel[] = ["prod", "shadow"];
export type JobKind = "publish" | "ingest" | "rollback" | "rebuild" | "handback";
export const JOB_KINDS: readonly JobKind[] = [
  "publish",
  "ingest",
  "rollback",
  "rebuild",
  "handback",
];
export type QueueState = "pending" | "leased" | "done" | "failed";
export type VersionState =
  | "built"
  | "committing"
  | "committed"
  | "flipped"
  | "superseded"
  | "abandoned";
export type LedgerKind = "publish" | "ingest" | "revert" | "handback";

/** The ref each channel's Publisher commits land on (§4.3 condition 3, §5.3 step 5). */
export const CHANNEL_REF: Readonly<Record<Channel, string>> = Object.freeze({
  shadow: "refs/heads/cf/shadow",
  prod: "refs/heads/develop",
});

/** D-57-8 numbers (lease is 【段階 2 待ち】 and will be re-measured). */
export const PUBLISHER_LIMITS = Object.freeze({
  leaseMs: 15 * 60_000,
  maxAttempts: 3,
  repairGraceMs: 5 * 60_000,
  repairIntervalMs: 5 * 60_000,
  ingestStarveMs: 30 * 60_000,
  codeDriftMaxMs: 30 * 60_000,
  deferRetryMs: 60_000,
  unattributablePublishWaitMs: 30 * 60_000,
  /** #802: a standing rollback hold ('*') is re-announced this often (ingest/publish are stopped). */
  rollbackHoldAlertMs: 6 * 3_600_000,
  /** #802: at most this many slugs in a rollback job's `held` outcome. */
  maxHeldSlugs: 200,
  requeuePerSlugPerDay: 1,
  clockSkewMs: 120_000,
  queueRetentionMs: 30 * 24 * 3_600_000,
  /** Finished requests/timings, rollbacks and old versions are kept this long (then pruned by tick). */
  rowRetentionMs: 30 * 24 * 3_600_000,
  /** Flipped versions kept per channel whatever their age (rollback targets). */
  keepFlippedPerChannel: 50,
  /** Hard caps on prunable rows (oldest first), so no table grows without bound. */
  maxFinishedRequests: 5_000,
  maxPrunableVersions: 2_000,
  maxFinishedRollbacks: 200,
  /** Input bounds (#793 review): request ids, free-text reasons/details, the job payload. */
  maxTextChars: 512,
  maxPayloadJsonChars: 16 * 1024,
});

/** G4: the audited themes (pinned to data/config/lineage-audit-fixtures-v1.json by a test). */
export const AUDITED_SLUGS: readonly string[] = Object.freeze([
  "flash-attention",
  "graph-neural-network",
  "mixture-of-experts",
  "vision-transformer",
]);

/** §8: the only `data/state` file each job may hand back (stage 5). */
export const HANDBACK_PATHS: Readonly<Record<string, string>> = Object.freeze({
  collect: "data/state/seen_ids.json",
  "collect-daily": "data/state/seen_ids.daily.json",
  "theme-feeds": "data/state/hf-papers/papers.json",
});

/** Rollback holds use this slug: every job but the rollback's own waits. */
export const ROLLBACK_HOLD = "*";

const PRIORITY: Readonly<Record<JobKind, number>> = {
  rollback: 0,
  publish: 1,
  rebuild: 2,
  handback: 2,
  ingest: 3,
};

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
/** Request ids end up in storage keys, alerts and the request page: a bounded, plain alphabet. */
export const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const VERSION_ID_RE = /^v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const MANIFEST_KEY_RE =
  /^releases\/(prod|shadow)\/[0-9]{8}T[0-9]{6}Z-(v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6})\.json$/;

export interface QueueItem {
  item_id: string;
  seq: number;
  kind: JobKind;
  channel: Channel;
  priority: number;
  payload: Record<string, unknown>;
  state: QueueState;
  attempts: number;
  lease_id: string | null;
  lease_until: number | null;
  /** `pointer.epoch` at claim = the build_epoch of what this lease builds. */
  claim_epoch: number | null;
  enqueued_at: number;
  not_before: number | null;
  deferred_since: number | null;
  request_id: string | null;
  finished_at: number | null;
  outcome: string | null;
  /**
   * #986 1: the job carries a Container verdict. Set by the DO at enqueue,
   * true only through the internal op `enqueue_container` (the Worker's own
   * shadow-build / ingest-verdict jobs, the stage-4 Workflow); the public
   * `enqueue` always stores false. Absent only on rows stored before #986:
   * those are judged by the old request id / payload heuristic
   * (`containerVerdictJob`).
   */
  container?: boolean;
}

export interface VersionRow {
  version_id: string;
  channel: Channel;
  kind: JobKind;
  state: VersionState;
  base_tip: string;
  data_commit: string;
  publisher_commit: string | null;
  build_epoch: number;
  queue_item_id: string;
  /** The lease that built it (a later lease may abandon it when it is not on the ref). */
  lease_id: string;
  request_id: string | null;
  manifest_key: string | null;
  /** Theme slugs this version changed against the pointer version (§4.3 condition 1). */
  themes: string[];
  /** Declared at register: a Publisher commit follows (ledger before manifest), or data_commit = T. */
  will_commit: boolean;
  created_at: number;
  committed_at: number | null;
  flipped_at: number | null;
  /** Order of the LAST flip to this version (rollback picks "flipped after Vp" by it). */
  flip_seq: number | null;
  /** State seq when built: ledger commits seen on the ref before it are in T's history (prod, §4.4). */
  built_seq: number;
  /**
   * #876: the Container gate's verdict for this version's tree, as the
   * Workflow reported it at `register_version` (absent on rows stored
   * before #876 and on versions registered without one).
   */
  gate?: GateRecord | null;
  /**
   * #973 5 (D-57-20 ★): the shadow cursor the job proved `base_tip` to be at
   * or after (GitHub compare `cursor...T` ahead | identical; null = the
   * channel had no cursor yet), checked equal to the DO's cursor at
   * `register_version`. Absent = no proof: a flip of this version never moves
   * the shadow cursor (rows stored before #973 5, public callers: since #986
   * only the internal `register_version_internal` takes the field).
   */
  cursor_from?: string | null;
  /**
   * #973 6 (D-57-21 ★): the aggregate paths (SERVED_EXACT_PATHS) whose bytes
   * in this version are NOT GitHub's bytes at `base_tip` — only the Container
   * says they are right. Absent = not reported.
   */
  aggregates_unverified?: string[];
  /**
   * #986 1: the queue item's mark, copied at register, so the out-of-lease
   * repair judges the version by it even after the item row is pruned.
   * Absent on rows stored before #986.
   */
  container?: boolean;
  /**
   * #963 3 (D-57-23 ★): prod only — the freshness proof the Worker's own job
   * computed on GitHub at register (`checked_at` = the DO's clock then).
   * Absent = no proof: a prod version without it never commits or flips.
   */
  prod_freshness?: ProdFreshnessRecord;
  /**
   * #1054 (design 57 §19.6 PR-e, D-57-32/37): prod only — where a Container
   * verdict came from, as the Worker's own job re-read it from R2 (V's
   * release, V's run records and A's DO-written manifest by its pinned
   * sha256) before register. Absent = not from a verify run: a non-shadow
   * Container version without it never registers, commits or flips.
   */
  verify_provenance?: VerifyProvenanceProof;
  /**
   * #1065: prod only — when the tick told that this version stayed
   * `committing` past the request's 30 minutes plus one lease
   * (`prod_commit_unresolved`). #1067: the LAST time it told — repeated every
   * `rollbackHoldAlertMs` while it stands. Absent = not told.
   */
  unresolved_alerted_at?: number;
  /**
   * #1067 (the #1066 review): prod only — when `prepare_commit` made this
   * version `committing` (the develop update follows at once). A later
   * lease's `ref_observed` that does not find the commit on develop leaves a
   * version younger than `PROD_ABANDON_MIN_AGE_MS` committing (its update may
   * still be landing). Absent on shadow rows and rows stored before #1067
   * (then `created_at` counts).
   */
  committing_at?: number;
  /**
   * #1067: prod only — when a later look found this ABANDONED version's
   * commit on develop after all (`prod_abandoned_commit_landed`, once), or
   * the daily check reported it first (`abandoned_commit_on_ref`).
   */
  landed_alerted_at?: number;
  /**
   * #1067 (D-57-38 ★, design 57 §19.7.8): a prod rollback's Vr only — the
   * evidence its job read: the published prod version it returns to, by that
   * version's DO-pinned served-files digest. Vr's served bytes must hash to
   * it (`prepare_commit`): Vr serves exactly a version prod already served.
   */
  rollback_evidence?: ProdRollbackEvidence;
}

/** The gate ids of design 57 §6, in order (the verdict's `gates`). */
export const GATE_IDS: readonly string[] = Object.freeze([
  "G1",
  "G2",
  "G3",
  "G4",
  "G5",
  "G6",
  "G7",
  "G8",
  "G9",
  "G10",
]);

/** The verdict JSON's schema name (`apps/pipeline/src/release/gate/gate.ts`). */
export const GATE_VERDICT_SCHEMA = "paperpilot-gate-verdict-v1";

/**
 * #876: what the Workflow passes from the gate CLI's verdict JSON
 * (`paperpilot-gate-verdict-v1`) with `register_version`. `mode` = the gate
 * form (`publish`: T + a candidate overlay; `ingest`: T as it is, its
 * deletions recorded in `removed`, G4(a) in the re-audit form).
 */
export interface GateSummary {
  schema: string;
  mode: "publish" | "ingest";
  verdict: "pass" | "fail";
  tip: string;
  tree: string | null;
  /**
   * #884: the verdict's `files_sha256` (sha256 of
   * `servedFilesDigestText(files)`, `@paperpilot/core/served-paths`). Binds
   * the verdict to the release: `prepare_commit` compares it with the
   * manifest's `files`. Null (or absent) on a failed verdict.
   */
  files_sha256?: string | null;
  gates: Array<{ id: string; status: string }>;
}

/** The stored form of a version's gate verdict. */
export interface GateRecord {
  mode: "publish" | "ingest";
  /** verdict `pass` AND every one of G1..G10 `passed` AND a tree and files digest. */
  passed: boolean;
  tip: string;
  tree: string | null;
  /** #884 (absent on rows stored before #884: such a row binds nothing and is refused). */
  files_sha256?: string | null;
}

export interface LedgerEntry {
  commit_sha: string;
  seq: number;
  parent_shas: string[];
  version_id: string;
  ref: string;
  kind: LedgerKind;
  /**
   * `not_on_ref` (#958, #952 review low 5): a job looked the commit up on
   * the ref and did not find it, and its version is abandoned (never
   * flipped). `claim` no longer hands it out (no repeated compare); if it
   * still lands later, the daily check reports it (`abandoned_commit_on_ref`).
   */
  state: "created" | "on_ref" | "not_on_ref";
  request_id: string | null;
  created_at: number;
  /**
   * #1067 (the #1068 review): prod only — when the row became `not_on_ref`
   * (given up); `PROD_LANDING_WATCH_MS` counts from here. Absent on shadow
   * rows and on rows stored before it (then `created_at` counts).
   */
  not_on_ref_at?: number;
}

export interface Hold {
  channel: Channel;
  slug: string;
  reason: string;
  version_id: string | null;
  created_at: number;
  /** #802: the rollback that stood a '*' hold (absent on holds stored before #802). */
  rollback_id?: string | null;
  /** #802: when the standing '*' hold was last announced (tick). */
  alerted_at?: number | null;
}

export interface RequestRow {
  request_id: string;
  status: "accepted" | "building" | "published" | "failed";
  failed_at: number | null;
  published_at: number | null;
  published_version_id: string | null;
  /** #990 1: `request_commit_superseded_by_ingest` was raised for this request (once). */
  superseded_alerted?: boolean;
  /**
   * #1108: a visitor's request of the Cloudflare route. When it fails it goes on
   * to GitHub, so its end needs no operator (`failRequest`). Set when the request
   * is recorded, by whichever caller records it first; never added later.
   */
  hand_over?: true;
  /** #1108: why such a request failed (a code), for the hand-over. */
  failure?: string;
}

export interface TimingRow {
  request_id: string;
  accepted_at: number;
  flipped_at: number | null;
  attempts: number;
}

export interface Alert {
  seq: number;
  at: number;
  kind: string;
  channel: Channel | null;
  detail: string;
}

export interface RollbackRecord {
  rollback_id: string;
  channel: Channel;
  to_version_id: string;
  from_version_id: string | null;
  bad_version_ids: string[];
  slug: string | null;
  queue_item_id: string;
  started_at: number;
  /**
   * `held` (#802, D-57-16): the job committed the non-deleting part of the
   * revert but restoring `held_slugs` would delete served paths a bad
   * version added; the '*' hold stays until a human PR removed them and
   * `retry_rollback` finds the tip equal to Vp on every path the bad
   * versions changed.
   */
  state: "reverting" | "done" | "stuck" | "held";
  revert_version_id: string | null;
  /** #802: the themes a `held` rollback waits on (a human PR removes their added files). */
  held_slugs?: string[];
  /** #802: the committed, never-flipped partial revert of a `held` outcome (superseded). */
  partial_version_ids?: string[];
  /** #876: the paths the revert job refused (`done(stuck)`, #782 S3), clipped. */
  stuck_refusals?: Array<{ path: string; reason: string }>;
  /** #876: how many times `retry_rollback` re-queued the job (its job must gate in ingest mode). */
  retries?: number;
  /**
   * #1067 (the #1069 review M2): prod only — versions flipped after Vp that
   * the operator did NOT name bad (and that do not serve Vp's very bytes).
   * The job never rewinds their themes: it stops `stuck` instead. Absent on
   * shadow records and when every later version was named.
   */
  kept_version_ids?: string[];
  /** Requests whose published themes the rollback took back (§4.4). */
  request_ids: string[];
}

export interface PublisherState {
  seq: number;
  queue: Record<string, QueueItem>;
  versions: Record<string, VersionRow>;
  pointer: Record<string, { version_id: string | null; epoch: number }>;
  cursor: Record<string, string | null>;
  ledger: Record<string, LedgerEntry>;
  holds: Record<string, Hold>;
  requeue: Record<string, number>;
  requests: Record<string, RequestRow>;
  timings: Record<string, TimingRow>;
  alerts: Alert[];
  rollbacks: Record<string, RollbackRecord>;
  /** I6: an unattributable gate failure blocks publish/rebuild on the channel (D-57-3 ★a). */
  unattributable: Record<string, { since: number; detail: string } | null>;
  /**
   * #878 (b) / #884: the tip `clear_rollback_hold` was told serves Vp's
   * bytes, bound to the channel's next build (storage row `revtip:<channel>`;
   * one per channel, a later clear overwrites it). While it stands, every
   * non-rollback version must be built from exactly this tip: register,
   * ledger_created, prepare_commit, flip, repair and `done(unchanged)` at
   * another tip are refused (409 `tip_not_reverted_tip`, alerted once per
   * tip). It is used up when such a version flips (in the job or by repair)
   * or a job ends `unchanged` at it. When develop moved on, the operator
   * checks the new tip and calls `clear_rollback_hold` again (it re-binds).
   * Absent on states stored before #884 (= no binding).
   */
  reverted_tips: Record<string, RevertedTipBinding>;
  /**
   * #958 (PR8e-2): the daily check's anchor (row `daily:check`): the develop
   * and cf/shadow tips the last complete walk reached, the run's failure
   * streak. Absent on states stored before #958 (= never run).
   */
  daily: Record<string, DailyCheckMeta>;
  /**
   * #958: the daily check's open findings, one row per stable key
   * (`dfind:<key>`). They stay until an operator acknowledges them
   * (`ack_daily_findings`): the walk moves past a commit the next day, so a
   * finding that only lived for one run would read as "resolved".
   */
  daily_findings: Record<string, StoredDailyFinding>;
  /**
   * #964 (PR8e-3b): the ingest shadows — one row per GitHub writer run that
   * posted its develop commit to the ingest endpoint (`ishadow:<key>`,
   * bounded; src/publisher/ingest-shadow.ts). Absent before #964 (= none).
   */
  ingest_shadows: Record<string, IngestShadowRecord>;
  /** #964: cumulative counts (`istats:all`, `istats:<source>`); they survive the row bound. */
  ingest_stats: Record<string, IngestShadowStats>;
  /**
   * #968 (PR8e-3c-2): the Container ingest verdicts the operator route
   * accepted (`iverdict:<run_id>`, bounded; src/publisher/ingest-verdict-state.ts).
   * Absent on states stored before #968 (= none).
   */
  ingest_verdicts: Record<string, IngestContainerVerdict>;
  /**
   * #992 (design 57 §5.6, D-57-24): the replays of GitHub's promote commits P
   * through the Container gate, one row per P (`replay:<P>`, bounded;
   * src/publisher/replay-state.ts). Absent on states stored before #992.
   */
  replays: Record<string, ReplayRecord>;
  /** #992: cumulative counts and the match streaks (`rstats:all`); they survive the row bound. */
  replay_stats: Record<string, ReplayStats>;
}

/**
 * #992: one replay of a promote commit P, compared by the Worker
 * (src/publisher/replay-verdict.ts) with P on GitHub. Hex ids, fixed codes
 * and bounded path lists only.
 */
export interface ReplayRecord {
  promoted: string;
  /** P's single parent = the verdict's T. */
  base: string;
  slot: string;
  run_id: string;
  recorded_at: number;
  /** The Container gate's verdict on P^..P (GitHub's promote passed, or P would not exist). */
  verdict: "pass" | "fail";
  first_failed: string | null;
  /** The theme slugs P^..P changed. */
  slugs: string[];
  /** The gated tree is P's tree (every byte, served or not). Null without a passing verdict. */
  tree_match: boolean | null;
  /** Served paths compared (P's ∪ the release's); 0 without a release. */
  compared: number;
  /** Served paths whose bytes differ (or exist on one side only), sorted, ≤ 20. */
  differing: string[];
  differing_count: number;
  /** `themes/_quality.json` differs from P's only in `generated_at` (#970's `match_masked`). */
  masked: string[];
  /** Per changed slug: P's publication tier and the replay's (null = no row / no release). */
  tiers: Record<string, { github: string | null; container: string | null }>;
  tier_match: boolean | null;
  /** The verdict's as_of = P's quality-table as_of. */
  as_of_match: boolean | null;
  /** verdict pass ∧ bytes equal (masked allowed) ∧ tiers equal ∧ as_of equal. */
  match: boolean;
  /** match with nothing masked (every served byte equal). */
  match_exact: boolean;
}

/** #992: the cumulative replay counts (`rstats:all`). */
export interface ReplayStats {
  replayed: number;
  matched: number;
  matched_exact: number;
  matched_masked: number;
  mismatched: number;
  /** Consecutive matches (masked ones included), in recording order. */
  streak: number;
  /** Consecutive exact matches (a masked match ends it). */
  streak_exact: number;
  best_streak: number;
  best_streak_exact: number;
  /**
   * #992: refused replay attempts that left no verdict to count (the run produced no
   * usable gate.json / release; see `record_replay_gap`). A streak next to a non-zero
   * `gaps` may not be a run of consecutive Ps. `not_a_replay` records nothing, here too.
   */
  gaps?: number;
  /**
   * #992: 16-hex prefixes of every P ever recorded (newest last, ≤ MAX_REPLAY_SEEN), so a
   * P whose row was evicted by the row bound is not counted again.
   */
  seen?: string[];
  /** #997: `<P 16-hex>:<run_id>` keys a gap was counted for (≤ MAX_REPLAY_GAP_SEEN). */
  gap_seen?: string[];
}

/**
 * #968 (design 57 §12 PR8e-3c-2): one Container ingest verdict, re-read
 * and re-checked by the Worker (src/publisher/ingest-verdict.ts) and
 * recorded atomically with the job's end (`record_ingest_verdict`). It
 * replaces the runner's self-reported rebuild half of the ingest-shadow
 * rows whose commit is `tip` (the runner's report stays in `runner_report`).
 */
export interface IngestContainerVerdict {
  run_id: string;
  slot: string;
  manifest_key: string;
  /** T (the develop commit gated) and the cursor (= base) it was gated from. */
  tip: string;
  cursor: string;
  tree: string;
  files_sha256: string;
  /** The aggregates the Container rebuilt to other bytes than T's (empty = rebuild match). */
  aggregate_changes: string[];
  rebuild_match: boolean;
  /** Served paths cursor has and T does not (clipped), with their total count. */
  removed: string[];
  removed_count: number;
  /** #968 (D-57-15): re-fetched from GitHub (bounded); `known: false` = not looked up. */
  removed_by: Array<{
    path: string;
    commit: { sha: string; author: string; author_email: string; app: boolean } | null;
    landed: null;
    /** null = unknown (never `false` for a deletion nobody looked up). */
    app: boolean | null;
  }>;
  removed_by_known: boolean;
  /** `committed` = a cf/shadow commit flipped; `unchanged` = cf/shadow already serves T's P. */
  outcome: "committed" | "unchanged";
  version_id: string | null;
  commit_sha: string | null;
  recorded_at: number;
}

/** #964: the three aggregates' rebuild verdict a GitHub writer reported (aggregateRepro.ts `FileVerdict`). */
/**
 * `match_masked` (#966 item 6, `_quality.json` only): the bytes differ in
 * `generated_at` alone; counted as a rebuild match but apart from `match`
 * (`IngestShadowStats.matched_masked`).
 */
export type AggregateVerdict = "match" | "match_masked" | "mismatch" | "missing";

/**
 * #964 (design 57 §5.6): one ingest shadow. `github` is what the writer
 * reported (its served blobs digest and the aggregates rebuilt from its
 * commit by the Publisher's code); `publisher` is what the Worker read
 * itself from GitHub with the App's read token. `match` is the ingest-shadow
 * match (§5.6: no diff = no commit, `data_commit` = T): the commit is on
 * develop, the Worker's digest equals the writer's, and every aggregate
 * rebuilt to the same bytes. Null when a side could not be measured.
 */
export interface IngestShadowRecord {
  key: string;
  source: string;
  run_id: string;
  run_attempt: number;
  commit: string;
  received_at: number;
  github: {
    served_blobs_sha256: string;
    served_files: number;
    as_of: string | null;
    aggregates: Record<string, AggregateVerdict> | null;
    error: string | null;
  };
  publisher: {
    on_develop: boolean | null;
    served_blobs_sha256: string | null;
    served_files: number | null;
    error: string | null;
  };
  tree_match: boolean | null;
  rebuild_match: boolean | null;
  match: boolean | null;
  /**
   * #968 (PR8e-3c-2): the runner's self-report, kept visible once a
   * Container verdict replaced the rebuild half (`rebuild_match` and `match`
   * are then the Container's). Absent = no Container verdict yet.
   */
  runner_report?: {
    aggregates: Record<string, AggregateVerdict> | null;
    rebuild_match: boolean | null;
    match: boolean | null;
  };
  /** #968: the Container verdict for this commit (`ingest_verdicts`, reduced). */
  container_verdict?: {
    run_id: string;
    cursor: string;
    rebuild_match: boolean;
    aggregate_changes: string[];
    outcome: "committed" | "unchanged";
    version_id: string | null;
    commit_sha: string | null;
    recorded_at: number;
  };
}

/** #964: cumulative ingest-shadow counts (received ≥ measured ≥ matched). */
export interface IngestShadowStats {
  received: number;
  measured: number;
  matched: number;
  /**
   * #966: per-source only (the `all` row never carries them; absent = default).
   * `unmeasured_streak`: consecutive rows with `match` null; `last_error`: the
   * latest unmeasured row's error code; `unmeasured_alerted`: the streak's one
   * alert was raised; `open_mismatch`: the reasons already alerted since the
   * last matching row.
   */
  unmeasured_streak?: number;
  last_error?: string | null;
  unmeasured_alerted?: boolean;
  open_mismatch?: string[];
  /**
   * #966 (low): rows that matched only through a `match_masked` aggregate
   * (a subset of `matched`); `rate_limited`: rows refused with 429 (also on
   * `all`); `rate_limit_alert_at`: when the window's one alert was raised;
   * `first_mismatch_commit` / `latest_mismatch_commit`: the first and the
   * latest mismatching commit while `open_mismatch` is set.
   */
  matched_masked?: number;
  rate_limited?: number;
  rate_limit_alert_at?: number;
  first_mismatch_commit?: string;
  latest_mismatch_commit?: string;
}

/** #958: the daily check's anchor and health (one row, `daily:check`). */
export interface DailyCheckMeta {
  /** The next run's `previous_tips` (daily-check.ts `CollectOptions`). */
  tips: { develop: string; shadow: string | null } | null;
  /** Consecutive runs that could not finish (GitHub, token); 0 after a finished run. */
  fail_streak: number;
  last_error: string | null;
  last_run_at: number | null;
  last_ok_at: number | null;
}

/** #958: an open daily-check finding (daily-check.ts `DailyFinding` + when it was seen). */
export interface StoredDailyFinding {
  key: string;
  kind: string;
  sha: string | null;
  path: string | null;
  message: string;
  first_seen_at: number;
  last_seen_at: number;
}

/** #878 (b) / #884: a cleared rollback's checked tip, waiting for the channel's next build. */
export interface RevertedTipBinding {
  rollback_id: string;
  tip: string;
  since: number;
  /** The last other tip a job was refused at (alerted once per tip). */
  refused_tip?: string | null;
}

export interface RuleResult {
  status: number;
  body: Record<string, unknown>;
}

export interface RuleContext {
  now: number;
  newId: () => string;
  /** Channels this deployment may touch (stage 3: shadow only). */
  channels?: readonly Channel[];
}

export function emptyPublisherState(): PublisherState {
  return {
    seq: 0,
    queue: {},
    versions: {},
    pointer: {},
    cursor: {},
    ledger: {},
    holds: {},
    requeue: {},
    requests: {},
    timings: {},
    alerts: [],
    rollbacks: {},
    unattributable: {},
    reverted_tips: {},
    daily: {},
    daily_findings: {},
    ingest_shadows: {},
    ingest_stats: {},
    ingest_verdicts: {},
    replays: {},
    replay_stats: {},
  };
}

// ----------------------------------------------------------------- helpers

const ok = (body: Record<string, unknown> = {}): RuleResult => ({
  status: 200,
  body: { ok: true, ...body },
});
const refuse = (
  status: number,
  error: string,
  extra: Record<string, unknown> = {},
): RuleResult => ({
  status,
  body: { ok: false, error, ...extra },
});

function nextSeq(s: PublisherState): number {
  s.seq += 1;
  return s.seq;
}

export function pointerOf(s: PublisherState, channel: Channel) {
  let p = s.pointer[channel];
  if (!p) {
    p = { version_id: null, epoch: 0 };
    s.pointer[channel] = p;
  }
  return p;
}

function holdKey(channel: Channel, slug: string): string {
  return `${channel}|${slug}`;
}

export function rollbackHeld(s: PublisherState, channel: Channel): boolean {
  return Object.hasOwn(s.holds, holdKey(channel, ROLLBACK_HOLD));
}

export function themeHolds(s: PublisherState, channel: Channel): Hold[] {
  return Object.values(s.holds)
    .filter((h) => h.channel === channel && h.slug !== ROLLBACK_HOLD)
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

/** Free text from a caller (reasons, gate details) is clipped before it is stored. */
export function clip(text: unknown): string {
  const t = typeof text === "string" ? text : String(text ?? "");
  return t.length > PUBLISHER_LIMITS.maxTextChars
    ? `${t.slice(0, PUBLISHER_LIMITS.maxTextChars)}…`
    : t;
}

export function alert(
  s: PublisherState,
  now: number,
  kind: string,
  channel: Channel | null,
  detail: string,
): void {
  s.alerts.push({ seq: nextSeq(s), at: now, kind, channel, detail: clip(detail) });
}

/**
 * #1067 (the #1068 review): puts one PROD event into the daily check's open
 * findings, which is how it reaches the watchdog issue (the DO's `alerts`
 * rows never leave the DO). Same key shape as daily-check.ts `finding()`:
 * one key per event and commit, so the issue names it as new once; it stays
 * open until an operator acknowledges it (`ack_daily_findings`). Never called
 * for shadow. `about` is the commit, or `{ request }` for an event of a
 * request (its id stands where the daily check puts a path). The message ends
 * up in a PUBLIC issue: ids, codes and commits only.
 */
function tellWatchdog(
  s: PublisherState,
  now: number,
  kind: string,
  about: string | { request: string },
  message: string,
): void {
  const [sha, path] = typeof about === "string" ? [about, null] : [null, about.request];
  const key = `publisher-daily:${kind}:${sha ?? "-"}:${path ?? "-"}`;
  s.daily_findings[key] = {
    key,
    kind,
    sha,
    path,
    message,
    first_seen_at: s.daily_findings[key]?.first_seen_at ?? now,
    last_seen_at: now,
  };
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function channelAllowed(ctx: RuleContext, channel: unknown): channel is Channel {
  const allowed = ctx.channels ?? CHANNELS;
  return typeof channel === "string" && allowed.includes(channel as Channel);
}

function activeLease(s: PublisherState, now: number): QueueItem | null {
  for (const item of Object.values(s.queue)) {
    if (item.state === "leased" && item.lease_until !== null && item.lease_until > now) return item;
  }
  return null;
}

/** Fencing (§4.2): every Workflow call names its lease; a stale one is a 409. */
export function leasedItem(s: PublisherState, leaseId: unknown, now: number): QueueItem | null {
  if (typeof leaseId !== "string" || leaseId === "") return null;
  for (const item of Object.values(s.queue)) {
    if (
      item.state === "leased" &&
      item.lease_id === leaseId &&
      item.lease_until !== null &&
      item.lease_until > now
    ) {
      return item;
    }
  }
  return null;
}

function staleLease(): RuleResult {
  return refuse(409, "stale_lease");
}

function ledgerKindOf(kind: JobKind): LedgerKind {
  if (kind === "publish") return "publish";
  if (kind === "rollback") return "revert";
  if (kind === "handback") return "handback";
  return "ingest";
}

function setRequestStatus(
  s: PublisherState,
  requestId: string | null,
  status: RequestRow["status"],
  now: number,
): void {
  if (requestId === null) return;
  const r = s.requests[requestId];
  if (!r) return;
  if (r.status === "published" && status !== "published") return;
  r.status = status;
  if (status === "failed") r.failed_at = now;
}

/**
 * #1108: the publish job refused the proof itself (V's records, the files or
 * their digests do not fit together, or a run is used twice). Also told for a
 * request that goes on to GitHub: it says something is wrong with the route, not
 * with one theme. An expired request and one that failed before are ordinary.
 * Every code of this file is on one side or the other in handOver1108.test.ts.
 */
export const PROOF_REFUSAL_RE =
  /^prod_publish:(?:verify_(?!request_(?:expired|failed)(?::|$))|verdict_|object_|gate_|aggregate_|(?:manifest_invalid|replay_release|too_large|parent_is_not_base_tip|bad_verify_provenance|container_verdict_unprotected|allow_list|ref_guard|version_changed|release_drops_file)(?::|$))/;

/**
 * V's records the pipeline DO writes last (the run manifest through
 * `ctx.waitUntil` after the summary) are not there: late, or never written.
 * Not two records that do not fit. A publish job that came a little early hands
 * the item back (`retry`, 3 attempts) instead of failing the request, and the
 * check alone (theme-route/drive.ts) is made again (#1162).
 */
export const PROVENANCE_RETRY_CODES: ReadonlySet<string> = new Set([
  "manifest_missing",
  "verify_run_manifest_missing",
  "verdict_missing",
]);

/**
 * #1108: this failure alone opens the theme route's breaker. #1162: a record
 * that is not there does not (three hand-overs in a row still do); the operator
 * is told of it as of the others.
 */
export function opensBreaker(failure: string): boolean {
  const code = failure.replace(/^prod_publish:/, "").replace(/:.*$/, "");
  return PROOF_REFUSAL_RE.test(failure) && !PROVENANCE_RETRY_CODES.has(code);
}

/** #1108: this end calls no operator: GitHub builds the theme next. */
function goesOn(
  s: PublisherState,
  item: Pick<QueueItem, "channel" | "request_id">,
  why: string,
): boolean {
  const rid = item.request_id;
  return (
    item.channel === "prod" &&
    rid !== null &&
    s.requests[rid]?.hand_over === true &&
    !PROOF_REFUSAL_RE.test(why)
  );
}

/**
 * #1067 (the #1072 review): a publish item's request ends failed. On prod the
 * watchdog issue is told, once per request whatever ended it (the DO's alert
 * of the caller stays as it is). `why`: a code, never free text. A request a
 * version already published did not fail.
 */
function failRequest(
  s: PublisherState,
  item: Pick<QueueItem, "channel" | "request_id">,
  now: number,
  why: string,
): void {
  const rid = item.request_id;
  setRequestStatus(s, rid, "failed", now);
  if (item.channel !== "prod" || rid === null || s.requests[rid]?.status !== "failed") return;
  const request = s.requests[rid]!;
  if (request.hand_over === true)
    request.failure = why.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120);
  if (goesOn(s, item, why)) return;
  tellWatchdog(
    s,
    now,
    "prod_request_failed",
    { request: rid },
    `本番に公開する依頼 ${rid} が失敗で終わった（${why.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 120)}）。この依頼の id はもう使えない。手順書の「最初の本番の公開」の表で理由を見て、出し直すなら新しい id で最初から`,
  );
}

// ----------------------------------------------------------------- enqueue

export interface EnqueueRequest {
  kind: JobKind;
  channel: Channel;
  request_id?: string | null;
  payload?: Record<string, unknown>;
  /** #1108: only with `enqueue_container` of a prod publish (RequestRow.hand_over). */
  hand_over?: true;
}

function pendingOf(s: PublisherState, channel: Channel, kind: JobKind): QueueItem[] {
  return Object.values(s.queue).filter(
    (i) => i.channel === channel && i.kind === kind && i.state === "pending",
  );
}

function addItem(
  s: PublisherState,
  ctx: RuleContext,
  kind: JobKind,
  channel: Channel,
  payload: Record<string, unknown>,
  requestId: string | null,
  container = false,
): QueueItem {
  const item: QueueItem = {
    item_id: `q-${ctx.newId()}`,
    seq: nextSeq(s),
    kind,
    channel,
    priority: PRIORITY[kind],
    payload,
    state: "pending",
    attempts: 0,
    lease_id: null,
    lease_until: null,
    claim_epoch: null,
    enqueued_at: ctx.now,
    not_before: null,
    deferred_since: null,
    request_id: requestId,
    finished_at: null,
    outcome: null,
    container,
  };
  s.queue[item.item_id] = item;
  return item;
}

/**
 * #968: `{slot, run_id, manifest_key}` of a Container ingest run (strings,
 * bounded; the job re-validates them), null for the plain ingest payload
 * `{}`, "bad" for anything else that names a run.
 */
export function containerIngestPayload(
  payload: Record<string, unknown>,
): { slot: string; run_id: string; manifest_key: string } | null | "bad" {
  const keys = Object.keys(payload);
  if (keys.length === 0) return null;
  if (keys.sort().join(",") !== "manifest_key,run_id,slot") return "bad";
  const { slot, run_id, manifest_key } = payload;
  const str = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v);
  if (
    !str(slot, /^[a-z0-9-]{1,32}$/) ||
    !str(run_id, /^[A-Za-z0-9_-]{1,48}$/) ||
    !str(manifest_key, /^releases\/shadow\/[A-Za-z0-9._-]{1,128}\.json$/)
  )
    return "bad";
  return { slot, run_id, manifest_key };
}

/**
 * A rebuild of the channel tip (optionally for one slug). Merged with an
 * equal pending rebuild, so the repair and the I4/I5 requeues can call it
 * freely.
 */
export function enqueueRebuild(
  s: PublisherState,
  ctx: RuleContext,
  channel: Channel,
  slug: string | null,
  reason: string,
): QueueItem {
  const existing = pendingOf(s, channel, "rebuild").find((i) => (i.payload.slug ?? null) === slug);
  if (existing) {
    // #973: every asker is remembered, so settling one reason never drops another's rebuild.
    const also = Array.isArray(existing.payload.also) ? (existing.payload.also as unknown[]) : [];
    if (existing.payload.reason !== reason && !also.includes(reason)) {
      // Bounded: the last slot is a reason nothing settles.
      if (also.length < MAX_MERGED_REASONS)
        existing.payload.also = [...also, also.length < MAX_MERGED_REASONS - 1 ? reason : "more"];
    }
    return existing;
  }
  return addItem(s, ctx, "rebuild", channel, { slug, reason }, null);
}

/** Bound on the extra reasons one merged rebuild item keeps. */
const MAX_MERGED_REASONS = 20;

const repairRefusedReason = (versionId: string): string => `repair refused ${versionId}`;
/** S6: the rebuild `ref_observed` queues for an abandoned version found on the ref. */
const abandonedOnRefReason = (versionId: string): string => `abandoned ${versionId} found on ref`;

/**
 * #973: a flip put these stranded versions' successor before the readers, so
 * the channel rebuild their refused repair queued has nothing left to do:
 * end it `done` / `settled_by_flip` (left pending, it would be claimed ahead
 * of the next ingest and end in a `code_drift_timeout` alert). An item
 * anything else also asked for (an operator, another version) stays.
 */
export function settleRepairRebuilds(
  s: PublisherState,
  now: number,
  channel: Channel,
  versionIds: readonly string[],
  abandonedOnRef: readonly string[] = [],
): void {
  // #986 2: an abandoned ingest the flip's chain went through settles its S6 reason too.
  const settled = new Set<unknown>([
    ...versionIds.map(repairRefusedReason),
    ...abandonedOnRef.map(abandonedOnRefReason),
  ]);
  for (const item of pendingOf(s, channel, "rebuild")) {
    const { slug, reason, also } = item.payload;
    if ((slug ?? null) !== null) continue;
    const reasons = [reason, ...(Array.isArray(also) ? (also as unknown[]) : [])];
    if (reasons.every((r) => settled.has(r))) finish(s, item, "done", "settled_by_flip", now);
  }
}

/**
 * §4.2: publish (one per request id, FIFO), ingest (merged — at most one
 * pending per channel), rebuild (merged per slug). Rollback has its own
 * operation; handback only with a path from the fixed table (§8).
 */
export function enqueue(
  s: PublisherState,
  ctx: RuleContext,
  req: EnqueueRequest,
  opts: { container?: boolean } = {},
): RuleResult {
  if (!channelAllowed(ctx, req.channel)) return refuse(400, "channel_not_allowed");
  if (!JOB_KINDS.includes(req.kind)) return refuse(400, "bad_kind");
  const payload = req.payload ?? {};
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return refuse(400, "bad_payload");
  }
  if (JSON.stringify(payload).length > PUBLISHER_LIMITS.maxPayloadJsonChars) {
    return refuse(413, "payload_too_large");
  }
  // #986 1: the mark comes from the op, never from the body.
  const container = opts.container === true;
  if (container && req.kind !== "publish" && req.kind !== "ingest") {
    return refuse(400, "not_a_container_kind");
  }
  // #986 1: a job shaped like a Container job (a pipeline run's request id,
  // a payload naming a run's release) is enqueued only marked, so the mark
  // and every older heuristic agree on every new row.
  if (!container && looksLikeContainerJob(req.kind, req.request_id, payload)) {
    return refuse(400, "container_job_internal_only");
  }
  // #1108: the operator's `enqueue` can not silence a failure.
  const marked = req.hand_over !== undefined;
  if (
    marked &&
    !(container && req.kind === "publish" && req.channel === "prod" && req.hand_over === true)
  ) {
    return refuse(400, "hand_over_internal_only");
  }
  switch (req.kind) {
    case "rollback":
      return refuse(400, "use_rollback_operation");
    case "ingest": {
      // #968 (PR8e-3c-2): an operator's Container ingest run names its
      // release ({slot, run_id, manifest_key}); any other payload is dropped.
      const run = containerIngestPayload(payload);
      if (run === "bad") return refuse(400, "bad_ingest_payload");
      // #986 1: a marked ingest names its run (record_ingest_verdict binds to it).
      if (container && run === null) return refuse(400, "bad_ingest_payload");
      const recorded = run ? (s.ingest_verdicts ?? {})[run.run_id] : undefined;
      if (recorded) {
        // Idempotent: this run's verdict was accepted already (the cursor moved past it).
        return ok({ item_id: null, merged: true, status: "applied", verdict: recorded });
      }
      const pending = pendingOf(s, req.channel, "ingest")[0];
      if (pending) {
        // #973 3: a plain `{}` ingest and a Container run are different jobs; merging
        // either way would drop the run (or hand the plain job a run's verdict).
        // #988 2: two runs with different run ids are different jobs: merging would
        // drop the second run silently.
        const pendingRun = containerIngestPayload(pending.payload);
        if (run !== null && pendingRun !== null && pendingRun !== "bad") {
          if (pendingRun.run_id !== run.run_id) {
            // #990 3: name the run that is waiting (the operator finishes it first).
            return refuse(409, "ingest_run_pending", { pending_run_id: pendingRun.run_id });
          }
          // #990 3: one run id is one release; another slot / manifest is not a retry.
          if (pendingRun.slot !== run.slot || pendingRun.manifest_key !== run.manifest_key) {
            return refuse(409, "run_id_reused", { pending_run_id: pendingRun.run_id });
          }
        }
        if (
          (containerIngestPayload(pending.payload) === null) !== (run === null) ||
          containerVerdictJob(pending) !== container
        ) {
          return refuse(409, "plain_ingest_pending");
        }
        return ok({ item_id: pending.item_id, merged: true });
      }
      const item = addItem(s, ctx, "ingest", req.channel, run ?? {}, null, container);
      return ok({ item_id: item.item_id, merged: false });
    }
    case "rebuild": {
      const slug = payload.slug ?? null;
      if (slug !== null && (typeof slug !== "string" || !SLUG_RE.test(slug))) {
        return refuse(400, "bad_slug");
      }
      const before = pendingOf(s, req.channel, "rebuild").length;
      const item = enqueueRebuild(s, ctx, req.channel, slug, "operator");
      const merged = pendingOf(s, req.channel, "rebuild").length === before;
      return ok({ item_id: item.item_id, merged });
    }
    case "handback": {
      const job = payload.job;
      const path = payload.path;
      if (
        typeof job !== "string" ||
        HANDBACK_PATHS[job] === undefined ||
        HANDBACK_PATHS[job] !== path
      ) {
        return refuse(400, "handback_path_not_allowed");
      }
      const item = addItem(s, ctx, "handback", req.channel, { job, path }, null);
      return ok({ item_id: item.item_id });
    }
    case "publish": {
      const requestId = req.request_id;
      if (typeof requestId !== "string" || requestId === "")
        return refuse(400, "request_id_required");
      if (!REQUEST_ID_RE.test(requestId)) return refuse(400, "bad_request_id");
      if (s.requests[requestId]) {
        const existing = Object.values(s.queue).find((i) => i.request_id === requestId);
        // #986 1: one request id is one kind of job (never re-marked by a second enqueue).
        if (existing && containerVerdictJob(existing) !== container) {
          return refuse(409, "request_id_kind_mismatch");
        }
        return ok({
          item_id: existing?.item_id ?? null,
          merged: true,
          status: s.requests[requestId]!.status,
        });
      }
      const eventTime = payload.event_time;
      const eventMs = typeof eventTime === "string" ? Date.parse(eventTime) : Number.NaN;
      if (!Number.isFinite(eventMs)) return refuse(400, "event_time_required");
      if (eventMs > ctx.now + PUBLISHER_LIMITS.clockSkewMs) {
        // §3.4 / §10: a future freeze time would push as_of ahead for every row.
        s.requests[requestId] = {
          request_id: requestId,
          status: "failed",
          failed_at: ctx.now,
          published_at: null,
          published_version_id: null,
          ...(marked ? { hand_over: true as const } : {}),
        };
        alert(s, ctx.now, "future_event_time", req.channel, `${requestId} ${eventTime}`);
        const failed = { channel: req.channel, request_id: requestId };
        failRequest(s, failed, ctx.now, "future_event_time");
        return refuse(422, "event_time_in_future");
      }
      const item = addItem(s, ctx, "publish", req.channel, payload, requestId, container);
      s.requests[requestId] = {
        request_id: requestId,
        status: "accepted",
        failed_at: null,
        published_at: null,
        published_version_id: null,
        ...(marked ? { hand_over: true as const } : {}),
      };
      s.timings[requestId] = {
        request_id: requestId,
        accepted_at: ctx.now,
        flipped_at: null,
        attempts: 0,
      };
      return ok({ item_id: item.item_id, merged: false });
    }
  }
}

// ------------------------------------------------------------ claim/lease

function finish(
  s: PublisherState,
  item: QueueItem,
  state: "done" | "failed",
  outcome: string,
  now: number,
): void {
  item.state = state;
  item.outcome = outcome;
  item.finished_at = now;
  item.lease_id = null;
  item.lease_until = null;
}

/** `code`: why this attempt went back, when the job said it: the last one ends the request. */
function backToPending(
  s: PublisherState,
  item: QueueItem,
  now: number,
  outcome: string,
  code?: string,
): void {
  item.lease_id = null;
  item.lease_until = null;
  item.claim_epoch = null;
  // #1067 (the #1072 review L1): flipped, and only the answer to `done` (or the
  // run) was lost: the request is published, whatever the attempts say.
  if (prodItemPublished(s, item)) {
    finish(s, item, "done", "published", now);
    return;
  }
  // #1067 (the #1068 review): while a version of this prod request is, or may
  // be, on develop, a run that stopped is a wait, not an attempt (as in
  // `defer`): the request never fails by the count. Forward: the repair
  // (committed) or the next claim's `ref_observed` (committing); a committing
  // one that stays is told by `prod_commit_unresolved`.
  if (prodItemInFlight(s, item)) {
    item.attempts = Math.max(0, item.attempts - 1);
    item.state = "pending";
    item.outcome = outcome;
    return;
  }
  if (item.attempts >= PUBLISHER_LIMITS.maxAttempts) {
    finish(s, item, "failed", `${outcome}: attempts exhausted`, now);
    // #1067 (the #1069 review L5): a prod rollback tells its end once (`rollback_stuck`).
    if (prodRollbackReverting(s, item)) {
      markRollbackStuck(s, item, now, `${outcome}: attempts exhausted`);
      return;
    }
    const why = `${code ?? outcome}:attempts_exhausted`;
    const what = `${item.kind} ${item.item_id}: ${outcome}${code ? ` (${code})` : ""}`;
    if (!goesOn(s, item, why)) alert(s, now, "job_failed", item.channel, what);
    if (item.kind === "publish") failRequest(s, item, now, why);
    if (item.kind === "rollback") markRollbackStuck(s, item, now);
    return;
  }
  item.state = "pending";
  item.outcome = outcome;
}

/**
 * Time-driven housekeeping (the DO alarm, and before every claim): expired
 * leases go back to pending (3 attempts, then failed + alert, §4.2); a
 * publish waiting more than 30 min behind an unattributable failure fails
 * (D-57-3 ★a; not a prod one already published or in flight, #1067); old finished queue rows are pruned.
 */
export function tick(s: PublisherState, ctx: RuleContext): RuleResult {
  const { now } = ctx;
  let expired = 0;
  for (const item of Object.values(s.queue)) {
    if (item.state === "leased" && item.lease_until !== null && item.lease_until <= now) {
      expired += 1;
      backToPending(s, item, now, "lease_expired");
    }
  }
  for (const channel of CHANNELS) {
    const block = s.unattributable[channel];
    if (!block) continue;
    for (const item of pendingOf(s, channel, "publish")) {
      // #1067 (the #1076 review): a prod request already published, or whose commit is or
      // may be on develop, is never failed by the wait; `settleProdRequests` and the repair end it.
      if (prodItemPublished(s, item) || prodItemInFlight(s, item)) continue;
      const waitingSince = Math.max(item.enqueued_at, block.since);
      if (now - waitingSince >= PUBLISHER_LIMITS.unattributablePublishWaitMs) {
        finish(s, item, "failed", "blocked_by_unattributable_failure", now);
        failRequest(s, item, now, "blocked_by_unattributable_failure");
        alert(s, now, "publish_failed_while_blocked", channel, item.request_id ?? item.item_id);
      }
    }
  }
  settleProdRequests(s, now);
  const orphaned = reconcileRollbacks(s, now);
  const standing = announceStandingRollbackHolds(s, now);
  for (const [id, item] of Object.entries(s.queue)) {
    if (
      (item.state === "done" || item.state === "failed") &&
      item.finished_at !== null &&
      now - item.finished_at > PUBLISHER_LIMITS.queueRetentionMs
    ) {
      delete s.queue[id];
    }
  }
  const pruned = prune(s, now);
  return ok({ expired, orphaned_rollbacks: orphaned, standing_rollback_holds: standing, pruned });
}

/**
 * #802: a '*' hold stops ingest and publish on its channel. Nothing reaches
 * readers while it stands, but the site stops updating — so it is
 * re-announced every `rollbackHoldAlertMs` until it goes.
 */
function announceStandingRollbackHolds(s: PublisherState, now: number): number {
  let n = 0;
  for (const h of Object.values(s.holds)) {
    if (h.slug !== ROLLBACK_HOLD) continue;
    const last = h.alerted_at ?? h.created_at;
    if (now - last < PUBLISHER_LIMITS.rollbackHoldAlertMs) continue;
    h.alerted_at = now;
    const hours = Math.floor((now - h.created_at) / 3_600_000);
    alert(
      s,
      now,
      "rollback_hold_standing",
      h.channel,
      `${h.rollback_id ?? "rollback"} has held ingest and publish for ${hours} h (on ${h.version_id})`,
    );
    n += 1;
  }
  return n;
}

/**
 * #1058 (D-57-3 ★a on prod): the backstop that gives every prod request of
 * the stage-4 publish job (prod-publish.ts) an end, so a crash between its
 * steps never leaves one silently open. Pending (never leased) marked prod
 * publish items only; shadow and every other kind are untouched.
 *  - the request was published meanwhile (the repair flipped its committed
 *    version, or the job stopped between `flip` and `done`): the item ends
 *    `done` (`published`), no alert (the flip already told);
 *  - a version of the request is `committing`/`committed` (its commit may be
 *    on develop): left alone, the next claim's `ref_observed` and the repair
 *    alarm settle it (flip, or superseded + a rebuild item);
 *  - otherwise, once the request is older than its 30 minutes plus one lease
 *    (`PROD_REQUEST_STRAND_MS`; a job claimed inside the 30 minutes is refused
 *    by register / prepare_commit itself, with its own alert): the item and
 *    the request fail with one `prod_request_expired` alert.
 */
function settleProdRequests(s: PublisherState, now: number): void {
  for (const item of pendingOf(s, "prod", "publish")) {
    if (!containerVerdictJob(item)) continue;
    const rid = item.request_id;
    if (prodItemPublished(s, item)) {
      finish(s, item, "done", "published", now);
      continue;
    }
    if (rid !== null && versionInFlight(s, "prod", rid) !== undefined) continue;
    const since = (rid === null ? undefined : s.timings[rid]?.accepted_at) ?? item.enqueued_at;
    if (now - since < PROD_REQUEST_STRAND_MS) continue;
    finish(s, item, "failed", "request_expired", now);
    failRequest(s, item, now, "prod_request_expired");
    // #1108: such a request goes on to GitHub by itself.
    if (goesOn(s, item, "prod_request_expired")) continue;
    alert(s, now, "prod_request_expired", "prod", `${rid ?? item.item_id} (${item.item_id})`);
  }
  announceUnresolvedProdCommits(s, now);
}

/**
 * #1065 (the #1060 review): the backstop for a prod version left
 * `committing` (its develop update may have landed: the PATCH went out, then
 * the lease ran out or the DO call failed, and no later prod job claimed to
 * run `ref_observed`). The tick cannot read GitHub, so it TELLS: a
 * `prod_commit_unresolved` alert (`unresolved_alerted_at`) once the version is
 * older than the request's 30 minutes plus one lease, repeated every
 * `rollbackHoldAlertMs` while it stands (#1067, the #1068 review: it is the
 * only backstop when no claim comes). The repeat is a DO `alerts` row only:
 * the watchdog issue gets ONE finding per version, at the first alert, and a
 * repeat never reopens it once acknowledged. No job
 * can still be inside that commit then (register → ref update is one
 * attempt inside one 15-minute lease). Nothing changes state here: the
 * forward path is the next prod claim's `ref_observed` (the driver re-runs
 * the job), and the alert is what the operator sees meanwhile. Shadow
 * versions and versions without a Container verdict are never looked at.
 */
function announceUnresolvedProdCommits(s: PublisherState, now: number): void {
  for (const v of Object.values(s.versions)) {
    if (v.channel !== "prod" || v.state !== "committing") continue;
    if (!containerVersion(s, v)) continue;
    if (now - v.created_at < PROD_REQUEST_STRAND_MS) continue;
    const last = v.unresolved_alerted_at;
    if (last !== undefined && now - last < PUBLISHER_LIMITS.rollbackHoldAlertMs) continue;
    v.unresolved_alerted_at = now;
    alert(
      s,
      now,
      "prod_commit_unresolved",
      "prod",
      `${v.version_id} (${v.request_id ?? "-"}): ${v.publisher_commit ?? "-"} may be on develop; no job has settled it`,
    );
    const sha = v.publisher_commit;
    if (sha !== null && last === undefined)
      tellWatchdog(
        s,
        now,
        "prod_commit_unresolved",
        sha,
        `develop の ${sha.slice(0, 12)}: 本番に公開する版 ${v.version_id} の commit が develop に載ったか、45 分たっても確かめられていない（知らせた時点。develop の履歴にこの commit があるかを確かめる）`,
      );
  }
}

/** #1058: a version of `requestId` whose commit is, or may be, on the channel ref. */
function versionInFlight(
  s: PublisherState,
  channel: Channel,
  requestId: string,
): VersionRow | undefined {
  return Object.values(s.versions).find(
    (v) =>
      v.channel === channel &&
      v.request_id === requestId &&
      (v.state === "committing" || v.state === "committed"),
  );
}

/** #1067: a marked prod publish item whose request has a version in flight (`versionInFlight`). */
function prodItemInFlight(s: PublisherState, item: QueueItem): boolean {
  return (
    item.channel === "prod" &&
    item.kind === "publish" &&
    item.request_id !== null &&
    containerVerdictJob(item) &&
    versionInFlight(s, "prod", item.request_id) !== undefined
  );
}

/**
 * #1067: a marked prod publish item whose request a PROD version published
 * (#1065, the #1060 review: request ids share one namespace across channels).
 */
function prodItemPublished(s: PublisherState, item: QueueItem): boolean {
  if (item.channel !== "prod" || item.kind !== "publish" || !containerVerdictJob(item))
    return false;
  const r = item.request_id === null ? undefined : s.requests[item.request_id];
  const by = r?.published_version_id ? s.versions[r.published_version_id] : undefined;
  return r?.status === "published" && by?.channel === "prod";
}

function isOpen(item: QueueItem | undefined): boolean {
  return item !== undefined && (item.state === "pending" || item.state === "leased");
}

/** A rollback is running only while its queue item is pending or leased (#793 L1). */
export function rollbackActive(s: PublisherState, r: RollbackRecord): boolean {
  return r.state === "reverting" && isOpen(s.queue[r.queue_item_id]);
}

/**
 * Safety net for #793 L1: a `reverting` record whose queue item is no longer
 * pending/leased (finished by a path that did not settle the record, or
 * pruned) becomes `stuck` with an alert — it never stays `reverting`.
 */
function reconcileRollbacks(s: PublisherState, now: number): number {
  let n = 0;
  for (const r of Object.values(s.rollbacks)) {
    if (r.state !== "reverting" || rollbackActive(s, r)) continue;
    r.state = "stuck";
    alert(
      s,
      now,
      "rollback_stuck",
      r.channel,
      `${r.rollback_id} orphaned; stays on ${r.to_version_id}`,
    );
    n += 1;
  }
  return n;
}

/** Deletes the oldest rows beyond `max` from a list of [key, time] candidates. */
function overCap(candidates: [string, number][], max: number): string[] {
  if (candidates.length <= max) return [];
  return candidates
    .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, candidates.length - max)
    .map(([k]) => k);
}

/**
 * Retention (#793 review): every table the rules write is bounded. Old
 * finished requests/timings/rollbacks, old abandoned/superseded versions,
 * ledger rows whose version is gone and older than every kept version's row,
 * and past requeue days are deleted. Never deleted: open queue items' rows,
 * the pointer versions, versions a hold, a kept rollback or a kept published
 * request names, stuck rollbacks while their channel's hold stands, the newest
 * `keepFlippedPerChannel` flipped versions per channel, committing/committed/
 * built versions, and the newest ledger row per ref (condition 3).
 */
export function prune(s: PublisherState, now: number): number {
  const L = PUBLISHER_LIMITS;
  const old = (t: number | null) => t !== null && now - t > L.rowRetentionMs;
  let n = 0;
  // requeue counters: only today's and yesterday's UTC day matter.
  const days = new Set([utcDay(now), utcDay(now - 86_400_000)]);
  for (const k of Object.keys(s.requeue)) {
    if (!days.has(k.slice(k.lastIndexOf("|") + 1))) {
      delete s.requeue[k];
      n += 1;
    }
  }
  const openRequests = new Set(
    Object.values(s.queue)
      .filter((i) => isOpen(i) && i.request_id !== null)
      .map((i) => i.request_id!),
  );
  // requests + timings
  const finished: [string, number][] = [];
  for (const r of Object.values(s.requests)) {
    if (r.status !== "published" && r.status !== "failed") continue;
    if (openRequests.has(r.request_id)) continue;
    finished.push([r.request_id, r.published_at ?? r.failed_at ?? 0]);
  }
  const dropRequests = new Set([
    ...finished.filter(([, t]) => old(t)).map(([k]) => k),
    ...overCap(
      finished.filter(([, t]) => !old(t)),
      L.maxFinishedRequests,
    ),
  ]);
  for (const id of dropRequests) {
    delete s.requests[id];
    delete s.timings[id];
    n += 1;
  }
  for (const id of Object.keys(s.timings)) {
    if (!s.requests[id]) {
      delete s.timings[id];
      n += 1;
    }
  }
  // rollbacks
  // #795: a stuck record stays while its channel's rollback hold stands
  // (clear_rollback_hold names it, and the operator still needs it).
  const bound = new Set(Object.values(s.reverted_tips).map((b) => b.rollback_id));
  const doneRollbacks: [string, number][] = Object.values(s.rollbacks)
    .filter(
      (r) =>
        r.state !== "reverting" &&
        !isOpen(s.queue[r.queue_item_id]) &&
        !((r.state === "stuck" || r.state === "held") && rollbackHeld(s, r.channel)) &&
        // #878 (b): the record a binding names stays (a re-bind checks its bad commits).
        !bound.has(r.rollback_id),
    )
    .map((r) => [r.rollback_id, r.started_at]);
  for (const id of new Set([
    ...doneRollbacks.filter(([, t]) => old(t)).map(([k]) => k),
    ...overCap(
      doneRollbacks.filter(([, t]) => !old(t)),
      L.maxFinishedRollbacks,
    ),
  ])) {
    delete s.rollbacks[id];
    n += 1;
  }
  // versions
  const keep = new Set<string>();
  for (const p of Object.values(s.pointer)) if (p.version_id) keep.add(p.version_id);
  for (const h of Object.values(s.holds)) if (h.version_id) keep.add(h.version_id);
  // #795: a kept request's page names the version it was published in.
  for (const r of Object.values(s.requests)) {
    if (r.published_version_id) keep.add(r.published_version_id);
  }
  for (const r of Object.values(s.rollbacks)) {
    keep.add(r.to_version_id);
    if (r.from_version_id) keep.add(r.from_version_id);
    if (r.revert_version_id) keep.add(r.revert_version_id);
    for (const id of r.partial_version_ids ?? []) keep.add(id);
    for (const id of r.bad_version_ids) keep.add(id);
    for (const id of r.kept_version_ids ?? []) keep.add(id);
  }
  for (const channel of CHANNELS) {
    const newest = Object.values(s.versions)
      .filter((v) => v.channel === channel && v.flip_seq !== null)
      .sort((a, b) => (b.flip_seq ?? 0) - (a.flip_seq ?? 0))
      .slice(0, L.keepFlippedPerChannel)
      .map((v) => v.version_id);
    for (const id of newest) keep.add(id);
  }
  const prunable: [string, number][] = Object.values(s.versions)
    .filter(
      (v) =>
        (v.state === "abandoned" || v.state === "superseded" || v.state === "flipped") &&
        !keep.has(v.version_id) &&
        !isOpen(s.queue[v.queue_item_id]),
    )
    .map((v) => [v.version_id, v.created_at]);
  for (const id of new Set([
    ...prunable.filter(([, t]) => old(t)).map(([k]) => k),
    ...overCap(
      prunable.filter(([, t]) => !old(t)),
      L.maxPrunableVersions,
    ),
  ])) {
    delete s.versions[id];
    n += 1;
  }
  // ledger: rows of deleted versions that are older than every kept version's row on the ref.
  for (const ref of new Set(Object.values(s.ledger).map((e) => e.ref))) {
    const rows = Object.values(s.ledger).filter((e) => e.ref === ref);
    const newest = Math.max(...rows.map((e) => e.seq));
    const liveMin = Math.min(
      ...rows.filter((e) => s.versions[e.version_id] !== undefined).map((e) => e.seq),
    );
    for (const e of rows) {
      if (e.seq === newest || s.versions[e.version_id] !== undefined || e.seq > liveMin) continue;
      delete s.ledger[e.commit_sha];
      n += 1;
    }
  }
  return n;
}

function claimable(s: PublisherState, item: QueueItem, now: number): boolean {
  if (item.state !== "pending") return false;
  if (item.not_before !== null && item.not_before > now) return false;
  if (rollbackHeld(s, item.channel) && item.kind !== "rollback") return false;
  if (s.unattributable[item.channel] && (item.kind === "publish" || item.kind === "rebuild")) {
    return false;
  }
  return true;
}

/** The order of §4.2: rollback > publish (FIFO) > rebuild > ingest, with the ingest starvation guard. */
export function nextItem(s: PublisherState, now: number, channel?: Channel): QueueItem | null {
  const candidates = Object.values(s.queue).filter(
    (i) => (channel === undefined || i.channel === channel) && claimable(s, i, now),
  );
  if (candidates.length === 0) return null;
  const rank = (i: QueueItem): number => {
    if (i.kind === "ingest" && now - i.enqueued_at >= PUBLISHER_LIMITS.ingestStarveMs) {
      return 0.5; // ahead of publish once it has waited 30 min, still behind a rollback
    }
    return i.priority;
  };
  candidates.sort((a, b) => rank(a) - rank(b) || a.seq - b.seq);
  return candidates[0]!;
}

/**
 * #1073 (design 57 §19.8.3): `channel` limits the claim to that channel's
 * items. The shadow jobs send `shadow`, so an open prod channel never hands
 * them a prod item (they could only defer it, and the shadow ingest would
 * wait behind prod's rebuild). Omitted = every channel, as before. The lease
 * stays one for the whole queue (`busy`).
 */
export function claim(s: PublisherState, ctx: RuleContext, channel?: unknown): RuleResult {
  if (channel !== undefined && !channelAllowed(ctx, channel))
    return refuse(400, "channel_not_allowed");
  tick(s, ctx);
  const busy = activeLease(s, ctx.now);
  if (busy) return ok({ item: null, reason: "busy" });
  const item = nextItem(s, ctx.now, channel);
  if (!item) return ok({ item: null, reason: "empty" });
  if (!channelAllowed(ctx, item.channel)) return ok({ item: null, reason: "channel_not_allowed" });
  return leaseItem(s, ctx, item);
}

/**
 * #1065 (the #1060 review): the internal `claim_request` — the stage-4 prod
 * publish job claims ITS request's marked prod publish item, never the FIFO
 * head. With the global `claim` it took whatever came first (a shadow
 * publish, another request) and deferred it, which counted against that
 * item's 30-minute defer limit and left its own item to expire. Prod
 * publish items only (400 for any other target, before anything is
 * touched); the channel must be open (#1082: for this kind it is).
 * The §4.2 order still holds: a claimable rollback goes first
 * (`rollback_first`), one lease at a time (`busy`). No item / not claimable
 * yet (`not_before`, a hold) answers `item: null` with the reason: nothing
 * changes but the tick's own housekeeping.
 */
export function claimRequest(s: PublisherState, ctx: RuleContext, raw: unknown): RuleResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return refuse(400, "bad_claim_target");
  const req = raw as Record<string, unknown>;
  if (req.kind === "rollback") return claimRollback(s, ctx, req);
  if (
    req.kind !== "publish" ||
    typeof req.request_id !== "string" ||
    !REQUEST_ID_RE.test(req.request_id)
  )
    return refuse(400, "bad_claim_target");
  if (!channelAllowed(ctx, req.channel)) return refuse(400, "channel_not_allowed");
  if (req.channel !== "prod") return refuse(400, "claim_target_not_prod");
  const requestId = req.request_id;
  tick(s, ctx);
  if (activeLease(s, ctx.now)) return ok({ item: null, reason: "busy" });
  const item = Object.values(s.queue).find(
    (i) =>
      i.channel === "prod" &&
      i.kind === "publish" &&
      i.request_id === requestId &&
      i.state === "pending" &&
      containerVerdictJob(i),
  );
  if (!item) return ok({ item: null, reason: "target_missing" });
  if (!claimable(s, item, ctx.now)) return ok({ item: null, reason: "target_not_ready" });
  const first = nextItem(s, ctx.now);
  if (first !== null && first.kind === "rollback")
    return ok({ item: null, reason: "rollback_first" });
  // A version of this request whose commit is, or may be, on develop (an
  // earlier attempt crashed or lost the ref answer): the job looks its commit
  // up first and waits instead of building and proving again — the proof's
  // 30 minutes may be over by now although X is on develop (#1060 review).
  const v = versionInFlight(s, "prod", requestId);
  const res = leaseItem(s, ctx, item);
  res.body.in_flight =
    v === undefined
      ? null
      : { version_id: v.version_id, state: v.state, commit: v.publisher_commit };
  return res;
}

/**
 * #1067 (the #1069 review L2): `claim_request` for the prod rollback job —
 * its own record's item, never the FIFO head. With the global `claim` a job
 * called during its own 60 s defer leased a shadow item and deferred it,
 * which started that item's 30-minute limit. A rollback already goes first
 * in the §4.2 order, so only the one-lease rule (`busy`) and the item's own
 * `not_before` (`target_not_ready`) can make it wait.
 */
function claimRollback(
  s: PublisherState,
  ctx: RuleContext,
  req: Record<string, unknown>,
): RuleResult {
  const id = req.rollback_id;
  if (typeof id !== "string" || id.length === 0 || id.length > 64)
    return refuse(400, "bad_claim_target");
  if (!channelAllowed(ctx, req.channel)) return refuse(400, "channel_not_allowed");
  if (req.channel !== "prod") return refuse(400, "claim_target_not_prod");
  tick(s, ctx);
  if (activeLease(s, ctx.now)) return ok({ item: null, reason: "busy" });
  const r = s.rollbacks[id];
  const item = r === undefined ? undefined : s.queue[r.queue_item_id];
  if (
    !r ||
    r.channel !== "prod" ||
    r.state !== "reverting" ||
    !item ||
    item.state !== "pending" ||
    !prodRollbackItem(item) ||
    rollbackOf(s, item) !== r
  )
    return ok({ item: null, reason: "target_missing" });
  if (!claimable(s, item, ctx.now)) return ok({ item: null, reason: "target_not_ready" });
  return leaseItem(s, ctx, item);
}

/**
 * #1073 (design 57 §19.8.4): what the prod publish job's dry run needs from
 * the DO — the cursor, the pointer version's base, the holds, where the
 * request stands, whether another request already used this V or A, and (the
 * #1075 review) the active lease, an unattributable failure and the bound tip. A pure
 * read (never `pointerOf`, which creates a row; no `tick`), so it answers
 * while the prod channel is closed too: nothing can be written through it.
 */
export function prodPublishInspect(
  s: PublisherState,
  now: number,
  req: { request_id?: unknown; verify_run?: unknown; source_run?: unknown },
): RuleResult {
  const { request_id: id, verify_run: verifyRun, source_run: sourceRun } = req;
  if (
    Object.keys(req).length !== 3 ||
    typeof id !== "string" ||
    !REQUEST_ID_RE.test(id) ||
    typeof verifyRun !== "string" ||
    typeof sourceRun !== "string"
  )
    return refuse(400, "bad_inspect_request");
  const pointerVersion = s.pointer.prod?.version_id ?? null;
  const lease = activeLease(s, now);
  const request = Object.hasOwn(s.requests, id) ? s.requests[id] : undefined;
  return ok({
    pointer_base_tip:
      (pointerVersion === null ? undefined : s.versions[pointerVersion])?.base_tip ?? null,
    cursor: s.cursor.prod ?? null,
    holds: Object.values(s.holds)
      .filter((h) => h.channel === "prod")
      .map((h) => h.slug),
    request_status: request?.status ?? null,
    in_flight: versionInFlight(s, "prod", id) !== undefined,
    // The register's `verify_proof_reused` rule.
    proof_reused: Object.values(s.versions).some(
      (v) =>
        v.verify_provenance !== undefined &&
        v.request_id !== id &&
        (v.verify_provenance.verify.run === verifyRun ||
          v.verify_provenance.source.run === sourceRun),
    ),
    // #1073 (the #1075 review): what `claim_request` and the register would stop at.
    // One lease for the whole queue, so a shadow job's counts too.
    lease: lease && {
      channel: lease.channel,
      kind: lease.kind,
      request_id: lease.request_id,
      until: lease.lease_until,
    },
    unattributable_since: s.unattributable.prod?.since ?? null,
    reverted_tip: s.reverted_tips.prod?.tip ?? null,
    ...(request?.hand_over === true ? { routed: routedStanding(s, request) } : {}),
  });
}

/** #1108: what a hand-over has to know beyond `request_status` and `in_flight`. */
function routedStanding(s: PublisherState, request: RequestRow) {
  const mine = Object.values(s.versions).filter(
    (v) => v.channel === "prod" && v.request_id === request.request_id,
  );
  const landed = mine.find((v) => v.committed_at !== null);
  return {
    failure: request.failure ?? null,
    /** The commit that is on develop for it, whatever became of the version. */
    commit: landed?.publisher_commit ?? null,
    superseded: mine.some((v) => v.state === "superseded" && v.flipped_at === null),
    unresolved: mine.some((v) => v.state === "committing" && v.unresolved_alerted_at !== undefined),
  };
}

/** The lease of one claimable item (shared by `claim` and `claim_request`). */
function leaseItem(s: PublisherState, ctx: RuleContext, item: QueueItem): RuleResult {
  item.state = "leased";
  item.attempts += 1;
  item.lease_id = `l-${ctx.newId()}`;
  item.lease_until = ctx.now + PUBLISHER_LIMITS.leaseMs;
  item.not_before = null;
  const pointer = pointerOf(s, item.channel);
  item.claim_epoch = pointer.epoch;
  if (item.kind === "publish") {
    setRequestStatus(s, item.request_id, "building", ctx.now);
    const t = item.request_id ? s.timings[item.request_id] : undefined;
    if (t) t.attempts = item.attempts;
  }
  return ok({
    item: {
      item_id: item.item_id,
      kind: item.kind,
      channel: item.channel,
      payload: item.payload,
      request_id: item.request_id,
      attempts: item.attempts,
      // #988 3: the DO's judgement; a Worker job runs only when this is not `false`.
      container: containerVerdictJob(item),
    },
    lease_id: item.lease_id,
    lease_until: item.lease_until,
    epoch: pointer.epoch,
    pointer_version_id: pointer.version_id,
    // #973: the Publisher commit the pointer serves (null: no pointer / commit-less version).
    pointer_commit:
      (pointer.version_id === null ? undefined : s.versions[pointer.version_id])
        ?.publisher_commit ?? null,
    cursor: s.cursor[item.channel] ?? null,
    // #963 3 (D-57-23): a prod job proves T descends from this (null: no pointer version).
    pointer_base_tip:
      (pointer.version_id === null ? undefined : s.versions[pointer.version_id])?.base_tip ?? null,
    // A rebuild of S is S's retry: S itself is built from the tip, the other holds stay.
    holds: themeHolds(s, item.channel)
      .filter((h) => !(item.kind === "rebuild" && h.slug === item.payload.slug))
      .map((h) => ({ slug: h.slug, version_id: h.version_id })),
    unresolved_commits: unresolvedCommits(s, item.channel, ctx.now),
    // #878 (b): a non-rollback job must build from this tip (null = any tip).
    reverted_tip: item.kind === "rollback" ? null : (s.reverted_tips[item.channel]?.tip ?? null),
  });
}

export function extendLease(s: PublisherState, ctx: RuleContext, leaseId: unknown): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  item.lease_until = ctx.now + PUBLISHER_LIMITS.leaseMs;
  return ok({ lease_until: item.lease_until });
}

// ----------------------------------------------------------- version steps

export interface RegisterVersion {
  version_id: string;
  base_tip: string;
  /** §5.1 step 7: the built P differs from T's, so a commit X follows. */
  will_commit: boolean;
  themes?: string[];
  /**
   * #876: the gate verdict of the built tree. Required for a rollback job
   * (§12 PR8 (2)(3)): it must have passed G1..G10 on `base_tip`, and a
   * `retry_rollback` job's verdict must be the ingest form.
   */
  gate?: GateSummary;
  /**
   * #973 5 (D-57-20): the DO cursor the caller proved `base_tip` to descend
   * from on GitHub (null = no cursor yet). Must equal the stored cursor of
   * the channel (shadow); without it the flip never moves the shadow cursor.
   */
  cursor_from?: string | null;
  /** #973 6 (D-57-21): aggregate paths whose bytes are not GitHub's at `base_tip`. */
  aggregates_unverified?: string[];
  /** #963 3 (D-57-23): prod only (required there); internal op only, like the proofs above. */
  prod_freshness?: ProdFreshnessProof;
  /**
   * #1054 (D-57-32/37): a non-shadow Container publish only (required
   * there); internal op only. The Worker's job builds it from R2
   * (prod-provenance.ts `proveVerifyProvenance`); the DO re-checks it here,
   * at the flip and at the out-of-lease repair (`prodContainerProblem`).
   */
  verify_provenance?: VerifyProvenanceProof;
  /** #1067 (D-57-38): a non-shadow rollback's Vr only (required there); internal op only. */
  rollback_evidence?: unknown;
}

/**
 * #963 3 (D-57-23 ★): how old T (`base_tip`) may be on the prod channel.
 * "Reachable from develop" alone also admits an old ancestor — one built by
 * code from before a gate fix. So a prod version must be built from a T that
 * descends from the base_tip of the version the prod pointer serves, and
 * that is at most `maxBehindCommits` commits and `maxBehindMs` behind the
 * develop tip. The time is develop's own history span (committer date of the
 * tip minus T's, as GitHub reports them) plus the time since the check, so it
 * keeps counting until the flip — the out-of-lease repair re-checks it too.
 * Shadow is unchanged (D-57-20's forward-only cursor).
 */
export const PROD_FRESHNESS_LIMITS = Object.freeze({
  maxBehindCommits: 50,
  maxBehindMs: 2 * 60 * 60_000,
});

/**
 * #963 3: what the job proved on GitHub before `register_version_internal`
 * (prod; `prod-freshness.ts` `proveProdFreshness`). `pointer_base` = the
 * pointer version's `base_tip` it compared T against (`compare
 * pointer_base...T` = ahead | identical; null = no pointer version yet);
 * `develop_tip` + `behind_by` = `compare T...develop` (`total_commits`; 0 =
 * T is the tip); `behind_ms` = the tip's committer date minus T's (0 when
 * `behind_by` is 0; never negative).
 */
export interface ProdFreshnessProof {
  pointer_base: string | null;
  develop_tip: string;
  behind_by: number;
  behind_ms: number;
}

export interface ProdFreshnessRecord extends ProdFreshnessProof {
  checked_at: number;
}

/** #963 3: the proof's shape (null = malformed). */
export function parseProdFreshness(raw: unknown, baseTip: string): ProdFreshnessProof | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const f = raw as Record<string, unknown>;
  const pb = f.pointer_base;
  if (pb !== null && (typeof pb !== "string" || !SHA1_RE.test(pb))) return null;
  if (typeof f.develop_tip !== "string" || !SHA1_RE.test(f.develop_tip)) return null;
  const n = f.behind_by;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0) return null;
  const ms = f.behind_ms;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  // T is the tip exactly when nothing is behind it.
  if ((n === 0) !== (f.develop_tip === baseTip)) return null;
  if (n === 0 && ms !== 0) return null;
  return {
    pointer_base: pb as string | null,
    develop_tip: f.develop_tip,
    behind_by: n,
    behind_ms: ms,
  };
}

/**
 * #963 3 (D-57-23): why a prod version may not commit / flip now (null =
 * fresh enough). Run at register, ledger, flip and the out-of-lease repair.
 * Never for shadow, and never for a rollback's flip back to an older
 * version (that path is applyFlip `rollbackTarget`, not a new build).
 */
export function prodFreshnessProblem(
  s: PublisherState,
  v: { channel: Channel; prod_freshness?: ProdFreshnessRecord },
  now: number,
): string | null {
  if (v.channel !== "prod") return null;
  const f = v.prod_freshness;
  if (f === undefined) return "prod_freshness_required";
  const p = pointerOf(s, "prod");
  const served = p.version_id === null ? undefined : s.versions[p.version_id];
  if (f.pointer_base !== (served?.base_tip ?? null)) return "pointer_moved";
  if (f.behind_by > PROD_FRESHNESS_LIMITS.maxBehindCommits) return "tip_too_far_behind";
  const since = Math.max(0, now - f.checked_at);
  if (f.behind_ms + since > PROD_FRESHNESS_LIMITS.maxBehindMs) return "tip_too_old";
  return null;
}

/** #876: parse the gate summary of `register_version` (null = malformed). */
export function parseGateSummary(raw: unknown): GateRecord | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const g = raw as Record<string, unknown>;
  if (g.schema !== GATE_VERDICT_SCHEMA) return null;
  if (g.mode !== "publish" && g.mode !== "ingest") return null;
  if (g.verdict !== "pass" && g.verdict !== "fail") return null;
  if (typeof g.tip !== "string" || !SHA1_RE.test(g.tip)) return null;
  if (g.tree !== null && (typeof g.tree !== "string" || !SHA1_RE.test(g.tree))) return null;
  const files = g.files_sha256 ?? null;
  if (files !== null && (typeof files !== "string" || !SHA256_RE.test(files))) return null;
  if (!Array.isArray(g.gates) || g.gates.length > 2 * GATE_IDS.length) return null;
  const status = new Map<string, string>();
  for (const x of g.gates as unknown[]) {
    if (typeof x !== "object" || x === null) return null;
    const { id, status: st } = x as Record<string, unknown>;
    if (typeof id !== "string" || typeof st !== "string" || status.has(id)) return null;
    status.set(id, st);
  }
  const passed =
    g.verdict === "pass" &&
    g.tree !== null &&
    files !== null &&
    GATE_IDS.every((id) => status.get(id) === "passed") &&
    status.size === GATE_IDS.length;
  return {
    mode: g.mode,
    passed,
    tip: g.tip,
    tree: (g.tree as string | null) ?? null,
    files_sha256: files as string | null,
  };
}

/** #876: the rollback job was re-queued by `retry_rollback` (its gate must be the ingest form). */
function isRetriedRollback(item: QueueItem): boolean {
  return item.kind === "rollback" && item.payload.retry === true;
}

/**
 * #884 (#881 review, design 57 §12 PR8c): the gate form a job's verdict must
 * have. publish / rebuild = a candidate overlaid on T (`publish`); ingest =
 * T as it is (`ingest`); a `retry_rollback` job = `ingest` (#876: the tip
 * carries the human PR's deletions); a first rollback job = either (null).
 */
export function requiredGateMode(item: QueueItem): "publish" | "ingest" | null {
  switch (item.kind) {
    case "publish":
    case "rebuild":
      return "publish";
    case "ingest":
      return "ingest";
    case "rollback":
      return isRetriedRollback(item) ? "ingest" : null;
    case "handback":
      return null;
  }
}

/** #884: the job kinds whose versions need a passed verdict (handback moves a fixed file, no gate). */
function gateRequired(item: QueueItem): boolean {
  // #1067 (D-57-40): a prod rollback's Vr is bound by its evidence instead.
  return item.kind !== "handback" && !prodRollbackItem(item);
}

/**
 * #876 (§12 PR8 (2)(3)) + #884: a version may only commit, flip or (a
 * rollback) end `held` with a gate verdict that passed G1..G10, carries the
 * tree and files digest it binds (#884), and has the job's form (#884: a
 * publish/rebuild verdict is `publish`, an ingest or `retry_rollback`
 * verdict is `ingest`). A rollback's verdict must also be for the
 * version's own tip (#876). Other kinds may report the verdict of the tip
 * they built on before a §5.4 re-apply onto T' (no gate rerun): their bytes
 * stay bound by `files_sha256` at `prepare_commit`.
 */
function gateProblem(
  item: QueueItem,
  v: Pick<VersionRow, "base_tip" | "gate"> & Pick<Partial<VersionRow>, "rollback_evidence">,
): string | null {
  // #1067 (D-57-38 ★): a prod rollback's Vr is bound by its evidence (the
  // published version it returns to, `prodRollbackEvidenceProblem`), never by
  // a Container verdict: a rollback makes no new data to gate.
  if (item.kind === "rollback" && item.channel !== "shadow")
    return v.rollback_evidence === undefined ? "rollback_evidence_required" : null;
  if (!gateRequired(item)) return null;
  const g = v.gate ?? null;
  if (g === null) return "gate_required";
  if (!g.passed) return "gate_not_passed";
  if (typeof g.files_sha256 !== "string" || g.tree === null) return "gate_unbound";
  if (item.kind === "rollback" && g.tip !== v.base_tip) return "gate_tip_mismatch";
  const mode = requiredGateMode(item);
  if (mode !== null && g.mode !== mode) return `gate_mode_must_be_${mode}`;
  return null;
}

/** #878 (b): the channel's standing tip binding (set by `clear_rollback_hold`), if any. */
export function pendingTipBinding(s: PublisherState, channel: Channel): RevertedTipBinding | null {
  return s.reverted_tips[channel] ?? null;
}

/**
 * #878 (b): a non-rollback version of the channel built from (or a job
 * ending `unchanged` at) `tip`: the problem while the binding names another
 * tip (null = no binding, a rollback, or the bound tip).
 */
function tipBindingProblem(
  s: PublisherState,
  channel: Channel,
  kind: JobKind,
  tip: string,
): RevertedTipBinding | null {
  if (kind === "rollback") return null;
  const b = pendingTipBinding(s, channel);
  return b === null || b.tip === tip ? null : b;
}

/** #878 (b): refuse (and alert once per refused tip) a build not from the bound tip. */
function tipBindingRefusal(
  s: PublisherState,
  now: number,
  item: QueueItem,
  tip: string,
  where: string,
): RuleResult | null {
  const b = tipBindingProblem(s, item.channel, item.kind, tip);
  if (b === null) return null;
  if (b.refused_tip !== tip) {
    b.refused_tip = tip;
    alert(
      s,
      now,
      "reverted_tip_unbound",
      item.channel,
      `${b.rollback_id}: ${item.kind} ${where} from ${tip}, but the operator checked ${b.tip} — check the new tip and clear_rollback_hold again`,
    );
  }
  return refuse(409, "tip_not_reverted_tip", {
    rollback_id: b.rollback_id,
    reverted_tip: b.tip,
  });
}

/**
 * #878 (b): a non-rollback version built from the bound tip flipped (in its
 * job or by repair — called from `applyFlip`), or a job was `unchanged` at
 * it: the binding is used up.
 */
function useTipBinding(
  s: PublisherState,
  now: number,
  channel: Channel,
  kind: JobKind,
  tip: string,
): void {
  const b = pendingTipBinding(s, channel);
  if (kind === "rollback" || b === null || b.tip !== tip) return;
  delete s.reverted_tips[channel];
  alert(s, now, "reverted_tip_bound", channel, `${b.rollback_id}: built from ${tip}`);
}

/**
 * #1054 (design 57 §19.6 PR-e, D-57-17/31/32/37): the stage-4 rule that
 * replaced the `CONTAINER_OUTPUT_PROTECTED` tripwire. A verdict made in the
 * pipeline Container decides a NON-shadow version only when it is a verify
 * run's (V, `gate.code: image`): V ran image code only, read no outside data
 * and gated a candidate named by content (D-57-31). The Worker's own job
 * re-reads V's release, V's run records and A's DO-written manifest by the
 * sha256 V's DO pinned (prod-provenance.ts) and hands the result to the DO
 * as the internal proof `verify_provenance`. Trust (D-57-31, wording fixed
 * in #1058): what is never evidence is A's word — the generating run read
 * outside data, so its summary, verdict fields and aggregates are not read.
 * V's verdict and V's rebuilt aggregates ARE trusted, as the output of the
 * image's own code run on content-named inputs (the same trust the image
 * has everywhere); the job only proves, from DO-written records, that the
 * release really is V's. Without the proof the refusal is the tripwire's old one
 * (409 `container_verdict_unprotected`): a version with no marker, or half
 * of one, never registers. Only `publish` jobs carry it: a Container ingest
 * has no verify form and stays refused on prod. A rollback's Vr is outside
 * this rule as before #1054 (D-57-38): the prod rollback job that brings it
 * under its own rule (D-57-25 (2)) is a later PR, needed before prod opens.
 * Shadow never takes the proof (400) and is unchanged. Which
 * ops take prod at all is publisher-object.ts's (#1082: the operator's publish
 * job's only); this rule is what holds for the versions it registers.
 */
export const VERIFY_PROVENANCE_SCHEMA = "publisher-verify-provenance-v1";
/** D-57-3 ★a: a request fails (and is told so) 30 min after it started. */
export const VERIFY_REQUEST_MAX_MS = 30 * 60_000;
/** The Container's clock vs the DO's (pipeline run-candidate.ts CANDIDATE_EVENT_SKEW_MS). */
export const VERIFY_EVENT_SKEW_MS = 2 * 60_000;
/** D-57-37 ★a: only a request's quick build pairs with V for prod (background is shadow only). */
export const VERIFY_PROD_LANES: readonly string[] = Object.freeze(["quick"]);
/**
 * #1058: when the tick fails a prod request no job finished (the 30 minutes
 * plus one lease: a job that claimed inside the 30 minutes meets the
 * register / prepare_commit refusal first, with its own alert).
 */
export const PROD_REQUEST_STRAND_MS = VERIFY_REQUEST_MAX_MS + PUBLISHER_LIMITS.leaseMs;
/**
 * #1067 (the #1066 review): a prod version whose develop update went out
 * less than this long ago is never given up when a look does not find its
 * commit on develop (a lost answer's update may still be landing, a read may
 * lag): it stays `committing` and the job waits.
 */
export const PROD_ABANDON_MIN_AGE_MS = 5 * 60_000;
/**
 * #1067: for this long after it was found NOT on develop and given up (its
 * version abandoned, `not_on_ref_at`), a prod commit is still handed to
 * every prod claim to look up again; a late landing is told once
 * (`prod_abandoned_commit_landed`, and the watchdog finding
 * `abandoned_commit_on_ref`). Afterwards the daily check finds it (same
 * finding key, so the issue names it once either way).
 */
export const PROD_LANDING_WATCH_MS = 24 * 3_600_000;

/** The time part of the provenance rule: the claimed item's request as the DO holds it. */
function requestAt(
  s: PublisherState,
  now: number,
  item: QueueItem,
): { now: number; requestSlug: unknown; requestStartedAt: number | null; requestFailed: boolean } {
  const rid = item.request_id;
  return {
    now,
    requestSlug: item.payload.slug,
    requestStartedAt: rid === null ? null : (s.timings[rid]?.accepted_at ?? null),
    requestFailed: rid !== null && s.requests[rid]?.status === "failed",
  };
}

/**
 * #1058 (#1055 review low): `prepare_commit` is the last DO step before the
 * ref update on develop (the first write a reader can see), so the whole
 * provenance rule runs there again WITH its time part: the request's 30
 * minutes (D-57-3, D-57-37 (3)) and that the request has not failed
 * meanwhile. Null for shadow and for versions without a Container verdict.
 * Crash between steps: nothing external is written yet (the commit object is
 * unreachable, the prod manifest unreferenced); the job abandons the version
 * and ends the item `failed` (job_failed alert), or, if it stops first, the
 * lease expires and the tick ends the request (`prod_request_expired`).
 */
function prodPrepareProblem(
  s: PublisherState,
  now: number,
  item: QueueItem,
  v: VersionRow,
): string | null {
  const container = (containerVerdictJob(item) || containerVersion(s, v)) && v.kind !== "rollback";
  const pp = prodContainerProblem(v.channel, container, v);
  if (pp !== null || v.channel === "shadow" || !container) return pp;
  return verifyProvenanceProblem(v.verify_provenance!, v, requestAt(s, now, item));
}

export interface VerifyProvenanceProof {
  schema: typeof VERIFY_PROVENANCE_SCHEMA;
  /** V: its run, slot, release manifest key, the sha256 of the bytes read, its image-code record. */
  verify: {
    run: string;
    slot: string;
    manifest_key: string;
    manifest_sha256: string;
    gate_code_record: string;
  };
  /** A, as V's DO pinned it and the job re-read it (sha256 equal to the pin). */
  source: {
    form: "candidate" | "release";
    run: string;
    slot: string;
    manifest_key: string;
    manifest_sha256: string;
    lane: string;
    /** A's `startedAt` from A's DO-written record (ms). */
    started_at: number;
    /** The one theme A built (the candidate's slug / the release's changed theme). */
    slug: string;
  };
  /** V's T and V's verdict digest (bound to the registered gate summary). */
  base_tip: string;
  files_sha256: string;
  /** The gate's event time (V's release = A's draft, checked within A's run). */
  event_time: string;
  /** V's release manifest `created_at` (the DO's clock, ms). */
  verdict_at: number;
  /** The marker's shadow-only features A ran with (must be empty). */
  shadow_only: string[];
  /** V's rebuilt aggregates == A's: true / false; null = A had none (candidate form). */
  aggregates_match: boolean | null;
  /** Served paths V's release removes (must be 0) and the served paths at T it lacks. */
  removed: number;
  dropped: number;
  int8_kernel: string;
  /** The theme's size at T (null = new theme) and in V's release. */
  theme_size: {
    before: { nodes: number; edges: number } | null;
    after: { nodes: number; edges: number };
  };
}

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const SLOT_RE = /^shadow-[0-9]$/;
const VERIFY_RELEASE_KEY_RE =
  /^releases\/shadow\/[0-9]{8}T[0-9]{6}Z-v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}\.json$/;
const VERIFY_CANDIDATE_KEY_RE =
  /^candidates\/shadow\/[0-9]{8}T[0-9]{6}Z-c-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}\.json$/;
const ISO_SECOND_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z$/;

function exactKeys(o: Record<string, unknown>, keys: readonly string[]): boolean {
  const have = Object.keys(o).sort();
  const want = [...keys].sort();
  return have.length === want.length && have.every((k, i) => k === want[i]);
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 10_000_000;
const isMs = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v > 0 && v < 8.64e15;

function parseSize(v: unknown): { nodes: number; edges: number } | null {
  if (!isPlain(v) || !exactKeys(v, ["nodes", "edges"])) return null;
  return isCount(v.nodes) && isCount(v.edges) ? { nodes: v.nodes, edges: v.edges } : null;
}

/** #1054: the strict shape of `verify_provenance` (null = 400 `bad_verify_provenance`). */
export function parseVerifyProvenance(raw: unknown): VerifyProvenanceProof | null {
  if (!isPlain(raw)) return null;
  const keys = [
    "schema",
    "verify",
    "source",
    "base_tip",
    "files_sha256",
    "event_time",
    "verdict_at",
    "shadow_only",
    "aggregates_match",
    "removed",
    "dropped",
    "int8_kernel",
    "theme_size",
  ];
  if (!exactKeys(raw, keys) || raw.schema !== VERIFY_PROVENANCE_SCHEMA) return null;
  const v = raw.verify;
  if (
    !isPlain(v) ||
    !exactKeys(v, ["run", "slot", "manifest_key", "manifest_sha256", "gate_code_record"]) ||
    typeof v.run !== "string" ||
    !RUN_ID_RE.test(v.run) ||
    typeof v.slot !== "string" ||
    !SLOT_RE.test(v.slot) ||
    typeof v.manifest_key !== "string" ||
    !VERIFY_RELEASE_KEY_RE.test(v.manifest_key) ||
    typeof v.manifest_sha256 !== "string" ||
    !SHA256_RE.test(v.manifest_sha256) ||
    typeof v.gate_code_record !== "string" ||
    !SHA256_RE.test(v.gate_code_record)
  )
    return null;
  const a = raw.source;
  if (
    !isPlain(a) ||
    !exactKeys(a, [
      "form",
      "run",
      "slot",
      "manifest_key",
      "manifest_sha256",
      "lane",
      "started_at",
      "slug",
    ]) ||
    (a.form !== "candidate" && a.form !== "release") ||
    typeof a.run !== "string" ||
    !RUN_ID_RE.test(a.run) ||
    a.run === v.run ||
    typeof a.slot !== "string" ||
    !SLOT_RE.test(a.slot) ||
    typeof a.manifest_key !== "string" ||
    !(a.form === "candidate" ? VERIFY_CANDIDATE_KEY_RE : VERIFY_RELEASE_KEY_RE).test(
      a.manifest_key,
    ) ||
    typeof a.manifest_sha256 !== "string" ||
    !SHA256_RE.test(a.manifest_sha256) ||
    typeof a.lane !== "string" ||
    a.lane.length > 32 ||
    !isMs(a.started_at) ||
    typeof a.slug !== "string" ||
    !SLUG_RE.test(a.slug)
  )
    return null;
  if (typeof raw.base_tip !== "string" || !SHA1_RE.test(raw.base_tip)) return null;
  if (typeof raw.files_sha256 !== "string" || !SHA256_RE.test(raw.files_sha256)) return null;
  if (
    typeof raw.event_time !== "string" ||
    !ISO_SECOND_RE.test(raw.event_time) ||
    !Number.isFinite(Date.parse(raw.event_time))
  )
    return null;
  if (!isMs(raw.verdict_at)) return null;
  const so = raw.shadow_only;
  if (
    !Array.isArray(so) ||
    so.length > 16 ||
    so.some((x) => typeof x !== "string" || x.length > 64)
  )
    return null;
  const am = raw.aggregates_match;
  if (am !== null && typeof am !== "boolean") return null;
  if (!isCount(raw.removed) || !isCount(raw.dropped)) return null;
  if (typeof raw.int8_kernel !== "string" || raw.int8_kernel.length > 32) return null;
  const ts = raw.theme_size;
  if (!isPlain(ts) || !exactKeys(ts, ["before", "after"])) return null;
  const before = ts.before === null ? null : parseSize(ts.before);
  const after = parseSize(ts.after);
  if ((ts.before !== null && before === null) || after === null) return null;
  return {
    schema: VERIFY_PROVENANCE_SCHEMA,
    verify: {
      run: v.run,
      slot: v.slot,
      manifest_key: v.manifest_key,
      manifest_sha256: v.manifest_sha256,
      gate_code_record: v.gate_code_record,
    },
    source: {
      form: a.form,
      run: a.run,
      slot: a.slot,
      manifest_key: a.manifest_key,
      manifest_sha256: a.manifest_sha256,
      lane: a.lane,
      started_at: a.started_at,
      slug: a.slug,
    },
    base_tip: raw.base_tip,
    files_sha256: raw.files_sha256,
    event_time: raw.event_time,
    verdict_at: raw.verdict_at,
    shadow_only: [...(so as string[])],
    aggregates_match: am as boolean | null,
    removed: raw.removed,
    dropped: raw.dropped,
    int8_kernel: raw.int8_kernel,
    theme_size: { before, after },
  };
}

/**
 * #1054: why a proof does not admit this version (null = it does). The
 * checks that do not depend on time run at register, at the flip and at the
 * out-of-lease repair; `at.register` adds the request's age (D-57-3).
 * Every answer is a refusal code (409); nothing here opens a path.
 */
export function verifyProvenanceProblem(
  p: VerifyProvenanceProof,
  v: { base_tip: string; themes: readonly string[]; gate?: GateRecord | null },
  at?: {
    now: number;
    requestSlug: unknown;
    requestStartedAt: number | null;
    requestFailed: boolean;
  },
): string | null {
  if (p.base_tip !== v.base_tip) return "verify_tip_mismatch";
  const g = v.gate;
  if (!g || g.mode !== "publish" || !g.passed || g.files_sha256 !== p.files_sha256)
    return "verify_files_mismatch";
  if (p.int8_kernel !== "x64-vnni") return "verify_source_kernel";
  // #1037 L3 / #1011: a run with a shadow-only feature never reaches prod.
  if (p.shadow_only.length > 0) return "verify_shadow_only";
  // D-57-32 (aggregates): only V's are used. A release source's must have
  // matched (false = refuse and tell); a candidate has none to compare
  // (null = "nothing to compare", never read as a match).
  if (p.aggregates_match === false) return "verify_aggregates_mismatch";
  if (p.source.form === "release" && p.aggregates_match !== true)
    return "verify_aggregates_unknown";
  if (p.source.form === "candidate" && p.aggregates_match !== null)
    return "verify_aggregates_unexpected";
  // §19.7.2 table: a deletion or a shrinking theme never reaches prod this way.
  if (p.removed > 0 || p.dropped > 0) return "verify_removes_files";
  const b = p.theme_size.before;
  if (b !== null && (p.theme_size.after.nodes < b.nodes || p.theme_size.after.edges < b.edges))
    return "verify_theme_shrinks";
  // D-57-37 ★a: quick (request) builds only.
  if (!VERIFY_PROD_LANES.includes(p.source.lane)) return "verify_lane_not_quick";
  // The one theme of the version is A's theme.
  if (v.themes.length !== 1 || v.themes[0] !== p.source.slug) return "verify_theme_mismatch";
  // The event time lies inside A's run (its start .. V's verdict).
  const ev = Date.parse(p.event_time);
  if (
    p.verdict_at < p.source.started_at ||
    ev < p.source.started_at - VERIFY_EVENT_SKEW_MS ||
    ev > p.verdict_at + VERIFY_EVENT_SKEW_MS
  )
    return "verify_event_time_out_of_range";
  if (at === undefined) return null;
  // The request's theme (the queue item's payload) is A's theme.
  if (at.requestSlug !== p.source.slug) return "verify_theme_not_requested";
  // D-57-3: a candidate past the request's 30 minutes never publishes, also
  // not through a later V' (the verdict's time counts, and the register's).
  const start = Math.min(p.source.started_at, at.requestStartedAt ?? p.source.started_at);
  if (at.requestFailed) return "verify_request_failed";
  if (p.verdict_at - start > VERIFY_REQUEST_MAX_MS || at.now - start > VERIFY_REQUEST_MAX_MS)
    return "verify_request_expired";
  return null;
}

/**
 * #1054: the non-shadow Container rule at the flip and the repair (the
 * register runs `verifyProvenanceProblem` with the time checks itself).
 * Null for shadow and for versions that carry no Container verdict.
 */
export function prodContainerProblem(
  channel: Channel,
  container: boolean,
  v: Pick<VersionRow, "kind" | "base_tip" | "themes" | "gate" | "verify_provenance">,
): string | null {
  if (channel === "shadow" || !container) return null;
  if (v.verify_provenance === undefined) return "container_verdict_unprotected";
  if (v.kind !== "publish") return "verify_provenance_not_publish";
  return verifyProvenanceProblem(v.verify_provenance, v);
}

/** A pipeline run's request / queue item id in its manifest (src/pipeline/run-release.ts). */
export const CONTAINER_RUN_REQUEST_PREFIX = "shadow-run-";

/** The pre-#986 heuristic: a pipeline run's request id, or a payload naming its release. */
function legacyContainerHeuristic(
  requestId: string | null | undefined,
  payload: Record<string, unknown> | undefined,
): boolean {
  if (typeof requestId === "string" && requestId.startsWith(CONTAINER_RUN_REQUEST_PREFIX))
    return true;
  return Object.hasOwn(payload ?? {}, "manifest_key");
}

/**
 * #986 1: what the public `enqueue` refuses (`container_job_internal_only`):
 * any job the old heuristic would call a Container job, or an ingest whose
 * payload names a run.
 */
function looksLikeContainerJob(
  kind: JobKind,
  requestId: string | null | undefined,
  payload: Record<string, unknown>,
): boolean {
  if (kind === "ingest") {
    const run = containerIngestPayload(payload);
    return run !== null && run !== "bad";
  }
  return legacyContainerHeuristic(requestId, payload);
}

/**
 * #963 1 / #986 1: a job that carries a Container verdict. Judged by the
 * mark the DO stored at enqueue (`container`, set only by the internal op
 * `enqueue_container`). A row stored before #986 has no mark and keeps the
 * old heuristic (the shadow-build request id, or a payload naming a pipeline
 * run's release): the live `shadow-run-` items stay Container jobs.
 */
export function containerVerdictJob(
  item: Pick<QueueItem, "request_id" | "payload"> & { container?: boolean },
): boolean {
  if (typeof item.container === "boolean") return item.container;
  return legacyContainerHeuristic(item.request_id, item.payload);
}

/**
 * #986 1: a version's job mark: the version's own copy, else its queue item,
 * else (item pruned, row stored before #986) the old heuristic on its request id.
 */
export function containerVersion(s: PublisherState, v: VersionRow): boolean {
  if (typeof v.container === "boolean") return v.container;
  const item = s.queue[v.queue_item_id];
  if (item) return containerVerdictJob(item);
  return legacyContainerHeuristic(v.request_id, undefined);
}

/**
 * #973 6 (D-57-21 ★): a Container verdict may decide a non-shadow version
 * only when every aggregate it serves is GitHub's own bytes at T (the job
 * compared them; none came from the Container alone). #1054 (D-57-32): or
 * V's own aggregates, which the job counts as verified (empty list) only
 * with a `verify_provenance` the DO accepts; this check stays independent
 * of that rule, so a provenance alone never opens Container-made
 * aggregates either. Shadow records them (the drill expects
 * `_quality.json` to differ) and is never refused here.
 */
export function aggregateTrustProblem(
  item: Pick<QueueItem, "request_id" | "payload"> & { container?: boolean },
  channel: Channel,
  unverified: readonly string[] | undefined,
): string | null {
  if (channel === "shadow" || !containerVerdictJob(item)) return null;
  if (unverified === undefined) return "aggregate_trust_required";
  return unverified.length > 0 ? "aggregate_unverified" : null;
}

/** #973 5/6: the optional proofs of `register_version` (400 on a bad shape). */
function parseVersionProofs(
  req: RegisterVersion,
): { cursorFrom: string | null | undefined; aggregates: string[] | undefined } | RuleResult {
  let cursorFrom: string | null | undefined;
  if (Object.hasOwn(req, "cursor_from") && req.cursor_from !== undefined) {
    const c = req.cursor_from;
    if (c !== null && (typeof c !== "string" || !SHA1_RE.test(c)))
      return refuse(400, "bad_cursor_from");
    cursorFrom = c;
  }
  let aggregates: string[] | undefined;
  if (req.aggregates_unverified !== undefined) {
    const a: unknown = req.aggregates_unverified;
    if (
      !Array.isArray(a) ||
      a.some((p) => typeof p !== "string" || !SERVED_EXACT_PATHS.includes(p))
    )
      return refuse(400, "bad_aggregates_unverified");
    aggregates = [...new Set(a as string[])].sort();
  }
  return { cursorFrom, aggregates };
}

export function registerVersion(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: RegisterVersion,
  opts: { container?: boolean } = {},
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  if (typeof req.version_id !== "string" || !VERSION_ID_RE.test(req.version_id)) {
    return refuse(400, "bad_version_id");
  }
  if (s.versions[req.version_id]) return refuse(409, "version_exists");
  if (typeof req.base_tip !== "string" || !SHA1_RE.test(req.base_tip))
    return refuse(400, "bad_base_tip");
  if (typeof req.will_commit !== "boolean") return refuse(400, "will_commit_required");
  const themes = [...new Set(req.themes ?? [])].sort();
  if (themes.some((t) => !SLUG_RE.test(t))) return refuse(400, "bad_themes");
  const gate = req.gate === undefined ? null : parseGateSummary(req.gate);
  if (req.gate !== undefined && gate === null) return refuse(400, "bad_gate");
  const proofs = parseVersionProofs(req);
  if (isResult(proofs)) return proofs;
  // The row's mark (#1003 2: a rollback's Vr is marked too).
  const container = opts.container === true || containerVerdictJob(item);
  // #1054 (D-57-38): what the rules below judge. A rollback's Vr is not judged
  // by the Container rules (the item is unmarked). #1067 (D-57-40): off
  // shadow it is judged by its own rule instead — the evidence that it serves
  // exactly a published version (`rollback_evidence` below, `gateProblem`).

  const decides = container && item.kind !== "rollback";
  // #973 6 (D-57-21): before the provenance rule, so it holds whatever that rule says.
  const ap = aggregateTrustProblem(
    { ...item, container: decides },
    item.channel,
    proofs.aggregates,
  );
  if (ap) return refuse(409, ap, { aggregates_unverified: proofs.aggregates ?? null });
  // #1054 (D-57-32/37): replaces the #963 1 tripwire. Off shadow, a
  // Container verdict decides a version only with a verify run's provenance
  // the Worker's job re-read (none = 409 `container_verdict_unprotected`, as
  // before). No version row = nothing to flip or repair.
  let provenance: VerifyProvenanceProof | undefined;
  if (req.verify_provenance !== undefined) {
    if (item.channel === "shadow") return refuse(400, "verify_provenance_not_prod");
    if (!decides) return refuse(400, "verify_provenance_not_container");
    const parsed = parseVerifyProvenance(req.verify_provenance);
    if (parsed === null) return refuse(400, "bad_verify_provenance");
    provenance = parsed;
  }
  if (item.channel !== "shadow" && decides) {
    if (provenance === undefined) return refuse(409, "container_verdict_unprotected");
    if (item.kind !== "publish") return refuse(409, "verify_provenance_not_publish");
    const rid = item.request_id;
    // #1058: a version of this request whose commit is (or may be) on develop
    // already: no second commit. Forward path: the repair alarm flips it (or
    // supersedes it, which ends this refusal); the job defers meanwhile.
    // #1065 (the #1060 review): BEFORE the provenance rule and its time part.
    // A job that moved develop at minute 28 and crashed, re-run at minute 31,
    // defers here instead of failing the request `verify_request_expired`
    // while the repair is about to publish X (no false alert, no flap).
    const inFlight = rid === null ? undefined : versionInFlight(s, item.channel, rid);
    if (inFlight)
      return refuse(409, "prod_version_in_flight", {
        version_id: inFlight.version_id,
        state: inFlight.state,
      });
    const vp = verifyProvenanceProblem(
      provenance,
      { base_tip: req.base_tip, themes, gate },
      requestAt(s, ctx.now, item),
    );
    if (vp) {
      // D-57-32: a mismatch of V's aggregates with A's is told, not only refused.
      if (vp === "verify_aggregates_mismatch")
        alert(
          s,
          ctx.now,
          "verify_aggregates_mismatch",
          item.channel,
          `${provenance.verify.run} (A ${provenance.source.run}): V's aggregates differ from A's`,
        );
      return refuse(409, vp, { verify_run: provenance.verify.run });
    }
    // #1058 (#1055 review low): one proof, one request. A V run (or the A it
    // re-checked) that another request's version already carries is never
    // counted again, also inside the 30 minutes of the same theme. The
    // refusal writes nothing; the job ends the item `failed` (job_failed
    // alert). Forward path: a new A + V for the request.
    const pv: VerifyProvenanceProof = provenance;
    const reused = Object.values(s.versions).find(
      (o) =>
        o.verify_provenance !== undefined &&
        o.request_id !== rid &&
        (o.verify_provenance.verify.run === pv.verify.run ||
          o.verify_provenance.source.run === pv.source.run),
    );
    if (reused)
      return refuse(409, "verify_proof_reused", {
        verify_run: pv.verify.run,
        version_id: reused.version_id,
      });
  }
  // #1067 (D-57-38 ★): a prod rollback's Vr carries the evidence instead.
  let rbEvidence: ProdRollbackEvidence | undefined;
  if (req.rollback_evidence !== undefined) {
    if (item.channel === "shadow" || item.kind !== "rollback")
      return refuse(400, "rollback_evidence_not_prod_rollback");
    const parsed = parseProdRollbackEvidence(req.rollback_evidence);
    if (parsed === null) return refuse(400, "bad_rollback_evidence");
    rbEvidence = parsed;
  }
  // #876/#884: refuse before the Workflow creates a commit object it may not use.
  const problem = gateProblem(item, {
    base_tip: req.base_tip,
    gate,
    ...(rbEvidence ? { rollback_evidence: rbEvidence } : {}),
  });
  if (problem)
    return refuse(
      problem === "gate_required" ? 400 : problem === "rollback_evidence_required" ? 409 : 422,
      problem,
    );
  if (rbEvidence) {
    const rp = prodRollbackEvidenceProblem(s, item, rbEvidence, req.base_tip);
    if (rp) return refuse(409, rp);
  }
  // #878 (b): after a cleared rollback hold, only the checked tip builds next.
  const unbound = tipBindingRefusal(s, ctx.now, item, req.base_tip, "register_version");
  if (unbound) return unbound;
  // #973 5 (D-57-20): the proof is about the cursor the DO holds now.
  // #1013: on prod too (the internal op requires the proof; a stale one is
  // 409 `cursor_moved`, nothing written — the job retries from a new claim).
  const stored = s.cursor[item.channel] ?? null;
  if (proofs.cursorFrom !== undefined && proofs.cursorFrom !== stored) {
    return refuse(409, "cursor_moved", { cursor: stored });
  }
  // #963 3 (D-57-23): prod builds only from a fresh T; shadow never takes the proof.
  let freshness: ProdFreshnessRecord | undefined;
  if (req.prod_freshness !== undefined) {
    if (item.channel !== "prod") return refuse(400, "prod_freshness_not_prod");
    const f = parseProdFreshness(req.prod_freshness, req.base_tip);
    if (f === null) return refuse(400, "bad_prod_freshness");
    freshness = { ...f, checked_at: ctx.now };
  }
  const fp = prodFreshnessProblem(s, { channel: item.channel, prod_freshness: freshness }, ctx.now);
  if (fp) return refuse(409, fp, prodFreshnessDetail(s, freshness));
  s.versions[req.version_id] = {
    version_id: req.version_id,
    channel: item.channel,
    kind: item.kind,
    state: "built",
    base_tip: req.base_tip,
    data_commit: req.base_tip,
    publisher_commit: null,
    build_epoch: item.claim_epoch ?? 0,
    queue_item_id: item.item_id,
    lease_id: item.lease_id ?? "",
    request_id: item.request_id,
    manifest_key: null,
    themes,
    will_commit: req.will_commit,
    created_at: ctx.now,
    committed_at: null,
    flipped_at: null,
    flip_seq: null,
    built_seq: s.seq,
    gate,
    ...(proofs.cursorFrom !== undefined ? { cursor_from: proofs.cursorFrom } : {}),
    ...(proofs.aggregates !== undefined ? { aggregates_unverified: proofs.aggregates } : {}),
    ...(freshness !== undefined ? { prod_freshness: freshness } : {}),
    ...(provenance !== undefined ? { verify_provenance: provenance } : {}),
    ...(rbEvidence !== undefined ? { rollback_evidence: rbEvidence } : {}),
    container,
  };
  return ok({ build_epoch: item.claim_epoch });
}

/**
 * #986 5 (D-57-20/21): the public `register_version` (`/api/publisher/:op`,
 * a PUBLISHER_TOKEN caller). The proofs (`cursor_from`,
 * `aggregates_unverified`) are the Worker's own computation, so a caller can
 * never send them here (400 `internal_proof_field`), and a Container job is
 * registered only through the internal `register_version_internal` (409
 * `container_job_internal_only`): its proofs cannot be forged or left out.
 */
export function registerVersionPublic(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: RegisterVersion,
): RuleResult {
  if (hasProofField(req)) return refuse(400, "internal_proof_field");
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  if (containerVerdictJob(item)) return refuse(409, "container_job_internal_only");
  return registerVersion(s, ctx, leaseId, req);
}

/**
 * #986 5: the internal op only the Worker's own jobs call (shadow-build and
 * ingest-verdict via shadow-commit; stage 4's Workflow), after computing the
 * proofs themselves: `cursor_from` = the DO cursor of the claim they
 * compared T against on GitHub (required), `aggregates_unverified` = the
 * aggregates they found differing from T's blob (required for a Container job).
 */
export function registerVersionInternal(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: RegisterVersion,
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  if (!Object.hasOwn(req, "cursor_from") || req.cursor_from === undefined)
    return refuse(400, "cursor_from_required");
  if (containerVerdictJob(item) && req.aggregates_unverified === undefined)
    return refuse(400, "aggregates_unverified_required");
  // #1001 3 (stage-4 guard): the stage-3 rollback job's Vr is built from the
  // Container's ingest release (D-57-21 aggregate trust, D-57-22 verdict
  // binding), so its row carries the Container mark like an ingest's.
  // #1003 2 / #1024 3: registerVersion and flip judge by the ITEM
  // (`containerVerdictJob`), not by this mark, and a rollback item is not
  // marked. The mark is not information only, though: the repair rule
  // (`repairConditions`, §4.3) reads the version's mark (`containerVersion`:
  // reason 7 for a marked ingest, `aggregateTrustProblem` for a marked
  // version's aggregates). Vr is kept from a repair flip by the rollback hold
  // (reason 1, `rollbackHeld`, D-57-25) and by its kind (reason 5: a rollback
  // version flips only in its job). #1054 (D-57-38): the provenance rule
  // replaced the tripwire for Container publish jobs; the prod rollback job
  // (a later PR, before prod opens) must bring Vr under the aggregate rule
  // and its own provenance rule (D-57-25 (2)).
  return registerVersion(s, ctx, leaseId, req, { container: item.kind === "rollback" });
}

function hasProofField(req: object): boolean {
  return (
    Object.hasOwn(req, "cursor_from") ||
    Object.hasOwn(req, "aggregates_unverified") ||
    Object.hasOwn(req, "prod_freshness") ||
    Object.hasOwn(req, "verify_provenance") ||
    Object.hasOwn(req, "rollback_evidence")
  );
}

/** #963 3: what an operator needs to see on a freshness refusal (passed through to the job's answer). */
function prodFreshnessDetail(
  s: PublisherState,
  f: ProdFreshnessRecord | undefined,
): Record<string, unknown> {
  const p = pointerOf(s, "prod");
  const served = p.version_id === null ? undefined : s.versions[p.version_id];
  return {
    pointer_base: served?.base_tip ?? null,
    behind_by: f?.behind_by ?? null,
    limits: { ...PROD_FRESHNESS_LIMITS },
  };
}

function ownVersion(
  s: PublisherState,
  item: QueueItem,
  versionId: unknown,
): VersionRow | RuleResult {
  const v = typeof versionId === "string" ? s.versions[versionId] : undefined;
  if (!v) return refuse(404, "unknown_version");
  if (v.queue_item_id !== item.item_id || v.lease_id !== item.lease_id) {
    return refuse(409, "version_of_another_lease");
  }
  return v;
}

const isResult = (v: unknown): v is RuleResult =>
  typeof v === "object" && v !== null && "status" in v && "body" in v;

export interface LedgerCreated {
  version_id: string;
  commit_sha: string;
  parent_shas: string[];
  /**
   * #884: the git tree id of X. Must equal the verdict's `tree` when the
   * verdict is for the version's own tip (no §5.4 re-apply): the gates ran
   * on exactly the tree that is committed.
   */
  commit_tree?: string;
}

/**
 * §5.1 step 8 / §5.3 step 3: the commit object X exists (its SHA is known),
 * the ref is NOT updated yet. The ledger row is written now, so a Workflow
 * that dies right after the ref update still leaves X recognisable (I11).
 * Stage 3 (shadow): parents = [cf/shadow tip, T]; stage 4/5: [T].
 */
export function ledgerCreated(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: LedgerCreated,
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  const v = ownVersion(s, item, req.version_id);
  if (isResult(v)) return v;
  if (v.state !== "built" || v.publisher_commit !== null) return refuse(409, "bad_version_state");
  if (!v.will_commit) return refuse(409, "registered_without_commit");
  if (v.manifest_key !== null) return refuse(409, "manifest_already_recorded");
  const gp = gateProblem(item, v);
  if (gp) return refuse(409, gp);
  // #884 (#886 review L2): the binding may have been set or moved after register.
  const unbound = tipBindingRefusal(s, ctx.now, item, v.base_tip, "ledger_created");
  if (unbound) return unbound;
  // #963 3 (D-57-23): no commit on develop from a T that went stale since register.
  const fresh = prodFreshnessProblem(s, v, ctx.now);
  if (fresh) return refuse(409, fresh, prodFreshnessDetail(s, v.prod_freshness));
  if (typeof req.commit_sha !== "string" || !SHA1_RE.test(req.commit_sha)) {
    return refuse(400, "bad_commit_sha");
  }
  if (gateRequired(item)) {
    // #884: the verdict <-> commit binding.
    if (typeof req.commit_tree !== "string" || !SHA1_RE.test(req.commit_tree))
      return refuse(400, "bad_commit_tree");
    const g = v.gate!;
    if (g.tip === v.base_tip && g.tree !== req.commit_tree) {
      return refuse(409, "gate_tree_mismatch", { gate_tree: g.tree });
    }
  }
  if (s.ledger[req.commit_sha]) return refuse(409, "commit_in_ledger");
  const parents = Array.isArray(req.parent_shas) ? req.parent_shas : [];
  if (parents.some((p) => typeof p !== "string" || !SHA1_RE.test(p)))
    return refuse(400, "bad_parents");
  const tipParent = v.channel === "shadow" ? parents[1] : parents[0];
  const parentCount = v.channel === "shadow" ? 2 : 1;
  if (parents.length !== parentCount || tipParent !== v.base_tip) {
    // §5.4: the cursor may only move to X when X's (second) parent is the tip it was built from.
    return refuse(409, "parent_is_not_base_tip");
  }
  s.ledger[req.commit_sha] = {
    commit_sha: req.commit_sha,
    seq: nextSeq(s),
    parent_shas: [...parents],
    version_id: v.version_id,
    ref: CHANNEL_REF[v.channel],
    kind: ledgerKindOf(item.kind),
    state: "created",
    request_id: item.request_id,
    created_at: ctx.now,
  };
  v.publisher_commit = req.commit_sha;
  v.data_commit = req.commit_sha;
  return ok({ ledger_seq: s.ledger[req.commit_sha]!.seq });
}

/** Outcome of the manifest read-back (§4.3 condition 4 / §5.1 step 9), done by the caller. */
export interface ManifestCheck {
  ok: boolean;
  reasons: string[];
  /**
   * #884: sha256 of `servedFilesDigestText` over the manifest's `files`
   * (path -> sha256), computed by the reader; absent when the manifest could
   * not be read or parsed.
   */
  files_sha256?: string | null;
}

export function validManifestKey(key: unknown, v: VersionRow): boolean {
  if (typeof key !== "string") return false;
  const m = MANIFEST_KEY_RE.exec(key);
  return m !== null && m[1] === v.channel && m[2] === v.version_id;
}

/**
 * #793 review: a version that can never flip is refused at `prepare_commit`
 * already (before the R2 read and, above all, before its ref update): a
 * rollback hold stands (only the rollback's own job may go on), or the
 * pointer epoch moved since the build (the flip's CAS would fail anyway).
 */
/**
 * #795: the version fields the caller used for its async manifest read. The
 * rule refuses when the row no longer has them after the await (the check
 * was made against another version than the one it would record).
 */
export interface VersionObserved {
  data_commit: string;
  build_epoch: number;
}

export function observedOf(v: VersionRow): VersionObserved {
  return { data_commit: v.data_commit, build_epoch: v.build_epoch };
}

function versionChanged(v: VersionRow, observed: VersionObserved | null | undefined): boolean {
  return (
    observed != null &&
    (v.data_commit !== observed.data_commit || v.build_epoch !== observed.build_epoch)
  );
}

export function prepareCommitBlocked(
  s: PublisherState,
  item: QueueItem,
  v: VersionRow,
): RuleResult | null {
  if (rollbackHeld(s, v.channel) && item.kind !== "rollback") return refuse(409, "rollback_hold");
  const epoch = pointerOf(s, v.channel).epoch;
  if (v.build_epoch !== epoch) return refuse(409, "epoch_mismatch", { epoch });
  return null;
}

/**
 * §5.1 step 9 (`prepare_commit`): the manifest is in R2 and was read back.
 * A version with a commit must already have its ledger row (S6: X′ too), and
 * goes to `committing`; the ref update may only follow this.
 */
export function prepareCommit(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: { version_id: string; manifest_key: string },
  check: ManifestCheck,
  observed?: VersionObserved | null,
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  const v = ownVersion(s, item, req.version_id);
  if (isResult(v)) return v;
  if (v.state !== "built" || v.manifest_key !== null) return refuse(409, "bad_version_state");
  if (versionChanged(v, observed)) return refuse(409, "version_changed");
  if (!validManifestKey(req.manifest_key, v)) return refuse(400, "bad_manifest_key");
  if (v.will_commit && (v.publisher_commit === null || !s.ledger[v.publisher_commit])) {
    // S6: X (and a rebased X′) is in the ledger before its manifest and its ref update.
    return refuse(409, "ledger_entry_missing");
  }
  const blocked = prepareCommitBlocked(s, item, v);
  if (blocked) return blocked;
  const gp = gateProblem(item, v);
  if (gp) return refuse(409, gp);
  // #1058: the provenance rule with its time part, right before the ref update.
  const late = prodPrepareProblem(s, ctx.now, item, v);
  if (late) return refuse(409, late, { verify_run: v.verify_provenance?.verify.run ?? null });
  // #884 (#886 review L2): the binding may have been set or moved after register.
  const unbound = tipBindingRefusal(s, ctx.now, item, v.base_tip, "prepare_commit");
  if (unbound) return unbound;
  if (!check.ok) return refuse(422, "manifest_invalid", { reasons: check.reasons });
  // #884: the manifest serves exactly the bytes the gates passed.
  if (gateRequired(item) && check.files_sha256 !== v.gate?.files_sha256) {
    return refuse(409, "gate_files_mismatch");
  }
  // #1067 (D-57-38 ★): Vr's served bytes are exactly the published version's.
  if (prodRollbackItem(item)) {
    const ev = v.rollback_evidence;
    if (ev === undefined) return refuse(409, "rollback_evidence_required");
    const rp = prodRollbackEvidenceProblem(s, item, ev, v.base_tip);
    if (rp) return refuse(409, rp);
    if (check.files_sha256 !== ev.to_files_sha256) return refuse(409, "rollback_bytes_not_target");
  }
  v.manifest_key = req.manifest_key;
  if (v.publisher_commit !== null) {
    v.state = "committing";
    // #1067: prod only (shadow rows stay as they were).
    if (v.channel === "prod") v.committing_at = ctx.now;
  }
  return ok({ state: v.state });
}

function markOnRef(
  s: PublisherState,
  ctx: RuleContext,
  sha: string,
): "committed" | "already" | "abandoned" | "out_of_order" | "unknown" {
  const entry = s.ledger[sha];
  if (!entry) return "unknown";
  const settledNotOnRef = entry.state === "not_on_ref";
  entry.state = "on_ref";
  const v = s.versions[entry.version_id];
  if (!v) return "unknown";
  if (v.state === "committing") {
    v.state = "committed";
    v.committed_at = ctx.now;
    return "committed";
  }
  if (v.state === "abandoned") {
    // S6: the ref update succeeded but the answer was lost and the job gave
    // up. X is on the ref (so it is the Publisher's commit, I11) but V is
    // never flipped: a rebuild from the ref tip publishes its bytes after
    // the gates, with a fresh manifest.
    enqueueRebuild(s, ctx, v.channel, null, abandonedOnRefReason(v.version_id));
    // #1067 (the #1066 review): a prod commit a job had already found NOT on
    // develop landed after all (a late update): told once. Shadow unchanged.
    if (v.channel === "prod" && settledNotOnRef && v.landed_alerted_at === undefined) {
      v.landed_alerted_at = ctx.now;
      alert(
        s,
        ctx.now,
        "prod_abandoned_commit_landed",
        "prod",
        `${sha} of ${v.version_id} (${v.request_id ?? "-"}) is on develop after it was given up; it needs a rebuild (no prod rebuild job runs the queued item yet)`,
      );
      // The ledger row is `on_ref` now, so the daily check will not report it:
      // the same finding is opened here, under the daily check's own key.
      tellWatchdog(
        s,
        ctx.now,
        "abandoned_commit_on_ref",
        sha,
        `develop の ${sha.slice(0, 12)}: 取りやめた版 ${v.version_id} の commit が後から develop に載った（作り直しが要る。本番の作り直しの仕事はまだ無いので自動では進まない）`,
      );
    }
    return "abandoned";
  }
  if (v.state === "built") {
    // §5.1: the ref update must follow prepare_commit (manifest recorded). A
    // commit on the ref whose version is still `built` broke that order; the
    // version cannot flip without a manifest, so only the operator is told.
    alert(s, ctx.now, "ref_before_manifest", v.channel, `${sha} of ${v.version_id}`);
    // #1067 (the #1072 review): on prod the commit is on develop, so readers get it.
    if (v.channel === "prod")
      tellWatchdog(
        s,
        ctx.now,
        "ref_before_manifest",
        sha,
        `develop の ${sha.slice(0, 12)}: 版 ${v.version_id} の commit が、目録を記録する前に develop に載った（順番の違反。Publisher はこの版を公開済みにしない）。develop の中身を確かめる`,
      );
    return "out_of_order";
  }
  return "already";
}

/** §5.1 step 10 → `committed` (only after the manifest was recorded). */
export function refUpdated(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: { version_id: string },
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  const v = ownVersion(s, item, req.version_id);
  if (isResult(v)) return v;
  if (v.state !== "committing" || v.publisher_commit === null || v.manifest_key === null) {
    return refuse(409, "bad_version_state");
  }
  markOnRef(s, ctx, v.publisher_commit);
  return ok({ state: v.state });
}

/**
 * Ledger commits of the channel whose ref outcome is not known yet (claim
 * hands them to the job). #1067 (the #1066 review): on prod, with `now`, also
 * an abandoned version's commit already found NOT on develop, for
 * `PROD_LANDING_WATCH_MS` after it was given up — a late landing is then
 * found and told (`markOnRef`). Shadow is unchanged.
 */
export function unresolvedCommits(s: PublisherState, channel: Channel, now?: number): string[] {
  return Object.values(s.ledger)
    .filter((e) => {
      if (e.ref !== CHANNEL_REF[channel]) return false;
      const v = s.versions[e.version_id];
      if (v === undefined) return false;
      if (e.state === "created") return v.state === "committing" || v.state === "abandoned";
      return (
        channel === "prod" &&
        now !== undefined &&
        e.state === "not_on_ref" &&
        v.state === "abandoned" &&
        now - (e.not_on_ref_at ?? e.created_at) < PROD_LANDING_WATCH_MS
      );
    })
    .sort((a, b) => a.seq - b.seq)
    .map((e) => e.commit_sha);
}

/**
 * I11 / S6: the job holding the lease looked each unresolved ledger commit
 * up on the channel ref (`true` = reachable from the ref tip). On the ref:
 * a committing version becomes committed; an abandoned one stays abandoned
 * and a rebuild from the tip is queued. Not on the ref: a committing
 * version of an earlier (fenced) job is abandoned — it is never flipped,
 * and if that job still pushes it later, the `true` branch catches it.
 */
export function refObserved(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: { channel: Channel; commits: Record<string, boolean> },
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  if (!channelAllowed(ctx, req.channel)) return refuse(400, "channel_not_allowed");
  const commits = req.commits;
  if (typeof commits !== "object" || commits === null) return refuse(400, "bad_commits");
  const result: Record<string, string> = {};
  for (const [sha, onRef] of Object.entries(commits)) {
    if (!SHA1_RE.test(sha) || typeof onRef !== "boolean") return refuse(400, "bad_commits");
    const entry = s.ledger[sha];
    if (!entry) {
      result[sha] = "not_in_ledger";
      continue;
    }
    if (entry.ref !== CHANNEL_REF[req.channel]) {
      result[sha] = "other_ref";
      continue;
    }
    if (onRef) {
      result[sha] = markOnRef(s, ctx, sha);
      continue;
    }
    const v = s.versions[entry.version_id];
    if (
      v &&
      v.state === "committing" &&
      v.lease_id !== item.lease_id &&
      v.channel === "prod" &&
      ctx.now - (v.committing_at ?? v.created_at) < PROD_ABANDON_MIN_AGE_MS
    ) {
      // #1067 (the #1066 review): too young to give up — its develop update
      // may still be landing. It stays committing; the job waits.
      result[sha] = "committing_young";
    } else if (v && v.state === "committing" && v.lease_id !== item.lease_id) {
      v.state = "abandoned";
      result[sha] = "abandoned";
    } else {
      result[sha] = v?.state ?? "unknown";
    }
    // #958 (#952 review low 5): an abandoned version's commit that is not on
    // the ref is settled; claim stops handing it out. A late landing is the
    // daily check's `abandoned_commit_on_ref`; a later `true` still marks it.
    if (entry.state === "created" && v?.state === "abandoned") {
      entry.state = "not_on_ref";
      // #1067 (the #1068 review): the landing watch counts from here (prod only).
      if (req.channel === "prod") entry.not_on_ref_at = ctx.now;
    }
  }
  return ok({ commits: result });
}

/** The job gave up on a version (non-fast-forward, gate rerun, ...): never flipped (§5.1 step 10). */
export function abandonVersion(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: { version_id: string; reason?: string },
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  const v = ownVersion(s, item, req.version_id);
  if (isResult(v)) return v;
  if (v.state !== "built" && v.state !== "committing") return refuse(409, "bad_version_state");
  v.state = "abandoned";
  return ok({});
}

// ------------------------------------------------------------------- flip

/** Latest Publisher commit that might be on the channel ref (on_ref, or created and still unresolved). */
export function latestLiveLedger(s: PublisherState, channel: Channel): LedgerEntry | null {
  let best: LedgerEntry | null = null;
  for (const e of Object.values(s.ledger)) {
    if (e.ref !== CHANNEL_REF[channel]) continue;
    const v = s.versions[e.version_id];
    const live = e.state === "on_ref" || (v !== undefined && v.state === "committing");
    if (live && (best === null || e.seq > best.seq)) best = e;
  }
  return best;
}

function reconcileRequests(
  s: PublisherState,
  v: VersionRow,
  now: number,
): { fixed: string[]; superseded: string[] } {
  // §4.4: requests whose ledger commits are in the flipped version's history.
  // A commit-less prod version's data_commit is the develop tip T: every
  // ledger commit seen on develop before it was built is in T's history.
  // A commit-less shadow version's T is a develop commit, not on cf/shadow.
  const upTo =
    v.publisher_commit !== null
      ? (s.ledger[v.publisher_commit]?.seq ?? 0)
      : v.channel === "prod"
        ? v.built_seq
        : null;
  const fixed: string[] = [];
  const superseded: string[] = [];
  for (const e of Object.values(s.ledger)) {
    if (e.ref !== CHANNEL_REF[v.channel] || e.state !== "on_ref" || e.request_id === null) continue;
    if (upTo === null || e.seq > upTo) continue;
    const r = s.requests[e.request_id];
    if (r && r.status === "failed" && v.channel === "shadow" && e.request_id !== v.request_id) {
      // #988 1 / #990 2: on cf/shadow a flip serves its own tree, not a failed build's X
      // under it: only the request's own version publishes it; any other flip (an
      // ingest X', a later publish Y whose seq covers X) leaves it failed. Alert once.
      if (!r.superseded_alerted) {
        r.superseded_alerted = true;
        superseded.push(e.request_id);
      }
      continue;
    }
    if (r && r.status !== "published") {
      const wasFailed = r.status === "failed";
      r.status = "published";
      r.published_at = now;
      r.published_version_id = v.version_id;
      if (wasFailed) fixed.push(e.request_id);
    }
  }
  if (v.request_id !== null) {
    const r = s.requests[v.request_id];
    if (r && r.status !== "published") {
      r.status = "published";
      r.published_at = now;
      r.published_version_id = v.version_id;
    }
    const t = s.timings[v.request_id];
    if (t && t.flipped_at === null) t.flipped_at = now;
  }
  return { fixed, superseded };
}

/**
 * #973 5 (D-57-20 ★): the cursor only moves forward. A move to `to`
 * needs the job's proof (`from` = the cursor it compared `to` against on
 * GitHub) for exactly the cursor stored now; otherwise the cursor stays and
 * the operator is told (`cursor_not_advanced`; prod: `prod_cursor_not_advanced`,
 * #1013). Moving to the stored value itself is no move and needs no proof.
 * `from === null` proves "no cursor yet": it matches only an unset cursor
 * (the first move seeds it; prod seeds only by a flip, D-57-29).
 */
function cursorMoveAllowed(
  s: PublisherState,
  channel: Channel,
  now: number,
  from: string | null | undefined,
  to: string,
  what: string,
): boolean {
  const stored = s.cursor[channel] ?? null;
  if (to === stored || (from !== undefined && from === stored)) return true;
  alert(
    s,
    now,
    channel === "shadow" ? "cursor_not_advanced" : "prod_cursor_not_advanced",
    channel,
    from === undefined
      ? `${what}: no cursor proof for ${to}; the cursor stays at ${stored}`
      : `${what}: proved from ${from}, but the cursor is ${stored}; it stays`,
  );
  return false;
}

/** §5.4: the cursor moves to what this version was rebuilt from (stage 3: T on develop). */
function advanceCursor(s: PublisherState, now: number, v: VersionRow): void {
  if (v.kind === "handback") return;
  if (v.channel === "shadow") {
    if (!cursorMoveAllowed(s, "shadow", now, v.cursor_from, v.base_tip, v.version_id)) return;
    if (v.publisher_commit === null) {
      s.cursor.shadow = v.base_tip;
      return;
    }
    const e = s.ledger[v.publisher_commit];
    if (!e || e.parent_shas[1] !== v.base_tip) return;
    s.cursor.shadow = v.base_tip;
    return;
  }
  // #1013 (D-57-20 on prod): the prod cursor (X on develop, or T for a
  // no-commit version) moves only with the version's proof for the cursor
  // stored now. The one place: every flip (in the job, the out-of-lease
  // repair, applyFlip) comes here. No/stale proof: the flip stands, the
  // cursor stays, `prod_cursor_not_advanced` (the next job compares from it).
  const to = prodCursorTarget(s, v);
  if (to === null) {
    // #1018 3: no target (no ledger row for X, or X's parent [0] is not T).
    // The flip stands and the cursor stays — but never silently: one alert
    // per flip (this runs once per applyFlip; a repeated flip is an
    // idempotent no-op that never gets here). Forward path: the cursor is
    // unchanged, so the next ingest compares from it; on an empty cursor the
    // pointer is flipped now, so `done_internal(unchanged, cursor_from: null)`
    // with a freshness proof or a new version's flip (`cursor_from: null`) seeds it.
    alert(
      s,
      now,
      "prod_cursor_not_advanced",
      v.channel,
      `${v.version_id}: ${prodNoTargetWhy(s, v)}; the cursor stays at ${s.cursor[v.channel] ?? null}`,
    );
    return;
  }
  if (!cursorMoveAllowed(s, v.channel, now, v.cursor_from, to, v.version_id)) return;
  s.cursor[v.channel] = to;
}

function prodNoTargetWhy(s: PublisherState, v: VersionRow): string {
  const x = v.publisher_commit;
  if (x === null) return "no cursor target";
  return s.ledger[x]
    ? `commit ${x} is not built on ${v.base_tip}`
    : `commit ${x} has no ledger row`;
}

/** §5.4: where a prod version moves the cursor (null = nowhere: X is not on T). */
function prodCursorTarget(s: PublisherState, v: VersionRow): string | null {
  if (v.publisher_commit === null) return v.base_tip;
  const e = s.ledger[v.publisher_commit];
  if (!e || e.parent_shas[0] !== v.base_tip) return null;
  return v.publisher_commit;
}

/** The pointer write itself. Callers have already checked the CAS. */
function applyFlip(
  s: PublisherState,
  ctx: RuleContext,
  v: VersionRow,
  opts: { rollbackTarget?: boolean } = {},
): { epoch: number; fixed: string[] } {
  const pointer = pointerOf(s, v.channel);
  const prev = pointer.version_id === null ? undefined : s.versions[pointer.version_id];
  if (prev && prev.version_id !== v.version_id && prev.state === "flipped")
    prev.state = "superseded";
  pointer.version_id = v.version_id;
  pointer.epoch += 1;
  v.state = "flipped";
  v.flipped_at = ctx.now;
  v.flip_seq = nextSeq(s);
  if (v.committed_at === null && v.publisher_commit !== null) v.committed_at = ctx.now;
  // Going back to Vp neither moves the cursor back nor re-publishes requests (§7).
  if (opts.rollbackTarget) return { epoch: pointer.epoch, fixed: [] };
  // #884 (#886 review L1): here, so a repair flip uses the binding up too.
  useTipBinding(s, ctx.now, v.channel, v.kind, v.base_tip);
  advanceCursor(s, ctx.now, v);
  const { fixed, superseded } = reconcileRequests(s, v, ctx.now);
  for (const requestId of superseded) {
    alert(
      s,
      ctx.now,
      "request_commit_superseded_by_ingest",
      v.channel,
      `${requestId} in ${v.version_id}`,
    );
  }
  for (const requestId of fixed) {
    alert(
      s,
      ctx.now,
      "request_published_after_failure",
      v.channel,
      `${requestId} in ${v.version_id}`,
    );
  }
  if (v.kind === "ingest" || v.kind === "rebuild" || v.kind === "rollback") {
    s.unattributable[v.channel] = null;
  }
  return { epoch: pointer.epoch, fixed };
}

/**
 * §5.1 step 11: compare-and-set on `(pointer.epoch == build_epoch)`. A
 * rollback or a repair moved the epoch → 409 and the job goes back to the
 * queue (it rebuilds from the new tip). While a rollback hold stands only
 * the rollback's own version may flip.
 */
export function flip(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: { version_id: string; expected_epoch: number },
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) {
    // #1003 1: this very flip already ended its rollback item but the answer
    // was lost; the repeat gets the same answer and writes nothing.
    const epoch = repeatedRollbackFlip(s, leaseId, req);
    return epoch === null ? staleLease() : ok({ epoch, idempotent: true });
  }
  const v = ownVersion(s, item, req.version_id);
  if (isResult(v)) return v;
  const pointer = pointerOf(s, v.channel);
  if (pointer.version_id === v.version_id && v.state === "flipped") {
    return ok({ epoch: pointer.epoch, idempotent: true });
  }
  const flippable =
    v.manifest_key !== null &&
    (v.state === "committed" || (v.state === "built" && v.publisher_commit === null));
  if (!flippable) return refuse(409, "not_flippable", { state: v.state });
  if (rollbackHeld(s, v.channel) && item.kind !== "rollback") return refuse(409, "rollback_hold");
  const gp = gateProblem(item, v);
  if (gp) return refuse(409, gp);
  // #1067 (D-57-38 ★): the evidence again (the record, the target's pin).
  if (prodRollbackItem(item) && v.rollback_evidence !== undefined) {
    const rp = prodRollbackEvidenceProblem(s, item, v.rollback_evidence, v.base_tip);
    if (rp) return refuse(409, rp);
  }
  // #1054: the item's mark or the version's; a rollback's Vr not yet (D-57-38).
  const container = (containerVerdictJob(item) || containerVersion(s, v)) && v.kind !== "rollback";
  const ap = aggregateTrustProblem({ ...item, container }, v.channel, v.aggregates_unverified);
  if (ap) return refuse(409, ap);
  // #1054 (D-57-32/37): the provenance rule at the flip too (the repair re-checks it).
  const pp = prodContainerProblem(v.channel, container, v);
  if (pp) return refuse(409, pp);
  // #963 3 (D-57-23): the age keeps counting until the flip (the repair re-checks it too).
  const fresh = prodFreshnessProblem(s, v, ctx.now);
  if (fresh) return refuse(409, fresh, prodFreshnessDetail(s, v.prod_freshness));
  // #878 (b): the binding may have been set after this version registered.
  const unbound = tipBindingRefusal(s, ctx.now, item, v.base_tip, "flip");
  if (unbound) return unbound;
  if (req.expected_epoch !== pointer.epoch || v.build_epoch !== pointer.epoch) {
    return refuse(409, "epoch_mismatch", { epoch: pointer.epoch });
  }
  const { epoch } = applyFlip(s, ctx, v);
  if (item.kind === "rebuild" && typeof item.payload.slug === "string") {
    delete s.holds[holdKey(v.channel, item.payload.slug)];
  }
  if (item.kind === "rollback") {
    finishRollback(s, ctx, item, v.channel, v.version_id);
    // #1001 1: the item ends with the record, in this same step. A Worker that
    // stops between flip and done would otherwise leave the item to its lease
    // (pending again, ~30 min of defers). The lease id stays on the finished
    // row so the job's `done(done)` that follows is answered ok (idempotent).
    const lease = item.lease_id;
    finish(s, item, "done", "done", ctx.now);
    item.lease_id = lease;
  }
  return ok({ epoch });
}

// ------------------------------------------------------------------- done

export interface DoneRequest {
  outcome: "done" | "unchanged" | "retry" | "failed" | "held" | "stuck";
  /** For `unchanged`: the tip whose P equals the pointer version (cursor = tip, I2(1)). */
  tip?: string;
  /**
   * For `unchanged` on shadow (#973 5, D-57-20): the DO cursor the caller
   * proved `tip` to descend from on GitHub. A different cursor is refused
   * (409 `cursor_moved`); without it the cursor stays (alert).
   */
  cursor_from?: string | null;
  /**
   * #1018 1: prod `unchanged` with `cursor_from: null` (the first cursor):
   * the freshness proof of D-57-23 for `tip`, required and judged by
   * `prodFreshnessProblem`. Internal op only (`hasProofField`).
   */
  prod_freshness?: ProdFreshnessProof;
  /**
   * For `held` (rollback only, #802 D-57-16): the themes whose restore would
   * delete served paths a bad version added (`planRevert().held`).
   * For `stuck` too (#877, required, may be empty): a stuck plan can ALSO
   * hold themes; they are merged into the record's `held_slugs`, so
   * `clear_rollback_hold` keeps requiring a checked `reverted_tip` (#805).
   * #1001 2: `refused` / `held_slugs` also ride on `failed` of a rollback item
   * (the DO answered 409 `stuck_after_commit` / `rollback_version_flipped`):
   * recorded and named in the alert, never gating.
   */
  held_slugs?: string[];
  /**
   * For `stuck` (rollback only, #876): the revert plan's S3 refusals
   * (`planRevert().refuse` = `planRollbackRevert().refuse`, the one plan of
   * `@paperpilot/core/rollback-plan`). §7 step 3: nothing is committed, the
   * pointer stays on Vp with the hold, the operator is told.
   */
  refused?: Array<{ path: string; reason: string }>;
  /** For `failed` gate results: `{slug|null, gate, detail}` (§6). On a publish's
   * `retry` its `gate` is kept when that was the last attempt (#1108). */
  failure?: { slug: string | null; gate: string; detail?: string };
}

/**
 * #986 5: the public `done`. `cursor_from` is an internal proof (passed by
 * `record_ingest_verdict` from the run's verdict it bound to the DO cursor,
 * or by the Worker's own job through the internal `done_internal`), so a
 * caller cannot send it (400 `internal_proof_field`); a Container job ends
 * `unchanged` only through `record_ingest_verdict`.
 */
export function donePublic(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: DoneRequest,
): RuleResult {
  if (typeof req === "object" && req !== null && hasProofField(req))
    return refuse(400, "internal_proof_field");
  const item = leasedItem(s, leaseId, ctx.now);
  if (item && req?.outcome === "unchanged" && containerVerdictJob(item))
    return refuse(409, "container_job_internal_only");
  // #1013: off shadow, `unchanged` moves the cursor, so only the Worker's job
  // ends it, with its proof, through `done_internal`. Nothing is written; the
  // item stays leased (retry / failed stay public; the lease expires anyway).
  if (item && req?.outcome === "unchanged" && item.channel !== "shadow")
    return refuse(409, "unchanged_internal_only");
  return done(s, ctx, leaseId, req);
}

export function done(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: DoneRequest,
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) {
    // #1001 1: `flip` already ended this rollback item; its `done(done)` is a no-op.
    if (req.outcome === "done" && finishedByFlip(s, leaseId)) return ok({ idempotent: true });
    return staleLease();
  }
  const { now } = ctx;
  switch (req.outcome) {
    case "done": {
      const flipped = Object.values(s.versions).some(
        (v) => v.queue_item_id === item.item_id && v.flipped_at !== null,
      );
      if (!flipped) return refuse(409, "nothing_flipped");
      finish(s, item, "done", "done", now);
      return ok({});
    }
    case "unchanged": {
      if (typeof req.tip !== "string" || !SHA1_RE.test(req.tip)) return refuse(400, "bad_tip");
      const from = req.cursor_from;
      if (from !== undefined && from !== null && (typeof from !== "string" || !SHA1_RE.test(from)))
        return refuse(400, "bad_cursor_from");
      const stored = s.cursor[item.channel] ?? null;
      // #1013 (D-57-20 on prod, D-57-29): off shadow the proof is required
      // (the only caller is `done_internal`), and the first cursor is never
      // seeded by `unchanged` on an empty channel: with no pointer version
      // there is nothing the tip can equal, so the job builds and flips.
      if (item.channel !== "shadow") {
        if (from === undefined) return refuse(400, "cursor_from_required");
        // read-only (`pointerOf` would create the row; a refusal writes nothing)
        if (stored === null && (s.pointer[item.channel]?.version_id ?? null) === null)
          return refuse(409, "unchanged_without_pointer");
      }
      if (from !== undefined && from !== stored) {
        return refuse(409, "cursor_moved", { cursor: stored });
      }
      // #1018 (D-57-29): the first prod cursor (`from === null`; `stored` is
      // null here) must not rest on the job's word alone.
      //  2. the pointer version must exist and be flipped (a pointer id alone
      //     is not a served version) -> 409 `unchanged_pointer_not_flipped`.
      //     Forward: the job builds and flips a version (`cursor_from: null`
      //     seeds the cursor, D-57-29); a handback-first pointer whose version
      //     is not flipped is first served by that flip or by a repair.
      //  1. a fresh-enough T (D-57-23 `prod_freshness`, judged like register /
      //     flip) -> 400 `bad_prod_freshness` / 409 `prod_freshness_required`,
      //     `pointer_moved`, `tip_too_far_behind`, `tip_too_old`. Nothing is
      //     written; forward: `done(retry)` (public), the next claim re-proves.
      // #1054 (D-57-37 ★a, #1011): a prod ROLLBACK that ends `unchanged` with
      // no cursor never seeds the first prod cursor (that comes only from a
      // gated, fresh flip, D-57-29): no freshness proof is asked, the cursor
      // stays unset and the operator is told (`prod_cursor_not_advanced`).
      // The record ends as on shadow (pointer on Vp, hold cleared), so it is
      // not stranded. Below: `noSeed`.
      const noSeed = item.channel !== "shadow" && from === null && item.kind === "rollback";
      if (item.channel !== "shadow" && from === null && !noSeed) {
        const pid = s.pointer[item.channel]?.version_id ?? null;
        const pv = pid === null ? undefined : s.versions[pid];
        if (pv?.state !== "flipped") {
          return refuse(409, "unchanged_pointer_not_flipped", {
            pointer_version_id: pid,
            state: pv?.state ?? null,
          });
        }
        let freshness: ProdFreshnessRecord | undefined;
        if (req.prod_freshness !== undefined) {
          const f = parseProdFreshness(req.prod_freshness, req.tip);
          if (f === null) return refuse(400, "bad_prod_freshness");
          freshness = { ...f, checked_at: now };
        }
        const fp = prodFreshnessProblem(
          s,
          { channel: item.channel, prod_freshness: freshness },
          now,
        );
        if (fp) return refuse(409, fp, prodFreshnessDetail(s, freshness));
      }
      const tip = req.tip;
      const moveCursor = (): void => {
        if (
          cursorMoveAllowed(
            s,
            item.channel,
            now,
            from,
            tip,
            `${item.kind} ${item.item_id} unchanged`,
          )
        )
          s.cursor[item.channel] = tip;
      };
      if (item.kind === "publish") return refuse(409, "publish_must_flip");
      if (rollbackHeld(s, item.channel) && item.kind !== "rollback")
        return refuse(409, "rollback_hold");
      if (item.kind === "rollback") {
        // #793 L1 (a): the tip already serves Vp's bytes (e.g. a human
        // reverted on GitHub first) — nothing to revert. The pointer stays
        // on Vp, the record is done without a Vr, and the hold is cleared.
        const r = rollbackOf(s, item);
        const pointer = pointerOf(s, item.channel);
        if (r && pointer.version_id !== r.to_version_id) {
          return refuse(409, "pointer_not_on_rollback_target", {
            pointer_version_id: pointer.version_id,
          });
        }
        // #877 (review (a)): a rollback that held themes ends `unchanged`
        // only on the Workflow's word that the tip equals Vp there (it has no
        // version, so no verdict to check). Say so loudly: the operator
        // checks that the human PR really removed the added files.
        if (r && (r.held_slugs?.length ?? 0) > 0) {
          alert(
            s,
            now,
            "rollback_unchanged_after_hold",
            item.channel,
            clip(
              `${r.rollback_id}: unchanged at ${req.tip} after holding ` +
                `${(r.held_slugs ?? []).join(", ")} — check the tip no longer serves their added files`,
            ),
          );
        }
        if (noSeed)
          alert(
            s,
            now,
            "prod_cursor_not_advanced",
            item.channel,
            `${r?.rollback_id ?? item.item_id}: rollback unchanged at ${req.tip} with no prod cursor; ` +
              "the first prod cursor comes only from a gated, fresh flip",
          );
        else moveCursor();
        // #1067 (the #1069 review M4): develop serves Vp's bytes because this
        // record's own Vr landed before its job stopped. Close it here, or the
        // repair would supersede it later and queue a rebuild nothing needs.
        const ownVr = r && prodRollbackItem(item) ? closeOwnRevert(s, r) : null;
        finish(s, item, "done", "unchanged", now);
        finishRollback(s, ctx, item, item.channel, null);
        if (r && ownVr !== null) r.revert_version_id = ownVr;
        return ok({
          cursor: s.cursor[item.channel] ?? null,
          rollback: "unchanged",
          ...(ownVr !== null ? { revert_version_id: ownVr } : {}),
        });
      }
      // #878 (b): unchanged at another tip than the checked one is refused too.
      const unbound = tipBindingRefusal(s, now, item, req.tip, "done(unchanged)");
      if (unbound) return unbound;
      useTipBinding(s, now, item.channel, item.kind, req.tip);
      moveCursor();
      s.unattributable[item.channel] = null;
      finish(s, item, "done", "unchanged", now);
      return ok({ cursor: s.cursor[item.channel] ?? null });
    }
    case "held":
      return rollbackHeldOutcome(s, ctx, item, req.held_slugs);
    case "stuck":
      return rollbackStuckOutcome(s, ctx, item, req.refused, req.held_slugs);
    case "retry": {
      for (const v of Object.values(s.versions)) {
        if (v.queue_item_id === item.item_id && (v.state === "built" || v.state === "committing")) {
          // committing = ref outcome unknown; it stays so a later ref_observed can resolve it.
          if (v.state === "built") v.state = "abandoned";
        }
      }
      const gate = item.kind === "publish" ? req.failure?.gate : undefined;
      backToPending(s, item, now, "retry", typeof gate === "string" ? clip(gate) : undefined);
      return ok({ state: item.state });
    }
    case "failed": {
      const f = req.failure;
      if (f && f.slug === null) {
        // I6: unattributable — the cursor stays, alert once, publishes wait (D-57-3 ★a).
        if (!s.unattributable[item.channel]) {
          s.unattributable[item.channel] = {
            since: now,
            detail: clip(`${f.gate}: ${f.detail ?? ""}`),
          };
          alert(
            s,
            now,
            "unattributable_gate_failure",
            item.channel,
            `${f.gate} ${f.detail ?? ""}`.trim(),
          );
        }
      } else {
        // Records the plan on the rollback; the alert below only names it.
        const stopNote = item.kind === "rollback" ? rollbackStopNote(s, item, req) : "";
        const what = `${item.kind} ${item.item_id}${f ? ` ${f.gate} ${f.slug}` : ""}${stopNote}`;
        // #1067 (the #1069 review L5): one alert for a prod rollback, `rollback_stuck`.
        if (prodRollbackReverting(s, item)) markRollbackStuck(s, item, now, `failed: ${what}`);
        else if (item.kind !== "publish" || !goesOn(s, item, f?.gate ?? "failed"))
          alert(s, now, "job_failed", item.channel, clip(what));
      }
      if (item.kind === "publish") failRequest(s, item, now, clip(f?.gate ?? "failed"));
      if (item.kind === "rollback") markRollbackStuck(s, item, now);
      finish(s, item, "failed", f ? clip(`gate ${f.gate}`) : "failed", now);
      return ok({});
    }
    default:
      return refuse(400, "bad_outcome");
  }
}

/** #1001 1: the rollback item `flip` finished, found by the lease it held. */
function finishedByFlip(s: PublisherState, leaseId: unknown): QueueItem | undefined {
  if (typeof leaseId !== "string" || leaseId === "") return undefined;
  return Object.values(s.queue).find(
    (i) =>
      i.kind === "rollback" &&
      i.state === "done" &&
      i.outcome === "done" &&
      i.lease_id === leaseId &&
      Object.values(s.versions).some((v) => v.queue_item_id === i.item_id && v.flipped_at !== null),
  );
}

/**
 * #1003 1: the epoch a rollback's flip moved the pointer to, when `req` is
 * that same flip again (same lease, version and expected epoch, and the
 * record is done with this version); null for anything else.
 */
function repeatedRollbackFlip(
  s: PublisherState,
  leaseId: unknown,
  req: { version_id: string; expected_epoch: number },
): number | null {
  const item = finishedByFlip(s, leaseId);
  if (!item) return null;
  const v = ownVersion(s, item, req.version_id);
  if (isResult(v) || v.flipped_at === null || req.expected_epoch !== v.build_epoch) return null;
  const r = rollbackOf(s, item);
  if (r?.state !== "done" || r.revert_version_id !== v.version_id) return null;
  return v.build_epoch + 1;
}

/**
 * #1001 2: a rollback job that ends `failed` after the DO refused its
 * `done(stuck|held)` (409 `stuck_after_commit` / `rollback_version_flipped`)
 * says what the plan refused and which themes it would have held. Kept on the
 * record (held themes keep `clear_rollback_hold` asking for a checked tip) and
 * named in the alert; best effort, a malformed list is ignored.
 */
function rollbackStopNote(s: PublisherState, item: QueueItem, req: DoneRequest): string {
  const r = rollbackOf(s, item);
  const max = PUBLISHER_LIMITS.maxHeldSlugs;
  const refused = Array.isArray(req.refused)
    ? req.refused
        .filter(
          (x) =>
            typeof x === "object" &&
            x !== null &&
            typeof x.path === "string" &&
            typeof x.reason === "string",
        )
        .slice(0, max)
        .map((x) => ({ path: clip(x.path), reason: clip(x.reason) }))
    : [];
  const held = req.held_slugs === undefined ? [] : (parseHeldSlugs(req.held_slugs, true) ?? []);
  if (r && refused.length > 0) r.stuck_refusals = refused;
  if (r && held.length > 0) r.held_slugs = mergeHeldSlugs(r, held);
  return (
    (held.length > 0 ? `; held: ${held.join(", ")}` : "") +
    (refused.length > 0
      ? `; refused: ${refused.map((x) => `${x.path} (${x.reason})`).join(", ")}`
      : "")
  );
}

/** §5.5: the image does not cover T yet — wait (not an attempt), at most 30 min, then fail + alert. */
export function defer(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  rawReason: unknown,
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  const reason = clip(rawReason ?? "code_drift");
  item.deferred_since ??= ctx.now;
  item.lease_id = null;
  item.lease_until = null;
  item.claim_epoch = null;
  item.attempts = Math.max(0, item.attempts - 1);
  // #1067 (the #1072 review L1): published meanwhile (the repair, or a flip
  // whose answer was lost): the item ends here, not by the 30 minutes.
  if (prodItemPublished(s, item)) {
    finish(s, item, "done", "published", ctx.now);
    return ok({ state: "done" });
  }
  // #1067 (the #1066 review): a prod request whose version is committing or
  // committed (its commit is, or may be, on develop) is never failed by the
  // 30 minutes of waits — the repair flips a committed version, the next
  // claim's `ref_observed` settles a committing one, and the tick tells a
  // committing one that stays (`prod_commit_unresolved`).
  if (
    !prodItemInFlight(s, item) &&
    ctx.now - item.deferred_since >= PUBLISHER_LIMITS.codeDriftMaxMs
  ) {
    finish(s, item, "failed", `deferred too long: ${reason}`, ctx.now);
    // #1067 (the #1069 review L5): one alert for a prod rollback.
    if (prodRollbackReverting(s, item)) {
      markRollbackStuck(s, item, ctx.now, `deferred too long: ${reason}`);
      return ok({ state: "failed" });
    }
    alert(
      s,
      ctx.now,
      "code_drift_timeout",
      item.channel,
      `${item.kind} ${item.item_id}: ${reason}`,
    );
    if (item.kind === "publish") failRequest(s, item, ctx.now, `code_drift_timeout:${reason}`);
    // #793 L1 (b): a rollback that cannot run is stuck (Vp, hold kept, alert), never `reverting`.
    if (item.kind === "rollback") markRollbackStuck(s, item, ctx.now);
    return ok({ state: "failed" });
  }
  item.state = "pending";
  item.not_before = ctx.now + PUBLISHER_LIMITS.deferRetryMs;
  item.outcome = `deferred: ${reason}`;
  return ok({ state: "pending", not_before: item.not_before });
}

/**
 * I4/I5: take theme S out of this job (the Publisher's bytes win; S is held)
 * and requeue a rebuild of S at most once per UTC day; beyond that, alert.
 * Audited themes cannot be excluded (G4: their bytes are bound to the
 * fixture sha) — that is an unattributable failure instead.
 */
export function excludeTheme(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: { slug: string; reason: string; version_id?: string | null },
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  if (typeof req.slug !== "string" || !SLUG_RE.test(req.slug)) return refuse(400, "bad_slug");
  const versionId = req.version_id ?? null;
  if (versionId !== null) {
    // #795: the hold's bytes come from this version (claim hands it to the next job).
    if (typeof versionId !== "string" || !VERSION_ID_RE.test(versionId)) {
      return refuse(400, "bad_version_id");
    }
    const hv = s.versions[versionId];
    if (!hv) return refuse(404, "unknown_version");
    if (hv.channel !== item.channel) return refuse(409, "version_on_another_channel");
  }
  if (AUDITED_SLUGS.includes(req.slug)) return refuse(409, "audited_theme_is_unattributable");
  const pointer = pointerOf(s, item.channel);
  s.holds[holdKey(item.channel, req.slug)] = {
    channel: item.channel,
    slug: req.slug,
    reason: clip(req.reason ?? "gate"),
    version_id: versionId ?? pointer.version_id,
    created_at: ctx.now,
  };
  const key = `${item.channel}|${req.slug}|${utcDay(ctx.now)}`;
  const count = s.requeue[key] ?? 0;
  if (count >= PUBLISHER_LIMITS.requeuePerSlugPerDay) {
    alert(s, ctx.now, "requeue_limit", item.channel, `${req.slug}: ${req.reason}`);
    return ok({ requeued: false });
  }
  s.requeue[key] = count + 1;
  const rebuild = enqueueRebuild(s, ctx, item.channel, req.slug, `excluded: ${req.reason}`);
  return ok({ requeued: true, item_id: rebuild.item_id });
}

// ------------------------------------------------------------------ repair

/** Versions the repair alarm should look at: `committed` for at least 5 minutes. */
export function repairCandidates(s: PublisherState, now: number): VersionRow[] {
  return Object.values(s.versions)
    .filter(
      (v) =>
        v.state === "committed" &&
        v.committed_at !== null &&
        now - v.committed_at >= PUBLISHER_LIMITS.repairGraceMs,
    )
    .sort((a, b) => (a.committed_at ?? 0) - (b.committed_at ?? 0));
}

/** Conditions 1–3 of §4.3, read from the state as it is NOW (call after the async read, S4). */
export function repairConditions(
  s: PublisherState,
  v: VersionRow,
  /** #963 3: the repair's clock. Omitted (tests) = fail closed on any prod age. */
  now: number = Number.POSITIVE_INFINITY,
): string[] {
  const reasons: string[] = [];
  if (rollbackHeld(s, v.channel)) reasons.push("1: rollback hold");
  for (const slug of v.themes) {
    if (s.holds[holdKey(v.channel, slug)]) reasons.push(`1: theme ${slug} is held`);
  }
  if (pointerOf(s, v.channel).epoch !== v.build_epoch) reasons.push("2: epoch moved since build");
  const latest = latestLiveLedger(s, v.channel);
  if (v.publisher_commit === null || latest === null || latest.commit_sha !== v.publisher_commit) {
    reasons.push("3: not the newest Publisher commit on the channel ref");
  }
  // #886 review H1: a rollback version flips only inside its own job
  // (finishRollback runs there). A committed partial revert resolved on the
  // ref after its record went stuck and the hold was cleared would otherwise
  // be flipped here, outside the tip binding, serving a held theme again.
  if (v.kind === "rollback") reasons.push("5: a rollback version flips only in its job");
  // #884 (outside the lease too): the bound tip, and a passed, bound verdict of
  // the job's form (a row stored before #884 without one never flips).
  const b = tipBindingProblem(s, v.channel, v.kind, v.base_tip);
  if (b) reasons.push(`5: not built from reverted_tip ${b.tip} (${b.rollback_id})`);
  // #1067: the channel too, so a shadow Vr whose item was pruned is never judged as a prod one.
  const item =
    s.queue[v.queue_item_id] ??
    ({ kind: v.kind, channel: v.channel, payload: {} } as unknown as QueueItem);
  // #973 1b: a Container ingest version flips only inside its job
  // (record_ingest_verdict moves the cursor and stores the verdict with it);
  // a repair flip after a stop between the ref update and the record would
  // move the cursor without a verdict. Superseded + a rebuild alert instead.
  const container = containerVersion(s, v);
  if (v.kind === "ingest" && container) {
    reasons.push("7: a Container ingest version flips only in its job");
  }
  const gp = gateProblem(item, v);
  if (gp) reasons.push(`6: ${gp}`);
  // #973 6 (D-57-21): outside the lease too.
  const ap = aggregateTrustProblem(
    { request_id: v.request_id, payload: item.payload ?? {}, container },
    v.channel,
    v.aggregates_unverified,
  );
  if (ap) reasons.push(`8: ${ap}`);
  // #1054 (D-57-32/37): outside the lease too (a rollback's Vr not yet, D-57-38).
  const pp = prodContainerProblem(v.channel, container && v.kind !== "rollback", v);
  if (pp) reasons.push(`10: ${pp}`);
  // #963 3 (D-57-23): outside the lease too (superseded + rebuild from the tip).
  const fresh = prodFreshnessProblem(s, v, now);
  if (fresh) reasons.push(`9: ${fresh}`);
  return reasons;
}

/**
 * §4.3 auto-repair (PUB-CF-3) — a DO action outside the lease. The caller
 * read the manifest (condition 4) asynchronously; this re-reads holds,
 * pointer and the version synchronously and either flips (the epoch bump
 * fences any running job) or marks V superseded and enqueues a rebuild.
 */
export function applyRepair(
  s: PublisherState,
  ctx: RuleContext,
  versionId: string,
  manifest: ManifestCheck,
): RuleResult {
  const v = s.versions[versionId];
  if (!v) return refuse(404, "unknown_version");
  if (v.state !== "committed") return ok({ action: "skipped", state: v.state });
  if (v.committed_at === null || ctx.now - v.committed_at < PUBLISHER_LIMITS.repairGraceMs) {
    return ok({ action: "skipped", state: v.state });
  }
  const reasons = repairConditions(s, v, ctx.now);
  if (!manifest.ok) reasons.push(...manifest.reasons.map((r) => `4: ${r}`));
  // #884: the manifest still serves exactly the bytes the verdict passed.
  else if (v.kind !== "handback" && manifest.files_sha256 !== v.gate?.files_sha256) {
    reasons.push("6: gate_files_mismatch");
  }
  if (reasons.length > 0) {
    // #1067 (the #1069 review M4): a prod Vr serves bytes prod already
    // published, so a stranded one needs no rebuild (and no job would run
    // it). Its record's next job finds develop serving Vp and ends.
    v.state = "superseded";
    if (v.channel !== "shadow" && v.kind === "rollback")
      return ok({ action: "superseded", reasons });
    // #1067 (the #1072 review C3): its commit IS on develop, so this is told on
    // its own, not only by the request's later end. Prod only.
    if (v.channel === "prod" && v.publisher_commit !== null) {
      const sha = v.publisher_commit;
      alert(
        s,
        ctx.now,
        "prod_commit_superseded",
        "prod",
        `${sha} of ${v.version_id} (${v.request_id ?? "-"}) is on develop, but the repair refused to publish it: ${reasons.join("; ")}`,
      );
      // The condition numbers only: a manifest reason may name a private key.
      const conditions = [...new Set(reasons.map((r) => r.split(":")[0]))].join("・");
      tellWatchdog(
        s,
        ctx.now,
        "prod_commit_superseded",
        sha,
        `develop の ${sha.slice(0, 12)}: 版 ${v.version_id}（依頼 ${v.request_id ?? "-"}）の commit は develop に載ったが、修復が公開済みにするのを断った（条件 ${conditions}）。Publisher の記録では未公開だが、develop の中身は pages.yml が配る`,
      );
    }
    const rebuild = enqueueRebuild(s, ctx, v.channel, null, repairRefusedReason(v.version_id));
    return ok({ action: "superseded", reasons, rebuild_item_id: rebuild.item_id });
  }
  const { epoch } = applyFlip(s, ctx, v);
  return ok({ action: "flipped", epoch });
}

// ---------------------------------------------------------------- rollback

export interface RollbackRequest {
  channel: Channel;
  to_version_id: string;
  /** S1: default = every version flipped after the target; an explicit list must be a subset. */
  bad_version_ids?: string[];
  /** One-theme rollback (§7): only that theme's directory is reverted. */
  slug?: string | null;
  /**
   * #1067 (the #1069 review), optional: the version the caller saw the pointer
   * on (the plan's `pointer_version_id`). Another one now = 409
   * `pointer_version_moved`, nothing written: a version published since the
   * plan is not hidden from readers unseen. Forward: read the plan again.
   */
  expected_pointer_version_id?: string;
}

/** Pointer epoch (S4) and target fields (#795) the caller used before its async manifest read. */
export interface RollbackObserved {
  epoch: number;
  target?: VersionObserved | null;
}

/** #795: the request's field types (400, never a TypeError → 500). */
export function rollbackRequestProblem(req: RollbackRequest): string | null {
  if (typeof req.to_version_id !== "string") return "bad_to_version_id";
  if (req.slug !== undefined && req.slug !== null) {
    if (typeof req.slug !== "string" || !SLUG_RE.test(req.slug)) return "bad_slug";
  }
  if (req.bad_version_ids !== undefined) {
    if (
      !Array.isArray(req.bad_version_ids) ||
      req.bad_version_ids.some((id) => typeof id !== "string")
    ) {
      return "bad_version_ids";
    }
  }
  if (
    req.expected_pointer_version_id !== undefined &&
    typeof req.expected_pointer_version_id !== "string"
  )
    return "bad_expected_pointer_version_id";
  return null;
}

/**
 * S2: the target was flipped before (flipped_at set, not abandoned /
 * committing / built), its data_commit is on the channel ref (a ledger
 * commit seen on the ref; a commit-less version's data_commit is the
 * develop tip it was built from, which is only on the ref for prod), and
 * not the current pointer. The manifest check is condition 4's.
 */
export function rollbackTargetProblems(s: PublisherState, req: RollbackRequest): string[] {
  const problems: string[] = [];
  const target = s.versions[req.to_version_id];
  if (!target) return ["unknown target version"];
  if (target.channel !== req.channel) problems.push("target is on another channel");
  if (target.flipped_at === null || target.flip_seq === null)
    problems.push("target was never flipped");
  if (target.state !== "flipped" && target.state !== "superseded") {
    problems.push(`target state is ${target.state}`);
  }
  if (target.manifest_key === null) problems.push("target has no manifest");
  if (target.publisher_commit !== null) {
    const e = s.ledger[target.publisher_commit];
    if (!e || e.state !== "on_ref" || e.ref !== CHANNEL_REF[req.channel]) {
      problems.push("target data_commit is not on the channel ref");
    }
  } else if (req.channel !== "prod") {
    problems.push("target has no commit on the channel ref");
  }
  if (pointerOf(s, req.channel).version_id === req.to_version_id)
    problems.push("target is the current version");
  const condemned = Object.values(s.rollbacks).find(
    (r) => r.channel === req.channel && r.bad_version_ids.includes(req.to_version_id),
  );
  if (condemned) {
    problems.push(`target was rolled back as bad by ${condemned.rollback_id}`);
  }
  return problems;
}

/** Versions flipped after the target on its channel (the default bad set, S1). */
export function flippedAfter(s: PublisherState, target: VersionRow): VersionRow[] {
  return Object.values(s.versions)
    .filter(
      (v) =>
        v.channel === target.channel &&
        v.flip_seq !== null &&
        target.flip_seq !== null &&
        v.flip_seq > target.flip_seq &&
        v.version_id !== target.version_id,
    )
    .sort((a, b) => (a.flip_seq ?? 0) - (b.flip_seq ?? 0));
}

/**
 * What a rollback request would roll back, or why it is refused: every check
 * of `rollback` that needs no write, shared with the preview of
 * `prod_rollback_inspect` (#1067, the #1069 review), so the preview refuses
 * exactly what `rollback` refuses.
 *
 * #1067 (the #1069 review M2): on prod "every version flipped after Vp" is
 * never a silent default for more than one version — a later good publish of
 * another theme would be named bad and rewound. The refusal lists them; the
 * operator sends the same request again with `bad_version_ids`. Nothing was
 * written, so there is nothing to recover from. Shadow keeps the default.
 */
export function rollbackChoice(
  s: PublisherState,
  req: RollbackRequest,
  manifest: ManifestCheck,
): { refusal: RuleResult } | { target: VersionRow; bad: string[]; kept: string[] } {
  const problems = rollbackTargetProblems(s, req);
  if (!manifest.ok) problems.push(...manifest.reasons.map((r) => `manifest: ${r}`));
  if (problems.length > 0) return { refusal: refuse(422, "bad_rollback_target", { problems }) };
  const target = s.versions[req.to_version_id]!;
  const after = flippedAfter(s, target);
  let bad = after.map((v) => v.version_id);
  if (req.bad_version_ids !== undefined) {
    const allowed = new Set(bad);
    const unknown = req.bad_version_ids.filter((id) => !allowed.has(id));
    if (unknown.length > 0 || req.bad_version_ids.length === 0) {
      return { refusal: refuse(422, "bad_version_set", { unknown }) };
    }
    bad = after.map((v) => v.version_id).filter((id) => req.bad_version_ids!.includes(id));
  }
  if (bad.length === 0) return { refusal: refuse(422, "nothing_to_roll_back") };
  const running = Object.values(s.rollbacks).find(
    (r) => r.channel === req.channel && rollbackActive(s, r),
  );
  if (running)
    return {
      refusal: refuse(409, "rollback_in_progress", { rollback_id: running.rollback_id }),
    };
  if (req.channel === "shadow") return { target, bad, kept: [] };
  if (req.bad_version_ids === undefined && after.length > 1)
    return {
      refusal: refuse(409, "bad_version_ids_required", {
        versions: after.map((v) => ({
          version_id: v.version_id,
          kind: v.kind,
          themes: [...v.themes],
          request_id: v.request_id,
          flipped_at: v.flipped_at,
        })),
      }),
    };
  // A later version that serves Vp's very bytes (an earlier rollback's Vr) has nothing to lose.
  const pinned = publishedFilesDigest(target);
  const kept = after
    .filter((v) => !bad.includes(v.version_id))
    .filter((v) => pinned === null || publishedFilesDigest(v) !== pinned)
    .map((v) => v.version_id);
  return { target, bad, kept };
}

/**
 * §7 step 1: point back to Vp now (no lease needed; the epoch bump fails
 * the running job's flip), stand the rollback hold, and put the rollback
 * job (step 2, the forward revert) at the head of the queue.
 */
export function rollback(
  s: PublisherState,
  ctx: RuleContext,
  req: RollbackRequest,
  observed: RollbackObserved,
  manifest: ManifestCheck,
): RuleResult {
  if (!channelAllowed(ctx, req.channel)) return refuse(400, "channel_not_allowed");
  const bad400 = rollbackRequestProblem(req);
  if (bad400) return refuse(400, bad400);
  // S4: re-read synchronously after the async manifest read.
  const pointer = pointerOf(s, req.channel);
  if (pointer.epoch !== observed.epoch)
    return refuse(409, "pointer_moved", { epoch: pointer.epoch });
  const seen = req.expected_pointer_version_id;
  if (seen !== undefined && seen !== pointer.version_id)
    return refuse(409, "pointer_version_moved", { pointer_version_id: pointer.version_id });
  const current = s.versions[req.to_version_id];
  if (current && versionChanged(current, observed.target)) return refuse(409, "target_changed");
  const chosen = rollbackChoice(s, req, manifest);
  if ("refusal" in chosen) return chosen.refusal;
  const { target, bad, kept } = chosen;
  const from = pointer.version_id;
  const { epoch } = applyFlip(s, ctx, target, { rollbackTarget: true });
  const rollbackId = `r-${ctx.newId()}`;
  // #886 re-review M-new: a standing binding (an earlier clear's checked tip)
  // must not outlive this rollback. Its tip may be what this rollback names
  // bad (e.g. Vp's own base tip), and once this rollback ends the binding
  // would force the next build onto it. The new hold takes over; its own
  // clear (or the job's end) decides the next build's tip.
  const standing = pendingTipBinding(s, req.channel);
  if (standing !== null) {
    delete s.reverted_tips[req.channel];
    alert(
      s,
      ctx.now,
      "reverted_tip_dropped",
      req.channel,
      `${standing.rollback_id}: binding to ${standing.tip} dropped by ${rollbackId}`,
    );
  }
  s.holds[holdKey(req.channel, ROLLBACK_HOLD)] = {
    channel: req.channel,
    slug: ROLLBACK_HOLD,
    reason: "rollback",
    version_id: target.version_id,
    created_at: ctx.now,
    rollback_id: rollbackId,
    alerted_at: null,
  };
  const item = addItem(
    s,
    ctx,
    "rollback",
    req.channel,
    {
      rollback_id: rollbackId,
      to_version_id: target.version_id,
      bad_version_ids: bad,
      slug: req.slug ?? null,
    },
    null,
  );
  const requestIds = bad
    .map((id) => s.versions[id]!)
    .filter((v) => v.kind === "publish" && v.request_id !== null)
    .map((v) => v.request_id!);
  s.rollbacks[rollbackId] = {
    rollback_id: rollbackId,
    channel: req.channel,
    to_version_id: target.version_id,
    from_version_id: from,
    bad_version_ids: bad,
    slug: req.slug ?? null,
    queue_item_id: item.item_id,
    started_at: ctx.now,
    state: "reverting",
    revert_version_id: null,
    request_ids: requestIds,
    ...(kept.length > 0 ? { kept_version_ids: kept } : {}),
  };
  return ok({
    epoch,
    rollback_id: rollbackId,
    item_id: item.item_id,
    bad_version_ids: bad,
    ...(kept.length > 0 ? { kept_version_ids: kept } : {}),
  });
}

/**
 * #802 (D-57-16 rewritten): the revert job committed what it could restore
 * without deleting (or had nothing left to restore) and names the themes it
 * could not restore because a bad version ADDED files to them (the
 * Publisher never deletes a served path, D-57-15). The pointer stays on Vp
 * (readers never see those files) and the '*' hold stays: every version
 * built from the tip would serve them. The job's committed partial revert
 * is superseded — never flipped, never repaired. A human PR removes the
 * added files; the operator then calls `retry_rollback`, whose job ends
 * `done(unchanged)` (or flips a no-commit version of the tip) once the tip
 * equals Vp on every path the bad versions changed.
 */
/**
 * #877: `held_slugs` of `done(held)` (non-empty) and `done(stuck)` (may be
 * empty): slugs, bounded, deduplicated and sorted; null when malformed.
 */
function parseHeldSlugs(raw: unknown, allowEmpty: boolean): string[] | null {
  if (
    !Array.isArray(raw) ||
    (!allowEmpty && raw.length === 0) ||
    raw.length > PUBLISHER_LIMITS.maxHeldSlugs ||
    !raw.every((x) => typeof x === "string" && SLUG_RE.test(x))
  ) {
    return null;
  }
  return [...new Set(raw as string[])].sort();
}

/**
 * #1024 2: the newest `max` held themes of `slugs` — the last `max` entries,
 * in the order given (the record's older themes first, the latest job's
 * last), so a list near the limit drops its OLDEST entries, which the
 * sorted-first cut of #1003 3 did from wherever the names sorted. `max` ≤ 0
 * keeps nothing (`slice(-0)` would keep everything). The one cut for both
 * sides: the DO (`mergeHeldSlugs`) and the rollback job, which cuts its plan
 * before the DO refuses a longer list with 400. Within one job's list core's
 * `planRevert` has already sorted the slugs, so "last" is the highest name
 * there; across jobs the record's entries come first.
 */
export function keepNewestHeld(
  slugs: readonly string[],
  max: number = PUBLISHER_LIMITS.maxHeldSlugs,
): string[] {
  return max <= 0 ? [] : slugs.slice(-max);
}

/**
 * The record's held themes plus this job's `held`, at most `maxHeldSlugs`
 * (#1003 3), cut by `keepNewestHeld` (#1024 2). This job's themes go last —
 * their older copies are dropped from the record first — so they survive the
 * cut even when the record already named them. The list only informs:
 * `clear_rollback_hold` asks for a checked tip whatever it says.
 */
function mergeHeldSlugs(r: RollbackRecord, held: readonly string[]): string[] {
  const mine = new Set(held);
  return keepNewestHeld([...(r.held_slugs ?? []).filter((x) => !mine.has(x)), ...held]);
}

function rollbackHeldOutcome(
  s: PublisherState,
  ctx: RuleContext,
  item: QueueItem,
  rawSlugs: unknown,
): RuleResult {
  if (item.kind !== "rollback") return refuse(409, "held_is_for_rollback");
  const slugs = parseHeldSlugs(rawSlugs, false);
  if (slugs === null) return refuse(400, "bad_held_slugs");
  const r = rollbackOf(s, item);
  if (!r || r.state !== "reverting") return refuse(409, "rollback_not_reverting");
  // #878 (c): a slug-scoped rollback plans only its slug; another theme in
  // held_slugs comes from a broken or stale runner.
  if (r.slug !== null && slugs.some((x) => x !== r.slug)) {
    return refuse(409, "held_slug_outside_rollback", { slug: r.slug });
  }
  const pointer = pointerOf(s, item.channel);
  if (pointer.version_id !== r.to_version_id) {
    return refuse(409, "pointer_not_on_rollback_target", {
      pointer_version_id: pointer.version_id,
    });
  }
  const own = Object.values(s.versions).filter((v) => v.queue_item_id === item.item_id);
  if (own.some((v) => v.flipped_at !== null)) return refuse(409, "rollback_version_flipped");
  // A commit whose ref outcome is unknown must be resolved first (ref_observed / abandon).
  if (own.some((v) => v.state === "committing")) return refuse(409, "commit_unresolved");
  // #876 (§12 PR8 (3)): the committed partial revert passed G1..G10 (and, on a
  // retry, in the ingest form) before the job may end `held`.
  for (const v of own) {
    if (v.state !== "committed") continue;
    const problem = gateProblem(item, v);
    if (problem) {
      return refuse(409, "partial_revert_ungated", { version_id: v.version_id, problem });
    }
  }
  const partial: string[] = [];
  for (const v of own) {
    if (v.state === "built") v.state = "abandoned";
    else if (v.state === "committed") {
      v.state = "superseded";
      // #1067: a prod Vr is no partial revert (it serves exactly Vp), so its
      // commit is never one of the record's bad commits (`badCommitsOf`).
      if (!prodRollbackItem(item)) partial.push(v.version_id);
    }
  }
  r.state = "held";
  r.held_slugs = slugs;
  r.partial_version_ids = [...(r.partial_version_ids ?? []), ...partial];
  finish(s, item, "done", "held", ctx.now);
  alert(
    s,
    ctx.now,
    "rollback_held",
    r.channel,
    `${r.rollback_id} stays on ${r.to_version_id}; held: ${slugs.join(", ")} ` +
      `(remove the files the bad version added with a human PR, then retry_rollback)` +
      (partial.length > 0 ? `; partial revert committed in ${partial.join(", ")}` : ""),
  );
  return ok({ rollback: "held", held_slugs: slugs, partial_version_ids: partial });
}

/**
 * #876 (§12 PR8 (1)): the revert plan refused paths (#782 S3: an audited
 * theme's `lineage.json` changed since Vp, or a path Vp has that a human
 * removed on develop after the bad version). The Workflow and the DO use the
 * one plan (`@paperpilot/core/rollback-plan`), whose `revertOutcome` is
 * `stuck` exactly then. §7 step 3: nothing is committed, the pointer stays
 * on Vp, the '*' hold stays (ingest and publish stay stopped), the operator
 * is told with the refused paths; `retry_rollback` or `clear_rollback_hold`
 * (after the checks of §7 step 5) go on from there. Unlike `failed`, this
 * never stands the channel's I6 unattributable block: the rollback hold
 * already stops the queue, and nothing would clear the block after the
 * rollback ends.
 */
function rollbackStuckOutcome(
  s: PublisherState,
  ctx: RuleContext,
  item: QueueItem,
  rawRefused: unknown,
  rawHeld: unknown,
): RuleResult {
  if (item.kind !== "rollback") return refuse(409, "stuck_is_for_rollback");
  if (
    !Array.isArray(rawRefused) ||
    rawRefused.length === 0 ||
    rawRefused.length > PUBLISHER_LIMITS.maxHeldSlugs ||
    !rawRefused.every(
      (x) =>
        typeof x === "object" &&
        x !== null &&
        typeof (x as Record<string, unknown>).path === "string" &&
        typeof (x as Record<string, unknown>).reason === "string",
    )
  ) {
    return refuse(400, "bad_refused");
  }
  // #877: the plan's held themes (`planRevert().held`, possibly none) come
  // with the refusals. Without them a stuck-and-held rollback could be
  // cleared with a bare `confirm_ref_reverted` and the next ingest would
  // serve the files the bad version added again (D-57-16, #805).
  const held = parseHeldSlugs(rawHeld, true);
  if (held === null) return refuse(400, "bad_held_slugs");
  const r = rollbackOf(s, item);
  if (!r || r.state !== "reverting") return refuse(409, "rollback_not_reverting");
  // #878 (c): as in `done(held)`, only the rollback's own slug can be held.
  if (r.slug !== null && held.some((x) => x !== r.slug)) {
    return refuse(409, "held_slug_outside_rollback", { slug: r.slug });
  }
  const own = Object.values(s.versions).filter((v) => v.queue_item_id === item.item_id);
  if (own.some((v) => v.flipped_at !== null)) return refuse(409, "rollback_version_flipped");
  // A stuck plan commits nothing: a commit of this job means the Workflow
  // did not follow the plan (or must resolve its ref outcome first).
  if (own.some((v) => v.state === "committing" || v.state === "committed")) {
    return refuse(409, "stuck_after_commit");
  }
  for (const v of own) if (v.state === "built") v.state = "abandoned";
  r.stuck_refusals = (rawRefused as Array<{ path: string; reason: string }>).map((x) => ({
    path: clip(x.path),
    reason: clip(x.reason),
  }));
  const allHeld = mergeHeldSlugs(r, held);
  if (allHeld.length > 0) r.held_slugs = allHeld;
  finish(s, item, "failed", "stuck: revert refused", ctx.now);
  r.state = "stuck";
  alert(
    s,
    ctx.now,
    "rollback_stuck",
    r.channel,
    clip(
      `${r.rollback_id} stays on ${r.to_version_id}; ` +
        (allHeld.length > 0 ? `held: ${allHeld.join(", ")}; ` : "") +
        "refused: " +
        r.stuck_refusals.map((x) => `${x.path} (${x.reason})`).join(", "),
    ),
  );
  return ok({ rollback: "stuck", refused: r.stuck_refusals.length, held_slugs: allHeld });
}

/**
 * Operator (#802): run a `held` or `stuck` rollback's job again — after the
 * human PR removed the files a bad version added, or after the cause of a
 * stuck job was fixed. The record must still own the channel's '*' hold.
 */
export function retryRollbackOp(
  s: PublisherState,
  ctx: RuleContext,
  rollbackId: unknown,
): RuleResult {
  const r = typeof rollbackId === "string" ? s.rollbacks[rollbackId] : undefined;
  if (!r) return refuse(404, "unknown_rollback");
  if (!channelAllowed(ctx, r.channel)) return refuse(400, "channel_not_allowed");
  if (r.state !== "held" && r.state !== "stuck") {
    return refuse(409, "rollback_not_held_or_stuck", { state: r.state });
  }
  const hold = s.holds[holdKey(r.channel, ROLLBACK_HOLD)];
  if (!hold || !holdOwnedBy(hold, r)) return refuse(409, "hold_of_another_rollback");
  const running = Object.values(s.rollbacks).find(
    (x) => x.channel === r.channel && rollbackActive(s, x),
  );
  if (running) return refuse(409, "rollback_in_progress", { rollback_id: running.rollback_id });
  if (pointerOf(s, r.channel).version_id !== r.to_version_id) {
    return refuse(409, "pointer_not_on_rollback_target");
  }
  const item = addItem(
    s,
    ctx,
    "rollback",
    r.channel,
    {
      rollback_id: r.rollback_id,
      to_version_id: r.to_version_id,
      bad_version_ids: r.bad_version_ids,
      slug: r.slug,
      // #876 (§12 PR8 (2)): the retried job gates in the ingest form.
      retry: true,
    },
    null,
  );
  const was = r.state;
  r.state = "reverting";
  r.queue_item_id = item.item_id;
  r.retries = (r.retries ?? 0) + 1;
  alert(s, ctx.now, "rollback_retried", r.channel, `${r.rollback_id} (was ${was})`);
  return ok({ rollback_id: r.rollback_id, item_id: item.item_id });
}

/** #802: the '*' hold belongs to `r` (by rollback_id; holds stored before #802 by version). */
function holdOwnedBy(hold: Hold, r: RollbackRecord): boolean {
  return typeof hold.rollback_id === "string"
    ? hold.rollback_id === r.rollback_id
    : hold.version_id === r.to_version_id;
}

function rollbackOf(s: PublisherState, item: QueueItem): RollbackRecord | undefined {
  const id = item.payload.rollback_id;
  return typeof id === "string" ? s.rollbacks[id] : undefined;
}

/** #1067: a prod rollback item whose record still waits on it (its end is told once, by `rollback_stuck`). */
function prodRollbackReverting(s: PublisherState, item: QueueItem): boolean {
  return prodRollbackItem(item) && rollbackOf(s, item)?.state === "reverting";
}

/** `why` (#1067, prod only): what `job_failed` / `code_drift_timeout` say for other jobs. */
function markRollbackStuck(s: PublisherState, item: QueueItem, now: number, why = ""): void {
  const r = rollbackOf(s, item);
  if (r && r.state === "reverting") {
    r.state = "stuck";
    // §7 step 3: stay on Vp, keep the hold (ingest and publish stay stopped), tell the operator.
    alert(
      s,
      now,
      "rollback_stuck",
      r.channel,
      `${r.rollback_id} stays on ${r.to_version_id}${why === "" ? "" : `; ${why}`}`,
    );
  }
}

/**
 * §7 step 2 finished: Vr flipped (`revertVersionId`), or the tip already
 * matched Vp (`null`, #793 L1 (a)). The hold goes; reverted themes requeue.
 */
function finishRollback(
  s: PublisherState,
  ctx: RuleContext,
  item: QueueItem,
  channel: Channel,
  revertVersionId: string | null,
): void {
  const r = rollbackOf(s, item);
  delete s.holds[holdKey(channel, ROLLBACK_HOLD)];
  if (!r) return;
  r.state = "done";
  r.revert_version_id = revertVersionId;
  if (revertVersionId === null) {
    alert(
      s,
      ctx.now,
      "rollback_unchanged",
      channel,
      `${r.rollback_id}: tip already matches ${r.to_version_id}`,
    );
  }
  // S1: themes the reverted ingest/rebuild versions brought in come back
  // through the queue (from the new tip, through the gates); 1/day per slug.
  const slugs = new Set<string>();
  for (const id of r.bad_version_ids) {
    const v = s.versions[id];
    if (!v || (v.kind !== "ingest" && v.kind !== "rebuild")) continue;
    for (const slug of v.themes) if (r.slug === null || r.slug === slug) slugs.add(slug);
  }
  for (const slug of [...slugs].sort()) {
    const key = `${channel}|${slug}|${utcDay(ctx.now)}`;
    const count = s.requeue[key] ?? 0;
    if (count >= PUBLISHER_LIMITS.requeuePerSlugPerDay) {
      alert(s, ctx.now, "requeue_limit", channel, `${slug}: after rollback ${r.rollback_id}`);
      continue;
    }
    s.requeue[key] = count + 1;
    enqueueRebuild(s, ctx, channel, slug, `after rollback ${r.rollback_id}`);
  }
}

/**
 * Operator (#793 L1 (c)): mark a `reverting` rollback `stuck` when its job
 * cannot finish. A running lease is refused (wait for it or let it expire).
 * A job that is still pending (or whose lease expired) would still run, so
 * failing it needs `force: true` (#795); an orphaned record needs none.
 * Vp and the hold stay; clear_rollback_hold next.
 */
export function markRollbackStuckOp(
  s: PublisherState,
  ctx: RuleContext,
  rollbackId: unknown,
  force: unknown = false,
): RuleResult {
  const r = typeof rollbackId === "string" ? s.rollbacks[rollbackId] : undefined;
  if (!r) return refuse(404, "unknown_rollback");
  if (!channelAllowed(ctx, r.channel)) return refuse(400, "channel_not_allowed");
  if (r.state !== "reverting") return refuse(409, "rollback_not_reverting", { state: r.state });
  const item = s.queue[r.queue_item_id];
  if (item && item.state === "leased" && item.lease_until !== null && item.lease_until > ctx.now) {
    return refuse(409, "rollback_running");
  }
  if (item && isOpen(item)) {
    if (force !== true) return refuse(409, "force_required", { item_state: item.state });
    finish(s, item, "failed", "operator marked the rollback stuck", ctx.now);
  }
  r.state = "stuck";
  alert(
    s,
    ctx.now,
    "rollback_stuck",
    r.channel,
    `${r.rollback_id} marked by operator; stays on ${r.to_version_id}`,
  );
  return ok({ state: r.state });
}

export interface ClearRollbackHoldRequest {
  channel: Channel;
  /** The stuck rollback whose hold is cleared (#795). */
  rollback_id: string;
  /**
   * Required to clear (#878 (a)): the ref tip the operator checked serves
   * Vp's bytes (e.g. after a GitHub revert). Optional in the type only so a
   * missing tip gets the specific 409 `reverted_tip_required`.
   */
  reverted_tip?: string;
  /**
   * Optional context only: never sufficient on its own (#878 (a)). `false`
   * together with a `reverted_tip` is refused as contradictory.
   */
  confirm_ref_reverted?: boolean;
}

/**
 * Operator: clear a stuck rollback's hold (§7 step 3) once they have looked.
 * Clearing lets the next ingest rebuild from the ref tip: if the bad commits
 * are still there they are published again. So (#795) the call names the
 * rollback and carries the checked tip (`reverted_tip`), which goes in the
 * alert and must not be a bad version's commit (#802). #878 (a): the tip is
 * required for every stuck rollback; `confirm_ref_reverted` is optional
 * context and on its own is refused (400 `confirmation_required` when false
 * or absent, 409 `reverted_tip_required` when true).
 */
export function clearRollbackHold(
  s: PublisherState,
  ctx: RuleContext,
  req: ClearRollbackHoldRequest,
): RuleResult {
  const channel = req.channel;
  if (!channelAllowed(ctx, channel)) return refuse(400, "channel_not_allowed");
  if (typeof req.rollback_id !== "string" || req.rollback_id === "")
    return refuse(400, "rollback_id_required");
  const tip = req.reverted_tip;
  if (tip !== undefined && (typeof tip !== "string" || !SHA1_RE.test(tip)))
    return refuse(400, "bad_reverted_tip");
  const confirmed = req.confirm_ref_reverted;
  if (confirmed !== undefined && typeof confirmed !== "boolean")
    return refuse(400, "bad_confirm_ref_reverted");
  // #802: a checked tip together with "not reverted" contradicts itself.
  if (tip !== undefined && confirmed === false) return refuse(400, "contradictory_confirmation");
  if (tip === undefined && confirmed !== true) return refuse(400, "confirmation_required");
  // #878 (b): the hold is already cleared but no build from the checked tip
  // has flipped yet (develop moved on): the operator re-checks the current
  // tip and binds it instead.
  if (!rollbackHeld(s, channel)) {
    const pending = pendingTipBinding(s, channel);
    if (pending === null || pending.rollback_id !== req.rollback_id)
      return refuse(409, "no_rollback_hold");
    if (tip === undefined) return refuse(409, "reverted_tip_required", { rebind: true });
    const bound = s.rollbacks[pending.rollback_id];
    // Fail closed: without the record its bad commits cannot be checked.
    if (!bound) return refuse(409, "unknown_rollback");
    if (badCommitsOfChannel(s, channel).has(tip)) return refuse(409, "reverted_tip_is_bad_commit");
    const was = pending.tip;
    s.reverted_tips[channel] = { rollback_id: pending.rollback_id, tip, since: ctx.now };
    alert(
      s,
      ctx.now,
      "reverted_tip_rebound",
      channel,
      `operator ${pending.rollback_id} reverted_tip=${tip} (was ${was})`,
    );
    return ok({ rollback_id: pending.rollback_id, reverted_tip: tip, rebound: true });
  }
  if (activeLease(s, ctx.now)?.kind === "rollback") return refuse(409, "rollback_running");
  const pending = Object.values(s.rollbacks).find(
    (r) => r.channel === channel && rollbackActive(s, r),
  );
  // The rollback job still has to run: clearing now would let ingests rebuild the bad tip first.
  if (pending) return refuse(409, "rollback_pending", { rollback_id: pending.rollback_id });
  const r = s.rollbacks[req.rollback_id];
  if (!r) return refuse(404, "unknown_rollback");
  if (r.channel !== channel) return refuse(409, "rollback_on_another_channel");
  // #802: a held rollback waits on files a bad version added; only its
  // retry_rollback job can see the tip equal Vp there (no blind clear).
  if (r.state === "held") {
    return refuse(409, "rollback_held_use_retry", { held_slugs: r.held_slugs ?? [] });
  }
  if (r.state !== "stuck") return refuse(409, "rollback_not_stuck", { state: r.state });
  // #805/#878 (a): cleared only against a checked tip, never a bare
  // confirmation. A rollback that ended stuck without ever planning
  // (done(failed), lease exhaustion, operator mark, orphan reconcile) has
  // empty held_slugs although a bad version may have ADDED files; the next
  // ingest rebuilds from the tip and would serve them again. Every bad
  // version is a publish/ingest/rebuild that can add files, so always.
  // #878 (b): the clear is bound to the next build's tip (`reverted_tips`).
  if (tip === undefined) {
    return refuse(409, "reverted_tip_required", { held_slugs: r.held_slugs ?? [] });
  }
  const hold = s.holds[holdKey(channel, ROLLBACK_HOLD)]!;
  if (!holdOwnedBy(hold, r)) {
    return refuse(409, "hold_of_another_rollback", {
      hold_rollback_id: hold.rollback_id ?? null,
      hold_version_id: hold.version_id,
    });
  }
  // #802: the "checked" tip cannot be a commit that carries a bad version's bytes.
  // #886 re-review: every kept rollback record of the channel, not only `r`.
  if (badCommitsOfChannel(s, channel).has(tip)) {
    return refuse(409, "reverted_tip_is_bad_commit");
  }
  delete s.holds[holdKey(channel, ROLLBACK_HOLD)];
  // #878 (b): the next build of the channel must be from this tip (one
  // binding per channel: it replaces an earlier clear's; same rule, so one
  // storage transaction with the hold's removal).
  s.reverted_tips[channel] = { rollback_id: r.rollback_id, tip, since: ctx.now };
  alert(
    s,
    ctx.now,
    "rollback_hold_cleared",
    channel,
    `operator ${r.rollback_id} reverted_tip=${tip} (bound to the next build)`,
  );
  return ok({ rollback_id: r.rollback_id, reverted_tip: tip });
}

/**
 * #802: commits that carry a rolled-back version's bytes: each bad
 * version's Publisher commit and data commit (and, #886 M1, the tip a bad
 * non-publish version was built from), its ledger commits, and the
 * never-flipped partial reverts of a held outcome (they still carry the
 * held themes).
 */
function badCommitsOf(s: PublisherState, r: RollbackRecord): Set<string> {
  const ids = new Set([...r.bad_version_ids, ...(r.partial_version_ids ?? [])]);
  const out = new Set<string>();
  for (const id of ids) {
    const v = s.versions[id];
    if (!v) continue;
    if (v.publisher_commit) out.add(v.publisher_commit);
    if (r.bad_version_ids.includes(id)) {
      out.add(v.data_commit);
      // #886 review M1: a bad ingest/rebuild/handback served T's bytes, so T
      // itself carries them (on shadow T is a develop commit, not data_commit).
      // A bad publish's T does not: its bad bytes are the candidate overlay.
      if (v.kind !== "publish") out.add(v.base_tip);
    }
  }
  for (const e of Object.values(s.ledger)) if (ids.has(e.version_id)) out.add(e.commit_sha);
  return out;
}

/**
 * #886 re-review (defence in depth): the bad commits of every kept rollback
 * record on the channel. A tip one rollback named bad is never a valid
 * reverted tip for another rollback's clear or re-bind.
 */
function badCommitsOfChannel(s: PublisherState, channel: Channel): Set<string> {
  const out = new Set<string>();
  for (const r of Object.values(s.rollbacks)) {
    if (r.channel !== channel) continue;
    for (const sha of badCommitsOf(s, r)) out.add(sha);
  }
  return out;
}

// ---------------------------------------------------------- served helpers

/** Theme slugs of changed served paths (aggregates excluded). */
export function themesOfPaths(paths: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    if (!isServedRepoPath(p)) continue;
    const slug = servedThemeSlug(p);
    if (slug !== null) out.add(slug);
  }
  return [...out].sort();
}

// ---------------------------------------- #999 stage-3 rollback job + drill

/** #999: the version fields the stage-3 rollback job plans the revert from. */
export interface RollbackJobVersionRow {
  version_id: string;
  kind: JobKind;
  state: VersionState;
  manifest_key: string | null;
  publisher_commit: string | null;
  base_tip: string;
  flip_seq: number | null;
}

function rollbackJobRow(v: VersionRow): RollbackJobVersionRow {
  return {
    version_id: v.version_id,
    kind: v.kind,
    state: v.state,
    manifest_key: v.manifest_key,
    publisher_commit: v.publisher_commit,
    base_tip: v.base_tip,
    flip_seq: v.flip_seq,
  };
}

/**
 * #999: the stage-3 rollback job runs on the shadow channel only (prod stays
 * closed). #1001 3: pinned by a contract test — moving it to prod needs the
 * stage-4 work of D-57-21 (Container aggregates are not trusted for prod) and
 * D-57-22 (a Container verdict is bound to the DO cursor and T) first.
 */
export const ROLLBACK_JOB_CHANNEL: Channel = "shadow";
/** #999: at most this many extra version rows per `rollback_plan_input` call. */
export const ROLLBACK_PLAN_MAX_VERSIONS = 64;

/**
 * #999 (internal, read-only): before the stage-3 rollback job claims
 * anything, is the named rollback one it may run — on shadow, still
 * `reverting`, its own item pending (not leased by another call)? The
 * answer also carries the DO's shadow cursor, which the job binds the
 * ingest-form verdict to before the claim. Refusals write nothing.
 */
export function rollbackRunPrecheck(
  s: PublisherState,
  ctx: RuleContext,
  req: { rollback_id?: unknown },
): RuleResult {
  const id = req.rollback_id;
  if (typeof id !== "string" || id.length === 0 || id.length > 64)
    return refuse(400, "bad_rollback_id");
  const r = s.rollbacks[id];
  if (!r) return refuse(404, "unknown_rollback");
  if (r.channel !== ROLLBACK_JOB_CHANNEL) return refuse(409, "rollback_job_shadow_only");
  if (r.state !== "reverting") return refuse(409, "rollback_not_reverting", { state: r.state });
  const item = s.queue[r.queue_item_id];
  if (!item || item.kind !== "rollback" || rollbackOf(s, item) !== r)
    return refuse(409, "rollback_item_missing");
  if (item.state === "leased" && item.lease_until !== null && item.lease_until > ctx.now)
    return refuse(409, "rollback_running");
  if (item.state !== "pending" && item.state !== "leased")
    return refuse(409, "rollback_item_missing", { item_state: item.state });
  return ok({
    rollback_id: r.rollback_id,
    to_version_id: r.to_version_id,
    item_id: item.item_id,
    attempts: item.attempts,
    retry: item.payload.retry === true,
    cursor: s.cursor[r.channel] ?? null,
  });
}

/**
 * #999 (internal, read-only, lease-bound): what the leased stage-3 rollback
 * job needs to plan the revert (design 57 §7 step 2): the record, Vp's row,
 * the bad versions' rows in the record's (flip) order, and — for the bad
 * versions' parents named by their manifests — the rows asked for in
 * `version_ids` (same channel only; null when unknown).
 */
export function rollbackPlanInput(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: { version_ids?: unknown },
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  if (item.kind !== "rollback") return refuse(409, "not_a_rollback_job");
  if (item.channel !== ROLLBACK_JOB_CHANNEL) return refuse(409, "rollback_job_shadow_only");
  const r = rollbackOf(s, item);
  if (!r || r.state !== "reverting" || r.queue_item_id !== item.item_id)
    return refuse(409, "rollback_not_reverting", { state: r?.state ?? null });
  if (pointerOf(s, item.channel).version_id !== r.to_version_id) {
    return refuse(409, "pointer_not_on_rollback_target", {
      pointer_version_id: pointerOf(s, item.channel).version_id,
    });
  }
  const raw = req.version_ids ?? [];
  if (
    !Array.isArray(raw) ||
    raw.length > ROLLBACK_PLAN_MAX_VERSIONS ||
    !raw.every((x) => typeof x === "string" && VERSION_ID_RE.test(x))
  )
    return refuse(400, "bad_version_ids");
  const rowOf = (id: string): RollbackJobVersionRow | null => {
    const v = s.versions[id];
    return v && v.channel === item.channel ? rollbackJobRow(v) : null;
  };
  return ok({
    rollback: {
      rollback_id: r.rollback_id,
      to_version_id: r.to_version_id,
      bad_version_ids: [...r.bad_version_ids],
      slug: r.slug,
      retry: item.payload.retry === true,
    },
    target: rowOf(r.to_version_id),
    bad: r.bad_version_ids.map((id) => ({ version_id: id, row: rowOf(id) })),
    versions: Object.fromEntries((raw as string[]).map((id) => [id, rowOf(id)])),
  });
}

/**
 * #999 (D-57-26 ★a, stage-3 acceptance A3): the shadow-only drill "commit
 * succeeded, flip failed". Internal op, called only by the theme-build
 * shadow job (`shadow-build.ts`) when the operator asked for
 * `drill: "skip_flip"` behind PUBLISHER_TOKEN. The leased theme-build item's
 * own version is committed on cf/shadow (ref updated, `committed`); instead
 * of the flip the item ends `failed` — exactly the state a job that died
 * between `ref_updated` and `flip` leaves after its lease. Nothing is
 * flipped here: the §4.3 repair alarm must flip the version (5–10 min), and
 * §4.4 then marks the request published again (`request_published_after_failure`).
 * A visible `drill_skip_flip` alert names the version. Refused off shadow,
 * for any other job kind (a rollback or Container ingest version is never
 * repaired: conditions 5 and 7), and for a version that is not committed.
 */
export function drillSkipFlip(
  s: PublisherState,
  ctx: RuleContext,
  leaseId: unknown,
  req: { version_id?: unknown },
): RuleResult {
  const item = leasedItem(s, leaseId, ctx.now);
  if (!item) return staleLease();
  if (item.channel !== "shadow") return refuse(409, "drill_shadow_only");
  if (item.kind !== "publish" || !containerVerdictJob(item))
    return refuse(409, "drill_theme_build_only");
  const v = ownVersion(s, item, req.version_id);
  if (isResult(v)) return v;
  if (v.channel !== "shadow") return refuse(409, "drill_shadow_only");
  if (v.state !== "committed" || v.publisher_commit === null || v.flipped_at !== null)
    return refuse(409, "drill_not_committed", { state: v.state });
  alert(
    s,
    ctx.now,
    "drill_skip_flip",
    "shadow",
    `${item.request_id ?? item.item_id}: ${v.version_id} committed as ${v.publisher_commit}; ` +
      "flip skipped on purpose (drill) — the repair alarm should flip it within 5–10 min",
  );
  finish(s, item, "failed", "drill: skip_flip", ctx.now);
  setRequestStatus(s, item.request_id, "failed", ctx.now);
  return ok({
    version_id: v.version_id,
    commit_sha: v.publisher_commit,
    committed_at: v.committed_at,
    repair_after: (v.committed_at ?? ctx.now) + PUBLISHER_LIMITS.repairGraceMs,
  });
}

// ------------------------------------------------- #1067 prod rollback (D-57-38)

/**
 * #1067 (D-57-38 ★, design 57 §19.7.8): what makes a prod rollback's Vr
 * acceptable. A rollback makes no new data, so there is nothing to gate:
 * Vr must serve EXACTLY the served bytes of a prod version that prod already
 * published (its pointer was on it), named by the digest the DO itself
 * pinned when that version passed its own rules (`gate.files_sha256`, which
 * `prepare_commit` matched against its manifest). The job re-reads that
 * version's manifest and objects from the prod bucket and re-hashes them;
 * the DO compares Vr's manifest with the pin at `prepare_commit`. No
 * Container's word, and the aggregates come with the bytes (D-57-21: they
 * are the published version's, checked when it was published).
 */
export const PROD_ROLLBACK_EVIDENCE_SCHEMA = "prod-rollback-evidence/v1";

export interface ProdRollbackEvidence {
  schema: typeof PROD_ROLLBACK_EVIDENCE_SCHEMA;
  rollback_id: string;
  /** The published prod version Vr returns to (= the rollback record's). */
  to_version_id: string;
  /** Its manifest in the prod bucket (= its DO row's `manifest_key`). */
  to_manifest_key: string;
  /** Its DO-pinned served-files digest (= `publishedFilesDigest` of its row). */
  to_files_sha256: string;
  /** T: develop's tip Vr is built on (one parent, a fast-forward). */
  base_tip: string;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function parseProdRollbackEvidence(raw: unknown): ProdRollbackEvidence | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const keys = Object.keys(r).sort().join(",");
  if (keys !== "base_tip,rollback_id,schema,to_files_sha256,to_manifest_key,to_version_id")
    return null;
  if (r.schema !== PROD_ROLLBACK_EVIDENCE_SCHEMA) return null;
  if (typeof r.rollback_id !== "string" || r.rollback_id.length === 0 || r.rollback_id.length > 64)
    return null;
  if (typeof r.to_version_id !== "string" || !VERSION_ID_RE.test(r.to_version_id)) return null;
  if (typeof r.to_manifest_key !== "string" || !r.to_manifest_key.startsWith("releases/prod/"))
    return null;
  if (typeof r.to_files_sha256 !== "string" || !SHA256_HEX_RE.test(r.to_files_sha256)) return null;
  if (typeof r.base_tip !== "string" || !SHA1_RE.test(r.base_tip)) return null;
  return {
    schema: PROD_ROLLBACK_EVIDENCE_SCHEMA,
    rollback_id: r.rollback_id,
    to_version_id: r.to_version_id,
    to_manifest_key: r.to_manifest_key,
    to_files_sha256: r.to_files_sha256,
    base_tip: r.base_tip,
  };
}

/** #1067: a rollback item off shadow (its Vr is judged by the evidence). */
export function prodRollbackItem(item: Pick<QueueItem, "kind" | "channel">): boolean {
  return item.kind === "rollback" && item.channel !== "shadow";
}

/**
 * #1067 (D-57-38 ★): the served-files digest a PUBLISHED version of a
 * channel stands for — null unless prod served it (`flipped_at`) from a
 * recorded manifest, with a digest the DO pinned: a passed gate's
 * `files_sha256` (a publish), or the evidence of a Vr (a rollback, which
 * serves the bytes of the version it returned to).
 */
export function publishedFilesDigest(v: VersionRow): string | null {
  if (v.flipped_at === null || v.manifest_key === null) return null;
  if (v.kind === "rollback") return v.rollback_evidence?.to_files_sha256 ?? null;
  const g = v.gate ?? null;
  if (g === null || !g.passed || typeof g.files_sha256 !== "string") return null;
  return g.files_sha256;
}

/** #1067 (D-57-38 ★): the DO's check of the evidence against its own records. */
export function prodRollbackEvidenceProblem(
  s: PublisherState,
  item: QueueItem,
  ev: ProdRollbackEvidence,
  baseTip: string,
): string | null {
  const r = rollbackOf(s, item);
  if (
    !r ||
    r.state !== "reverting" ||
    r.queue_item_id !== item.item_id ||
    r.channel !== item.channel
  )
    return "rollback_not_reverting";
  if (ev.rollback_id !== r.rollback_id || ev.to_version_id !== r.to_version_id)
    return "rollback_evidence_other_rollback";
  if (ev.base_tip !== baseTip) return "rollback_evidence_tip_mismatch";
  const t = s.versions[r.to_version_id];
  if (!t || t.channel !== item.channel) return "rollback_target_missing";
  const pinned = publishedFilesDigest(t);
  if (pinned === null) return "rollback_target_not_published";
  if (t.manifest_key !== ev.to_manifest_key) return "rollback_evidence_manifest_mismatch";
  if (pinned !== ev.to_files_sha256) return "rollback_evidence_digest_mismatch";
  return null;
}

/** #1067: one version row as the prod rollback job reads it (no proofs, no lease ids). */
function prodRollbackRow(v: VersionRow | undefined) {
  if (!v) return null;
  return {
    version_id: v.version_id,
    kind: v.kind,
    state: v.state,
    themes: [...v.themes],
    base_tip: v.base_tip,
    publisher_commit: v.publisher_commit,
    manifest_key: v.manifest_key,
    flipped_at: v.flipped_at,
    published_files_sha256: publishedFilesDigest(v),
  };
}

/**
 * #1067: the prod rollback job's read of the DO (internal op
 * `prod_rollback_inspect`, writes nothing — the dry run uses it alone).
 * With `lease_id`: the job's own leased item (after the claim) — refuses a
 * stale lease or another item. Refusals: the channel is closed
 * (`channel_not_allowed`, today always: STAGE3_CHANNELS, #1082 too), not a prod
 * record, not reverting, the item gone, another lease runs it.
 */
export function prodRollbackInspect(
  s: PublisherState,
  ctx: RuleContext,
  req: { rollback_id?: unknown; lease_id?: unknown },
): RuleResult {
  const id = req.rollback_id;
  if (typeof id !== "string" || id.length === 0 || id.length > 64)
    return refuse(400, "bad_rollback_id");
  const channels = ctx.channels ?? ["shadow"];
  if (!channels.includes("prod")) return refuse(409, "channel_not_allowed", { channel: "prod" });
  const r = s.rollbacks[id];
  if (!r) return refuse(404, "unknown_rollback");
  if (r.channel !== "prod") return refuse(409, "rollback_not_prod");
  if (r.state !== "reverting") return refuse(409, "rollback_not_reverting", { state: r.state });
  const item = s.queue[r.queue_item_id];
  if (!item || item.kind !== "rollback" || rollbackOf(s, item) !== r)
    return refuse(409, "rollback_item_missing");
  if (req.lease_id !== undefined) {
    const leased = leasedItem(s, req.lease_id, ctx.now);
    if (!leased) return staleLease();
    if (leased.item_id !== item.item_id) return refuse(409, "not_this_rollback");
  } else if (item.state === "leased" && item.lease_until !== null && item.lease_until > ctx.now) {
    return refuse(409, "rollback_running");
  } else if (item.state !== "pending" && item.state !== "leased") {
    return refuse(409, "rollback_item_missing", { item_state: item.state });
  }
  return ok({
    rollback: {
      rollback_id: r.rollback_id,
      to_version_id: r.to_version_id,
      bad_version_ids: [...r.bad_version_ids],
      slug: r.slug,
      retry: item.payload.retry === true,
    },
    item_id: item.item_id,
    attempts: item.attempts,
    own_versions: ownReverts(s, r).map((v) => prodRollbackRow(v)),
    ...prodRollbackView(s, r.to_version_id, r.bad_version_ids, r.kept_version_ids ?? []),
  });
}

function prodRollbackView(
  s: PublisherState,
  to: string,
  bad: readonly string[],
  kept: readonly string[],
): Record<string, unknown> {
  const rows = (ids: readonly string[]) =>
    ids.map((v) => ({ version_id: v, row: prodRollbackRow(s.versions[v]) }));
  return {
    target: prodRollbackRow(s.versions[to]),
    bad: rows(bad),
    kept: rows(kept),
    pointer_version_id: s.pointer.prod?.version_id ?? null,
    cursor: s.cursor.prod ?? null,
    hold: rollbackHeld(s, "prod"),
  };
}

/**
 * #1067 (the #1069 review): the same read BEFORE a rollback starts, named by
 * `to_version_id` (with `bad_version_ids` / `slug` as `rollback` takes them)
 * — `rollback` moves the readers and stops publishing at once, so the plan
 * must be readable first. Refuses exactly what `rollback` would refuse
 * (`rollbackChoice`) and writes nothing.
 */
export function prodRollbackPreview(
  s: PublisherState,
  ctx: RuleContext,
  raw: Record<string, unknown>,
  manifest: ManifestCheck,
): RuleResult {
  if (!channelAllowed(ctx, "prod")) return refuse(409, "channel_not_allowed", { channel: "prod" });
  const req = { ...raw, channel: "prod" } as unknown as RollbackRequest;
  const bad400 = rollbackRequestProblem(req);
  if (bad400) return refuse(400, bad400);
  // Read-only: `pointerOf` below would create a missing row.
  if (!s.pointer.prod) return refuse(409, "no_pointer");
  const chosen = rollbackChoice(s, req, manifest);
  if ("refusal" in chosen) return chosen.refusal;
  return ok({
    rollback: {
      rollback_id: null,
      to_version_id: chosen.target.version_id,
      bad_version_ids: chosen.bad,
      slug: req.slug ?? null,
      retry: false,
    },
    item_id: null,
    own_versions: [],
    ...prodRollbackView(s, chosen.target.version_id, chosen.bad, chosen.kept),
  });
}

/** #1067: the Vrs a prod rollback record's jobs registered (a `retry_rollback` has a new item). */
function ownReverts(s: PublisherState, r: RollbackRecord): VersionRow[] {
  return Object.values(s.versions).filter(
    (v) =>
      v.channel === r.channel &&
      v.kind === "rollback" &&
      (v.queue_item_id === r.queue_item_id || v.rollback_evidence?.rollback_id === r.rollback_id),
  );
}

/**
 * #1067 (the #1069 review M4): the record's Vr that landed on develop without
 * its flip: superseded now (never flipped, never repaired); its id, or null
 * when no Vr landed.
 */
function closeOwnRevert(s: PublisherState, r: RollbackRecord): string | null {
  let landed: { id: string; seq: number } | null = null;
  for (const v of ownReverts(s, r)) {
    if (v.state === "committed") v.state = "superseded";
    const e = v.publisher_commit === null ? undefined : s.ledger[v.publisher_commit];
    if (v.state !== "superseded" || e?.state !== "on_ref") continue;
    if (landed === null || e.seq > landed.seq) landed = { id: v.version_id, seq: e.seq };
  }
  return landed?.id ?? null;
}
