// #1108 (design 57 §19.9.2, §19.9.4, §19.9.8): the ledger of theme requests
// built on the Cloudflare route, the breaker that stops the route, and its
// caps. Pure rules over a transactional key/value store; production runs them
// inside the QuotaCounter Durable Object (src/durable/quota-object.ts).
//
// The ledger saves double work and tells the visitor where a request is. It is
// NOT what keeps a theme from being published twice: that is the develop tip.
//
// Keys
//   inflight:<slug>      one row per theme (shared with src/lib/inflight.ts)
//   request:<id>         -> slug, written and removed with its row
//   route:breaker        open / closed, `seq`, `alerted_seq`, the last 20 events
//   route:usage          Cloudflare requests today / this month (UTC)
//   route:outcomes       hand-offs in a row, the last 50 runs that started A
//   route:closures       the last 20 rows closed by hand
//
// States (`stateOf`) and every allowed move (`TRANSITIONS`)
//
//   from             to
//   (no live row)    accepted | a GitHub row of today's shape        `take`
//   accepted         building, committed*, github:pending, alias, suppressed
//   building         verified, committed*, github:pending, alias, suppressed
//   verified         applying, committed*, github:pending, alias, suppressed
//   applying         committed, github:pending†, alias†, suppressed†
//   committed        visible
//   github:pending   github:sent, committed*, alias, suppressed, failed
//   github:sent      visible, committed*, alias, suppressed, failed
//   any open + stuck closed                                (operator only)
//
//   *  another job published the theme first: it is on the develop tip, so the
//      request goes on to "wait until the site shows it".
//   †  only with `publisher`: what `prod_publish_inspect` said (§19.9.4 (ii)).
//
//   `github:sent` moves on when the patrol has seen the GitHub run end: the theme
//   is on the site, only on develop, there under another name, or nowhere.
//
//   Open (no expiry): accepted … committed, github:pending. Everything else
//   expires after INFLIGHT_TTL_MS; `failed` and `closed` free the slug at once.
//   `stuck` is a mark on an open row, not a state: the row can still move on,
//   and moving on clears the mark. A Cloudflare failure never ends in `failed`
//   directly; it is handed to GitHub first, so no request is lost.
//
// Every write names what it saw (request_id + state + epoch) and changes
// nothing when that is no longer true. A takeover raises the epoch, so a
// Workflow that was terminated cannot refresh or move a row it lost, even in
// the same state. Repeating a write that already took effect answers
// `changed: false`. On that answer a caller starts nothing that is not
// idempotent (no second GitHub dispatch); the start of the Container pair names
// its request and is repeated, because the first one may never have happened.
//
// Alerts: `breaker_opened: true` is said once and can be lost with its answer,
// so nobody may rely on it. `alert_due` (in `breaker` and `state`) stays true
// until `breaker_alerted` records that an alert for that `seq` went out.

import {
  type CloudflareOpenPhase,
  dropIndex,
  INFLIGHT_KEY_PREFIX,
  INFLIGHT_TTL_MS,
  isOpenRow,
  liveRow,
  type OpenRow,
  REQUEST_INDEX_PREFIX,
} from "./inflight.js";
import { isRequestId } from "./request-id.js";
import { themeSlug } from "./slug.js";
import { GITHUB_ROUTE, isSlug, parseThemeRoute } from "./theme-route.js";

export interface LedgerTxn {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  list<T = unknown>(options: { prefix: string }): Promise<Map<string, T>>;
}

export interface LedgerStorage extends LedgerTxn {
  /** All of `fn`'s writes, or none when it throws. */
  transaction<T>(fn: (txn: LedgerTxn) => Promise<T>): Promise<T>;
}

/** D-57-52: above either cap a request goes to GitHub; it is never refused.
 * #1184: 100 -> 10 a month (owner, 2027-01-02), to stay near the plan's included usage. */
export const ROUTE_CAP_PER_DAY = 10;
export const ROUTE_CAP_PER_MONTH = 10;
/** §19.9.8: this many counted hand-offs in a row open the breaker. */
export const HANDOFFS_IN_A_ROW_LIMIT = 3;
/** §19.9.5: the line for building D-57-39 c. Reported, opens nothing. */
export const NOT_FAST_FORWARD_WINDOW = 50;
export const NOT_FAST_FORWARD_LINE = 13;
/** The publish job refuses a version 30 minutes after A's start. A release later
 * than this would be too late for it: the Workflow has to see it and prove the version. */
export const RELEASE_LIMIT_MS = 28 * 60 * 1000;
/** §19.9.3: only a row silent for this long may be taken over. */
export const HEARTBEAT_STALE_MS = 10 * 60 * 1000;

const BREAKER_KEY = "route:breaker";
const USAGE_KEY = "route:usage";
const OUTCOMES_KEY = "route:outcomes";
const CLOSURES_KEY = "route:closures";
const LOG_LENGTH = 20;
const CLOSED_NOTICE_MS = 60 * 60 * 1000;
/** Causes `trip` remembers: more than can be open at one time. */
const TRIPS_KEPT = 50;

/** Why a request was handed to GitHub. `false`: a concurrent request, a cap,
 * a stale image or an already open breaker says nothing about the route's
 * health, so it neither raises nor resets the count in a row. */
const HANDOFF_COUNTS = {
  breaker_open: false,
  slot_busy: false,
  image_stale: false,
  code_drift: false,
  publisher_off: true,
  publisher_busy: true,
  preflight_failed: true,
  workflow_not_created: true,
  start_failed: true,
  a_failed: true,
  v_failed: true,
  timed_out: true,
  gate_not_pass: true,
  check_failed: true,
  hold_expired: true,
  not_fast_forward: true,
  publish_failed: true,
  workflow_lost: true,
} as const;
export type HandoffReason = keyof typeof HANDOFF_COUNTS;

/** What the callers may open the breaker for besides a stuck row (§19.9.8).
 * Only through `trip`, which can be repeated at every look: `stuck` refuses
 * them, because on a row that is already marked it opens nothing. */
export const TRIP_REASONS = [
  "pages_failed_twice",
  "tests_failed_after_publish",
  "prod_commit_unresolved",
  "prod_commit_superseded",
  // The publish job refused the proof itself: told at once, not after three.
  "publish_proof_refused",
] as const;

export type RowState =
  | CloudflareOpenPhase
  | "github:pending"
  | "github:sent"
  | "visible"
  | "alias"
  | "suppressed"
  | "failed"
  | "closed";

export const TRANSITIONS: Record<RowState, readonly RowState[]> = {
  accepted: ["building", "committed", "github:pending", "alias", "suppressed"],
  building: ["verified", "committed", "github:pending", "alias", "suppressed"],
  verified: ["applying", "committed", "github:pending", "alias", "suppressed"],
  applying: ["committed", "github:pending", "alias", "suppressed"],
  committed: ["visible"],
  "github:pending": ["github:sent", "committed", "alias", "suppressed", "failed"],
  "github:sent": ["visible", "committed", "alias", "suppressed", "failed"],
  visible: [],
  alias: [],
  suppressed: [],
  failed: [],
  closed: [],
};

const GITHUB_REQUEST = "github";

/** What was started for a row (`mark`), written before the start: `pages.yml`
 * while it is committed, the theme build (`dispatch`) while it is pending. */
const OPEN_MARKS = ["pages_start", "pages_rerun", "dispatch"] as const;
/** The work after the theme is on the site: the follow-up build (before its start);
 * all of it started, or told as missing; the tests' result seen, or told as unknown. */
const VISIBLE_MARKS = ["rebuild", "after", "tests"] as const;
export const ROW_MARKS = [...OPEN_MARKS, ...VISIBLE_MARKS] as const;
export type RowMark = (typeof ROW_MARKS)[number];

/** A row the route ledger wrote; `theme` goes when the row ends. */
interface RouteRow extends Omit<OpenRow, "phase" | "dispatch" | "theme"> {
  phase: CloudflareOpenPhase | "github" | "visible" | "alias" | "suppressed" | "failed" | "closed";
  dispatch?: "pending" | "sent";
  theme?: string;
  expiresAt?: number;
  t?: string;
  tree?: string;
  version_id?: string;
  /** V's release in the shadow bucket: the patrol publishes from the row alone. */
  manifest_key?: string;
  /** A's start: the version can not be published 30 minutes after it. */
  started_at?: number;
  /** The full test run a held canary was released with (`release`). */
  released?: { at: number; run_id: number };
  /** When the row came into its state (`heartbeat_at` moves at every look). */
  moved_at?: number;
  marks?: Partial<Record<RowMark, number>>;
  commit?: string;
  published_by?: "self" | "other";
  alias_of?: string;
  handoff?: { from: RowState; reason: HandoffReason; detail?: string; publisher?: string };
  run_id?: number;
  failure?: string;
}

/** The state of a row, or `github` for a row without `route` (today's shape). */
function stateOf(row: unknown): RowState | typeof GITHUB_REQUEST | null {
  if (typeof row !== "object" || row === null) return null;
  const { route, phase, dispatch } = row as Partial<RouteRow>;
  if (route === undefined) return GITHUB_REQUEST;
  const state = phase === "github" ? `github:${dispatch}` : phase;
  return Object.hasOwn(TRANSITIONS, String(state)) ? (state as RowState) : null;
}

export interface BreakerEvent {
  at: number;
  state: "open" | "closed";
  by: "auto" | "operator";
  reason: string;
  request_id?: string;
}

interface Breaker {
  state: "open" | "closed";
  /** Raised by every event: closing names the seq the operator has read. */
  seq: number;
  reason: string | null;
  opened_at: number | null;
  /** The newest `seq` an alert went out for; absent = none yet. */
  alerted_seq?: number;
  /** What `trip` was already told, newest last. Kept when the
   * operator closes: a cause he has seen does not open it again. */
  trips?: string[];
  events: BreakerEvent[];
}

interface Usage {
  day: string;
  day_count: number;
  month: string;
  month_count: number;
}

interface Outcomes {
  in_a_row: number;
  /** Oldest first: 1 = handed over for `not_fast_forward`. */
  window: number[];
}

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

function readBreaker(raw: unknown): Breaker {
  if (raw === undefined) {
    return { state: "closed", seq: 0, reason: null, opened_at: null, events: [] };
  }
  const b = raw as Partial<Breaker> | null;
  if (
    b &&
    (b.state === "open" || b.state === "closed") &&
    isCount(b.seq) &&
    Array.isArray(b.events)
  ) {
    return b as Breaker;
  }
  // In doubt, GitHub: only the operator's close repairs it.
  return { state: "open", seq: 0, reason: "unreadable", opened_at: null, events: [] };
}

const isTripReason = (value: unknown): value is (typeof TRIP_REASONS)[number] =>
  (TRIP_REASONS as readonly unknown[]).includes(value);

/** Unreadable = nothing remembered: one alert too many, never one too few. */
function readTrips(raw: unknown): string[] {
  const { trips } = readBreaker(raw);
  return Array.isArray(trips) ? trips : [];
}

/** §19.9.8: every opening, and every further reason while open, is told. */
function alertDue(breaker: Breaker): boolean {
  const { state, seq, alerted_seq: alerted } = breaker;
  return state === "open" && !(isCount(alerted) && alerted >= seq);
}

/** An opening was told and the operator has just closed it: that is told too,
 * once. Not later than an hour, so that an old closing never comes up again. */
function closedDue({ state, seq, alerted_seq: alerted, events }: Breaker, nowMs: number): boolean {
  const last = events.at(-1);
  return (
    state === "closed" &&
    isCount(alerted) &&
    alerted < seq &&
    last?.state === "closed" &&
    nowMs - last.at < CLOSED_NOTICE_MS
  );
}

function readUsage(raw: unknown, nowMs: number): Usage {
  const iso = new Date(nowMs).toISOString();
  const day = iso.slice(0, 10);
  const month = iso.slice(0, 7);
  if (raw === undefined) return { day, day_count: 0, month, month_count: 0 };
  const u = raw as Partial<Usage> | null;
  if (
    !u ||
    typeof u.day !== "string" ||
    typeof u.month !== "string" ||
    !isCount(u.day_count) ||
    !isCount(u.month_count)
  ) {
    // In doubt, GitHub: counted as full until the month ends.
    return { day, day_count: ROUTE_CAP_PER_DAY, month, month_count: ROUTE_CAP_PER_MONTH };
  }
  return {
    day,
    day_count: u.day === day ? u.day_count : 0,
    month,
    month_count: u.month === month ? u.month_count : 0,
  };
}

function readOutcomes(raw: unknown): Outcomes {
  if (raw === undefined) return { in_a_row: 0, window: [] };
  const o = raw as Partial<Outcomes> | null;
  if (o && isCount(o.in_a_row) && Array.isArray(o.window)) return o as Outcomes;
  // In doubt, the next counted hand-off opens the breaker.
  return { in_a_row: HANDOFFS_IN_A_ROW_LIMIT - 1, window: [] };
}

/** A log only: an unreadable one starts again and never keeps a row from closing. */
const readClosures = (raw: unknown): unknown[] => (Array.isArray(raw) ? raw : []);

export interface RouteReply {
  status: number;
  body: Record<string, unknown>;
}

const ok = (body: Record<string, unknown> = {}): RouteReply => ({
  status: 200,
  body: { ok: true, ...body },
});
const refuse = (status: number, error: string, body: Record<string, unknown> = {}): RouteReply => ({
  status,
  body: { ok: false, error, ...body },
});

const CODE_RE = /^[a-z0-9_]{1,64}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const VERSION_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MANIFEST_KEY_RE = /^releases\/shadow\/[A-Za-z0-9._-]{1,128}$/;
const isCode = (value: unknown): value is string =>
  typeof value === "string" && CODE_RE.test(value);

/** An operator's reason: one non-empty line, kept in the ledger only. */
function reasonText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length >= 1 && text.length <= 200 && !/\p{Cc}/u.test(text) ? text : null;
}

type Fields = Record<string, unknown>;

/** What a move records on the row, or null when the request is malformed. */
function moveFields(from: RowState, to: RowState, b: Fields): Partial<RouteRow> | null {
  const optional = (value: unknown, valid: boolean) => value === undefined || valid;
  // §19.9.4 (ii): out of `applying` only after the Publisher was asked.
  const publisher = b.publisher;
  const leavesPublish = from === "applying" && to !== "committed";
  if (leavesPublish ? publisher !== "failed" && publisher !== "no_row" : publisher !== undefined) {
    return null;
  }
  switch (to) {
    case "building":
      if (typeof b.t !== "string" || !SHA_RE.test(b.t)) return null;
      if (typeof b.tree !== "string" || !SHA_RE.test(b.tree)) return null;
      return { t: b.t, tree: b.tree };
    case "verified":
      if (typeof b.version_id !== "string" || !VERSION_RE.test(b.version_id)) return null;
      if (
        !optional(
          b.manifest_key,
          typeof b.manifest_key === "string" && MANIFEST_KEY_RE.test(b.manifest_key),
        )
      )
        return null;
      if (!optional(b.started_at, isCount(b.started_at))) return null;
      return {
        version_id: b.version_id,
        manifest_key: b.manifest_key as string | undefined,
        started_at: b.started_at as number | undefined,
      };
    case "committed":
      // Whose commit it is decides whether the route has proved itself again.
      if (from === "applying" ? b.by !== "self" && b.by !== "other" : b.by !== "other") return null;
      if (!optional(b.commit, typeof b.commit === "string" && SHA_RE.test(b.commit))) return null;
      return {
        route: "cloudflare",
        dispatch: undefined,
        commit: b.commit as string | undefined,
        published_by: b.by as "self" | "other",
      };
    case "github:pending":
      if (typeof b.reason !== "string" || !Object.hasOwn(HANDOFF_COUNTS, b.reason)) return null;
      if (!optional(b.detail, isCode(b.detail))) return null;
      return {
        route: "github",
        handoff: {
          from,
          reason: b.reason as HandoffReason,
          detail: b.detail as string | undefined,
          publisher: publisher as string | undefined,
        },
      };
    case "github:sent":
      if (!optional(b.run_id, isCount(b.run_id))) return null;
      return { run_id: b.run_id as number | undefined };
    case "alias":
      return isSlug(b.alias_of) ? { alias_of: b.alias_of } : null;
    case "failed":
      return isCode(b.reason) ? { failure: b.reason } : null;
    default:
      return {};
  }
}

/** What an operator and the patrol see of a row (never the theme text). */
function describe(slug: string, row: unknown) {
  const { theme: _theme, ...rest } = row as RouteRow;
  return { slug, state: stateOf(row), ...rest };
}

export const ROUTE_OPS = [
  // reads
  "breaker",
  "state",
  "lookup",
  // the reception, the Workflow and the patrol
  "take",
  "move",
  "heartbeat",
  "takeover",
  "mark",
  "stuck",
  "trip",
  "breaker_alerted",
  // the operator's routes
  "breaker_open",
  "breaker_close",
  "mark_stuck",
  "close_row",
  // after routes/theme-route.ts has checked the test run
  "release",
] as const;
export type RouteOp = (typeof ROUTE_OPS)[number];

/** The ledger behind its Durable Object stub (or directly, in tests). */
export type ThemeRouteBackend = (op: RouteOp, body?: Fields) => Promise<RouteReply>;

/** #1108 PR 5: starts the key part of a rehearsal's row (no slug contains `~`).
 * Only RehearsalLedger, which takes the mark off, reaches such a row by id. */
export const REHEARSAL_SLUG_MARK = "~rehearsal:";

async function slugOfRequest(txn: LedgerTxn, requestId: string): Promise<string | undefined> {
  const slug = await txn.get<string>(`${REQUEST_INDEX_PREFIX}${requestId}`);
  return slug?.startsWith(REHEARSAL_SLUG_MARK) ? undefined : slug;
}

interface Found {
  slug: string;
  row: RouteRow;
  state: RowState;
}

export class RouteLedger {
  constructor(
    private readonly storage: LedgerStorage,
    private readonly now: () => number = () => Date.now(),
    /** Codes and request ids only. */
    private readonly log: (line: string) => void = (line) => console.log(line),
  ) {}

  /** One op = one transaction. */
  async handle(op: string, body: unknown): Promise<RouteReply> {
    const b: Fields =
      typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Fields) : {};
    return this.storage.transaction((txn): Promise<RouteReply> => {
      switch (op as RouteOp) {
        case "breaker":
          return this.breakerState(txn);
        case "state":
          return this.state(txn);
        case "lookup":
          return this.lookup(txn, b);
        case "take":
          return this.take(txn, b);
        case "move":
          return this.move(txn, b);
        case "heartbeat":
          return this.heartbeat(txn, b);
        case "takeover":
          return this.takeover(txn, b);
        case "mark":
          return this.mark(txn, b);
        case "stuck":
          return this.markStuck(txn, b, "auto");
        case "mark_stuck":
          return this.markStuck(txn, b, "operator");
        case "trip":
          return this.trip(txn, b);
        case "breaker_alerted":
          return this.breakerAlerted(txn, b);
        case "breaker_open":
          return this.breakerOpen(txn, b);
        case "breaker_close":
          return this.breakerClose(txn, b);
        case "close_row":
          return this.closeRow(txn, b);
        case "release":
          return this.release(txn, b);
        default:
          return Promise.resolve(refuse(404, "unknown_op"));
      }
    });
  }

  // ---- reads ----

  private async breakerState(txn: LedgerTxn): Promise<RouteReply> {
    const breaker = readBreaker(await txn.get(BREAKER_KEY));
    return ok({ breaker: breaker.state, seq: breaker.seq, alert_due: alertDue(breaker) });
  }

  private async state(txn: LedgerTxn): Promise<RouteReply> {
    const nowMs = this.now();
    const breaker = readBreaker(await txn.get(BREAKER_KEY));
    const outcomes = readOutcomes(await txn.get(OUTCOMES_KEY));
    const notFastForward = outcomes.window.filter((v) => v === 1).length;
    const rows: unknown[] = [];
    let githubRequests = 0;
    for (const [key, row] of await txn.list({ prefix: INFLIGHT_KEY_PREFIX })) {
      if (!isOpenRow(row) && !(((row as RouteRow | null)?.expiresAt ?? 0) > nowMs)) continue;
      if (stateOf(row) === GITHUB_REQUEST) githubRequests += 1;
      else rows.push(describe(key.slice(INFLIGHT_KEY_PREFIX.length), row));
    }
    return ok({
      now: nowMs,
      breaker,
      alert_due: alertDue(breaker),
      closed_due: closedDue(breaker, nowMs),
      usage: {
        ...readUsage(await txn.get(USAGE_KEY), nowMs),
        day_cap: ROUTE_CAP_PER_DAY,
        month_cap: ROUTE_CAP_PER_MONTH,
      },
      outcomes: {
        handoffs_in_a_row: outcomes.in_a_row,
        handoffs_in_a_row_limit: HANDOFFS_IN_A_ROW_LIMIT,
        runs: outcomes.window.length,
        not_fast_forward: notFastForward,
        not_fast_forward_line_reached: notFastForward >= NOT_FAST_FORWARD_LINE,
      },
      github_requests: githubRequests,
      rows,
      closures: readClosures(await txn.get(CLOSURES_KEY)),
    });
  }

  private async lookup(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const requestId = b.request_id;
    if (!isRequestId(requestId)) return refuse(400, "invalid_request");
    const slug = await slugOfRequest(txn, requestId);
    const row = slug === undefined ? undefined : await txn.get(`${INFLIGHT_KEY_PREFIX}${slug}`);
    const kept =
      (row as RouteRow | undefined)?.request_id === requestId &&
      (isOpenRow(row) || ((row as RouteRow).expiresAt ?? 0) > this.now());
    return kept ? ok({ row: describe(slug as string, row) }) : refuse(404, "no_row");
  }

  // ---- the reception ----

  /** Claims the slug and decides the route: key, breaker, one at a time, caps. */
  private async take(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const { slug, theme, request_id: requestId } = b;
    if (!isSlug(slug) || !isRequestId(requestId) || typeof theme !== "string") {
      return refuse(400, "invalid_request");
    }
    const nowMs = this.now();
    const key = `${INFLIGHT_KEY_PREFIX}${slug}`;
    const indexKey = `${REQUEST_INDEX_PREFIX}${requestId}`;
    const old = await txn.get(key);
    const live = liveRow(old, nowMs);
    if (live) {
      return ok({ claimed: false, request_id: live.request_id, state: stateOf(old) });
    }
    const usage = readUsage(await txn.get(USAGE_KEY), nowMs);
    const setting = parseThemeRoute(b.setting) ?? GITHUB_ROUTE;
    const hold = setting.mode === "canary" && setting.hold;
    const row: RouteRow = {
      request_id: requestId,
      route: "cloudflare",
      phase: "accepted",
      theme,
      hold,
      epoch: 1,
      accepted_at: nowMs,
      heartbeat_at: nowMs,
    };
    let reason: string | null = null;
    if (setting.mode === "github") reason = "mode_github";
    else if (setting.mode === "canary" && !setting.slugs.includes(slug)) reason = "not_listed";
    else if (readBreaker(await txn.get(BREAKER_KEY)).state === "open") reason = "breaker_open";
    else if (await this.cloudflareBusy(txn)) reason = "slot_busy";
    else if (usage.day_count >= ROUTE_CAP_PER_DAY) reason = "day_cap";
    else if (usage.month_count >= ROUTE_CAP_PER_MONTH) reason = "month_cap";
    // A row the patrol could not hand over later must not be created.
    else if (!isOpenRow(row) || slugOf(theme) !== slug) reason = "theme_mismatch";

    // One id, one row: another theme's row must not lose its index.
    const indexed = await txn.get(indexKey);
    if (indexed !== undefined && indexed !== slug) return refuse(409, "request_id_used");
    if (old !== undefined) await dropIndex(txn, slug, old);
    await txn.put(indexKey, slug);
    if (reason !== null) {
      // Exactly the row a GitHub request has today.
      await txn.put(key, { request_id: requestId, expiresAt: nowMs + INFLIGHT_TTL_MS });
      // An unreadable count reads as full; written back, it ends with the month.
      if (reason === "day_cap" || reason === "month_cap") await txn.put(USAGE_KEY, usage);
      return ok({ claimed: true, route: "github", reason, new_only: setting.mode !== "github" });
    }
    await txn.put(key, row);
    await txn.put(USAGE_KEY, {
      ...usage,
      day_count: usage.day_count + 1,
      month_count: usage.month_count + 1,
    } satisfies Usage);
    return ok({ claimed: true, route: "cloudflare", epoch: 1, hold });
  }

  /** §19.9.5: one Cloudflare request at a time, until the site shows it. */
  private async cloudflareBusy(txn: LedgerTxn): Promise<boolean> {
    const rows = await txn.list({ prefix: INFLIGHT_KEY_PREFIX });
    return [...rows.values()].some((row) => isOpenRow(row) && row.route === "cloudflare");
  }

  // ---- the Workflow and the patrol ----

  /** The row as the caller saw it, or the refusal. */
  private async seen(txn: LedgerTxn, b: Fields, state: unknown): Promise<Found | RouteReply> {
    const requestId = b.request_id;
    if (!isRequestId(requestId) || !isCount(b.epoch) || typeof state !== "string") {
      return refuse(400, "invalid_request");
    }
    const slug = await slugOfRequest(txn, requestId);
    const row =
      slug === undefined ? undefined : await txn.get<RouteRow>(`${INFLIGHT_KEY_PREFIX}${slug}`);
    if (slug === undefined || row?.request_id !== requestId) return refuse(404, "no_row");
    const actual = stateOf(row);
    if (actual === null || actual === GITHUB_REQUEST) return refuse(409, "not_a_route_row");
    if (!isOpenRow(row) && !((row.expiresAt ?? 0) > this.now())) return refuse(404, "no_row");
    if (row.epoch !== b.epoch || actual !== state) {
      return refuse(409, "state_mismatch", { state: actual, epoch: row.epoch });
    }
    return { slug, row, state: actual };
  }

  private async move(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const from = b.from as RowState;
    const to = b.to as RowState;
    if (typeof b.from !== "string" || !Object.hasOwn(TRANSITIONS, from)) {
      return refuse(400, "invalid_request");
    }
    if (!TRANSITIONS[from].includes(to)) return refuse(400, "no_such_move");
    const fields = moveFields(from, to, b);
    if (!fields) return refuse(400, "invalid_request");
    // A repeated step whose first answer was lost.
    const done = await this.seen(txn, b, to);
    if ("row" in done) return ok({ changed: false, state: to, epoch: done.row.epoch });
    const found = await this.seen(txn, b, from);
    if (!("row" in found)) return found;

    const { slug, row } = found;
    const nowMs = this.now();
    if (to === "building" || to === "verified" || to === "applying") {
      if (readBreaker(await txn.get(BREAKER_KEY)).state === "open") {
        return refuse(409, "breaker_open", { state: from, epoch: row.epoch });
      }
    }
    // §19.9.8 condition 1: a held canary goes on only after `release`.
    if (to === "applying" && row.hold) {
      return refuse(409, "held", { state: from, epoch: row.epoch });
    }
    const next: RouteRow = { ...row, ...fields, heartbeat_at: nowMs, moved_at: nowMs };
    delete next.stuck;
    delete next.expiresAt;
    if (to === "github:pending" || to === "github:sent") {
      next.phase = "github";
      next.dispatch = to === "github:pending" ? "pending" : "sent";
    } else {
      next.phase = to;
      delete next.dispatch;
    }
    const ended = TRANSITIONS[to].length === 0;
    if (ended || to === "github:sent") next.expiresAt = nowMs + INFLIGHT_TTL_MS;
    // Kept while the row may still become an open one again.
    if (ended) delete next.theme;
    await txn.put(`${INFLIGHT_KEY_PREFIX}${slug}`, next);
    const opened = await this.count(txn, from, to, b);
    return ok({ changed: true, state: to, epoch: row.epoch, breaker_opened: opened });
  }

  /** The two counters, kept outside the rows. True when the breaker opened. */
  private async count(txn: LedgerTxn, from: RowState, to: RowState, b: Fields): Promise<boolean> {
    const outcomes = readOutcomes(await txn.get(OUTCOMES_KEY));
    // A had started, and nothing goes back to these states: counted once.
    const ended =
      (from === "building" || from === "verified" || from === "applying") &&
      to !== "verified" &&
      to !== "applying";
    const handedOver = to === "github:pending";
    const counted = handedOver && HANDOFF_COUNTS[b.reason as HandoffReason];
    const proved = to === "committed" && b.by === "self";
    if (!ended && !counted) return false;
    if (ended) {
      const lost = handedOver && b.reason === "not_fast_forward" ? 1 : 0;
      outcomes.window = [...outcomes.window, lost].slice(-NOT_FAST_FORWARD_WINDOW);
    }
    if (counted) outcomes.in_a_row += 1;
    if (proved) outcomes.in_a_row = 0;
    await txn.put(OUTCOMES_KEY, outcomes);
    if (!counted || outcomes.in_a_row < HANDOFFS_IN_A_ROW_LIMIT) return false;
    return this.open(txn, "auto", "handoffs_in_a_row", b.request_id as string);
  }

  /** "Still working on it", from whoever holds this epoch. */
  private async heartbeat(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const found = await this.seen(txn, b, b.state);
    if (!("row" in found)) return found;
    if (!isOpenRow(found.row)) return refuse(409, "not_open", { state: found.state });
    const row: RouteRow = { ...found.row, heartbeat_at: this.now() };
    await txn.put(`${INFLIGHT_KEY_PREFIX}${found.slug}`, row);
    // The theme for the owner alone; no operator route passes this op on.
    return ok({ breaker: readBreaker(await txn.get(BREAKER_KEY)).state, theme: row.theme });
  }

  /** The patrol takes a silent row: of two patrols one wins, and the previous
   * owner's epoch is worth nothing from here on. */
  private async takeover(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const found = await this.seen(txn, b, b.state);
    if (!("row" in found)) return found;
    const { slug, row, state } = found;
    if (!isOpenRow(row)) return refuse(409, "not_open", { state });
    const nowMs = this.now();
    if (row.heartbeat_at !== b.heartbeat_at || nowMs - row.heartbeat_at < HEARTBEAT_STALE_MS) {
      return refuse(409, "still_working", { state, heartbeat_at: row.heartbeat_at });
    }
    const epoch = row.epoch + 1;
    await txn.put(`${INFLIGHT_KEY_PREFIX}${slug}`, { ...row, epoch, heartbeat_at: nowMs });
    return ok({ state, epoch, heartbeat_at: nowMs, theme: row.theme });
  }

  /** Remembers that a workflow is about to be started, for whoever saw the last
   * such mark (`seen`, null = none): of two callers one gets `changed: true`. */
  private async mark(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const name = b.mark as RowMark;
    if (!ROW_MARKS.includes(name) || !(b.seen === null || isCount(b.seen))) {
      return refuse(400, "invalid_request");
    }
    const found = await this.seen(txn, b, b.state);
    if (!("row" in found)) return found;
    const { slug, state } = found;
    const row = found.row as RouteRow;
    const afterwards = (VISIBLE_MARKS as readonly string[]).includes(name);
    if (afterwards ? state !== "visible" : !isOpenRow(row))
      return refuse(409, "not_open", { state });
    if ((row.marks?.[name] ?? null) !== b.seen) return ok({ changed: false, state });
    const nowMs = this.now();
    await txn.put(`${INFLIGHT_KEY_PREFIX}${slug}`, {
      ...row,
      marks: { ...row.marks, [name]: nowMs },
      heartbeat_at: nowMs,
    } satisfies RouteRow);
    return ok({ changed: true, state });
  }

  /** The mark and the open breaker are one write, whoever sets it. */
  private async markStuck(txn: LedgerTxn, b: Fields, by: "auto" | "operator"): Promise<RouteReply> {
    const reason = by === "auto" ? (isCode(b.reason) ? b.reason : null) : reasonText(b.reason);
    if (reason === null) return refuse(400, "invalid_reason");
    if (by === "auto" && isTripReason(reason)) return refuse(400, "use_trip");
    const found = await this.seen(txn, b, b.state);
    if (!("row" in found)) return found;
    const { slug, row, state } = found;
    if (!isOpenRow(row)) return refuse(409, "not_open", { state });
    // Marking again must not reopen a breaker closed since. The Workflow and the
    // patrol may name one stop differently, so for them any mark is enough.
    if (row.stuck && (by === "auto" || row.stuck.reason === reason)) {
      const { reason: kept } = row.stuck;
      if (kept !== reason) this.log(`route ledger: ${row.request_id} already stuck, now ${reason}`);
      return ok({ changed: false, state, breaker_opened: false, stuck: kept });
    }
    const nowMs = this.now();
    // By hand only when nobody works on the row: it can then be closed.
    if (by === "operator" && nowMs - row.heartbeat_at < HEARTBEAT_STALE_MS) {
      return refuse(409, "still_working", { state, heartbeat_at: row.heartbeat_at });
    }
    await txn.put(`${INFLIGHT_KEY_PREFIX}${slug}`, { ...row, stuck: { reason, at: nowMs } });
    const opened = await this.open(txn, by, `stuck: ${reason}`, row.request_id);
    return ok({ changed: true, state, breaker_opened: opened });
  }

  // ---- the breaker ----

  /** Opens the breaker, or records one more reason while it is open. */
  private async open(
    txn: LedgerTxn,
    by: BreakerEvent["by"],
    reason: string,
    requestId?: string,
    trips?: string[],
  ): Promise<boolean> {
    const breaker = readBreaker(await txn.get(BREAKER_KEY));
    const at = this.now();
    const wasOpen = breaker.state === "open";
    await txn.put(BREAKER_KEY, {
      ...breaker,
      state: "open",
      seq: breaker.seq + 1,
      reason: wasOpen ? breaker.reason : reason,
      opened_at: wasOpen ? (breaker.opened_at ?? at) : at,
      ...(trips ? { trips: trips.slice(-TRIPS_KEPT) } : {}),
      events: [
        ...breaker.events,
        { at, state: "open", by, reason, ...(requestId ? { request_id: requestId } : {}) } as const,
      ].slice(-LOG_LENGTH),
    } satisfies Breaker);
    return !wasOpen;
  }

  /**
   * One cause = a known reason with the request or the GitHub run it is about
   * (or both). A cause opens the breaker once: the patrol sees the same failure
   * at every look, and saying it again neither alerts again nor reopens a
   * breaker the operator closed since.
   */
  private async trip(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const { reason, request_id: requestId, run_id: runId } = b;
    if (
      !isTripReason(reason) ||
      !(requestId === undefined || isRequestId(requestId)) ||
      !(runId === undefined || isCount(runId)) ||
      (requestId === undefined && runId === undefined)
    ) {
      return refuse(400, "invalid_request");
    }
    const cause = [reason, requestId ?? "", runId ?? ""].join(":");
    const trips = readTrips(await txn.get(BREAKER_KEY));
    if (trips.includes(cause)) return ok({ changed: false, breaker_opened: false });
    const opened = await this.open(txn, "auto", reason, requestId, [...trips, cause]);
    return ok({ changed: true, breaker_opened: opened });
  }

  /**
   * "An alert that names this `seq` went out", recorded AFTER the alert. Set
   * only when it is newer than the stored one, so a late or repeated call never
   * takes a newer mark back; a `seq` the breaker has not reached is refused, so
   * no future opening can be silenced. Neither opens nor closes anything.
   */
  private async breakerAlerted(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const { seq } = b;
    if (!isCount(seq)) return refuse(400, "invalid_request");
    const breaker = readBreaker(await txn.get(BREAKER_KEY));
    if (seq > breaker.seq) return refuse(409, "seq_ahead", { seq: breaker.seq });
    const { alerted_seq: old } = breaker;
    if (isCount(old) && old >= seq) {
      return ok({ changed: false, alerted_seq: old, alert_due: alertDue(breaker) });
    }
    const next: Breaker = { ...breaker, alerted_seq: seq };
    await txn.put(BREAKER_KEY, next);
    return ok({ changed: true, alerted_seq: seq, alert_due: alertDue(next) });
  }

  private async breakerOpen(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const reason = reasonText(b.reason);
    if (reason === null) return refuse(400, "invalid_reason");
    const opened = await this.open(txn, "operator", reason);
    return ok({ breaker_opened: opened, breaker: readBreaker(await txn.get(BREAKER_KEY)) });
  }

  /** Only the operator closes, naming the `seq` read: a reason recorded in the
   * meantime is seen before it is closed away. */
  private async breakerClose(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const reason = reasonText(b.reason);
    if (reason === null) return refuse(400, "invalid_reason");
    const breaker = readBreaker(await txn.get(BREAKER_KEY));
    if (b.seq !== breaker.seq) return refuse(409, "seq_mismatch", { breaker });
    if (breaker.state === "closed") return refuse(409, "already_closed", { breaker });
    const next: Breaker = {
      ...breaker,
      state: "closed",
      seq: breaker.seq + 1,
      reason: null,
      opened_at: null,
      events: [
        ...breaker.events,
        { at: this.now(), state: "closed", by: "operator", reason } as const,
      ].slice(-LOG_LENGTH),
    };
    await txn.put(BREAKER_KEY, next);
    // Otherwise the very next hand-off would open it again.
    const outcomes = readOutcomes(await txn.get(OUTCOMES_KEY));
    await txn.put(OUTCOMES_KEY, { ...outcomes, in_a_row: 0 } satisfies Outcomes);
    return ok({ breaker: next });
  }

  // ---- by hand ----

  /** §19.9.8 condition 1: this version passed all tests, so the held canary may
   * go on. The Workflow sees it at its next look; it publishes nothing itself. */
  private async release(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const { version_id: version, run_id: runId } = b;
    if (typeof version !== "string" || !isCount(runId)) return refuse(400, "invalid_request");
    const found = await this.seen(txn, b, "verified");
    if (!("row" in found)) return found;
    const { slug, state } = found;
    const row = found.row as RouteRow;
    if (row.version_id !== version) return refuse(409, "other_version", { state });
    if (!row.hold) return ok({ changed: false, state });
    const { started_at } = row;
    if (started_at !== undefined && this.now() - started_at >= RELEASE_LIMIT_MS)
      return refuse(409, "too_late", { state, started_at });
    const released = { at: this.now(), run_id: runId };
    await txn.put(`${INFLIGHT_KEY_PREFIX}${slug}`, { ...row, hold: false, released });
    return ok({ changed: true, state });
  }

  private async closeRow(txn: LedgerTxn, b: Fields): Promise<RouteReply> {
    const reason = reasonText(b.reason);
    if (reason === null) return refuse(400, "invalid_reason");
    const found = await this.seen(txn, b, b.state);
    if (!("row" in found)) return found;
    const { slug, row, state } = found;
    if (!isOpenRow(row) || !row.stuck) return refuse(409, "not_stuck", { state });
    const nowMs = this.now();
    const { theme: _theme, dispatch: _dispatch, ...rest } = row as RouteRow;
    await txn.put(`${INFLIGHT_KEY_PREFIX}${slug}`, {
      ...rest,
      phase: "closed",
      expiresAt: nowMs + INFLIGHT_TTL_MS,
    } satisfies RouteRow);
    const closures = readClosures(await txn.get(CLOSURES_KEY));
    await txn.put(
      CLOSURES_KEY,
      [
        ...closures,
        { at: nowMs, request_id: row.request_id, state, stuck: row.stuck.reason, reason },
      ].slice(-LOG_LENGTH),
    );
    await this.count(txn, state, "closed", {});
    return ok({ state: "closed", closed_from: state });
  }
}

function slugOf(theme: string): string | null {
  try {
    return themeSlug(theme);
  } catch {
    return null;
  }
}
