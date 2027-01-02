// #1203 (design 58 §5.4, §7.2, row 5b): the ledger of PRIVATE builds. Rules only;
// private-object.ts runs them in a Durable Object class of their own (PrivateLedger).
//
// It is not the public ledger (src/lib/route-ledger.ts), whose patrol hands a silent
// request and its theme name to public GitHub. This one
//  - knows a request by its number (`private-<uuid>`) and stores no theme, slug,
//    title or person. `start` passes the theme on and keeps nothing of it;
//  - can reach two things, PrivatePair (the two Container slots) and PrivateCost (the
//    month's money). There is no type here for GitHub, the Publisher or an alert;
//  - never logs or throws a number, a theme or another error's message: codes only.
//
//   (none) -> reserving -> waiting <-> turn -> building
//                \____________\________\__________\____> ending -> ended
//
//   reserving  counted; the money is being held
//   waiting    the money is held; first come, first served
//   turn       one request at a time: it holds both slots, nothing was launched
//   building   its first Container was asked for, so the count is used
//   ending     no way back: stop both runs, free the slots, give the money back.
//              Repeated by the patrol until every part has answered
//   ended      month, used or given back, and why. The build's number is gone
//
// The month's count is never a counter: it is the number of rows that have a share
// in it, so giving back twice, or in the next month, can not change anything twice.
//
// An ended row outlives the account (so does `charges`, with the person's hash). It
// has no time, no order and no build number: with one of them, the count would lead
// from the person to the theme.

export const PRIVATE_REQUEST_RE =
  /^private-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/;

/** Whole service, UTC month. Design 58 §7.2 ties 15 to the cost ceiling of $6.00. */
export const PRIVATE_MONTH_MAX = 15;
/** Whole service, UTC day. */
export const PRIVATE_DAY_MAX = 10;
/** Requests that reach the cost step, per UTC day, given back or not. Each leaves a row
 * in the month's cost ledger for good; that ledger is the public path's too, and a full
 * one starts nothing more until the next month. At 50 a day it gets 1,550 of its 5,000. */
export const PRIVATE_DAY_ATTEMPTS_MAX = 50;
/** Nobody asked about an open request for this long: its driver is gone. */
export const PRIVATE_SILENT_MS = 10 * 60_000;
/** Visitors and rehearsals start at most 10 pairs a day, so a turn comes long before
 * this; only an operator's own long runs can use it up. */
export const PRIVATE_WAIT_LIMIT_MS = 6 * 60 * 60_000;
/** From the turn to the end. Above a pair's 14-minute runs with V's later start. */
export const PRIVATE_BUILD_LIMIT_MS = 30 * 60_000;
/** Runs that can not be stopped for this long open the breaker. */
export const PRIVATE_STOP_LIMIT_MS = 60 * 60_000;
export const PRIVATE_FAILURES_IN_A_ROW = 3;
export const PRIVATE_PATROL_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** Why a build ended without a result. `true`: it says something about the route's
 * health and counts towards the breaker. The first five are apps/accounts' own. */
const FAILURES = {
  too_few_papers: false,
  upstream_busy: true,
  checks_failed: true,
  item_blocked: false,
  lost: true,
  start_failed: true,
  waited_too_long: false,
} as const;
export type PrivateFailure = keyof typeof FAILURES;
/** What the accounts side takes (apps/accounts FailureReason). The last two never
 * end a build that was launched. */
export type LaunchedFailure = Exclude<PrivateFailure, "start_failed" | "waited_too_long">;
const LAUNCHED_FAILURES: readonly string[] = [
  "too_few_papers",
  "upstream_busy",
  "checks_failed",
  "item_blocked",
  "lost",
] satisfies LaunchedFailure[];
export type PrivateRefusal =
  | "invalid_request"
  /** The code's switch: no private build runs yet (private-switch.ts). */
  | "not_open"
  /** COST_PERMIT is not exactly `enforce`. */
  | "cost_not_enforced"
  | "paused"
  | "month_full"
  | "day_full"
  /** The month's money is really used up: full until the next month. */
  | "cost_ceiling"
  /** Other open work holds the rest of it: there may be room when that ends. */
  | "cost_busy"
  /** This number has ended, or was cancelled before it arrived. */
  | "closed"
  | "unavailable";
type End = "finished" | "failed" | "cancelled" | "refused";
type EndCode = PrivateFailure | PrivateRefusal | null;

// ------------------------------------------------------------ what it can reach

export interface PrivateSource {
  build_id: string;
  theme: string;
  /** The commit and tree the build is checked against. */
  tip: string;
  tree: string;
}
export type PrivateStart =
  | { ok: true }
  /** `again`: nothing was launched, and the same call may succeed later. */
  | { ok: false; error: string; again: boolean };

/** The two Container slots, by the build's number. */
export interface PrivatePair<View = unknown> {
  /** Both slots for this build, or false. False may leave one of them held. */
  hold(buildId: string): Promise<boolean>;
  /** Gives the slots back; the build may ask for them again. Only before a start. */
  release(buildId: string): Promise<boolean>;
  start(source: PrivateSource): Promise<PrivateStart>;
  /** The check, in the second slot. It needs no theme. */
  verify(check: Omit<PrivateSource, "theme">): Promise<PrivateStart>;
  view(buildId: string): Promise<View>;
  /** Stops this build's own runs, for good, and gives the slots back. False: not
   * settled yet. */
  stop(buildId: string): Promise<boolean>;
}
/** The month's money (cost-permit.ts), by the build's number and the UTC day it was
 * accepted on (not the time: `charges` has one too). */
export interface PrivateCost {
  /** The worst case of the whole lineage, its expansion included, in one step. */
  reserve(buildId: string, day: string): Promise<{ ok: boolean; error?: string }>;
  /** Gives back what was not started. Repeating it changes nothing, and a `reserve`
   * that arrives after it is refused. */
  close(buildId: string, day: string): Promise<void>;
}

// ------------------------------------------------------------ storage

/** Synchronous, like a SQLite-backed Durable Object's `storage.kv`. */
export interface LedgerKv {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
  delete(key: string): unknown;
  list(options: { prefix: string }): Iterable<[string, unknown]>;
}
export interface PrivateStorage {
  kv: LedgerKv;
  /** All writes of `fn`, or none when it throws. */
  transactionSync<T>(fn: () => T): T;
}

const ROW = "row:";
const DAY = "day";
/** Like DAY, and never counted down. */
const ATTEMPTS = "attempts";
const BREAKER = "breaker";

interface OpenRow {
  v: 1;
  state: "reserving" | "waiting" | "turn" | "building" | "ending";
  build_id: string;
  month: string;
  day: string;
  accepted_at: number;
  /** The last time its driver asked. */
  seen_at: number;
  /** When its turn came, or its end. */
  moved_at: number;
  /** The slots may be held: `ending` has to free them. */
  slots?: true;
  /** Calls that may have started a Container: with one of them the count is used. */
  launched?: number;
  end?: { how: End; why: EndCode };
  stuck?: true;
}
interface EndedRow {
  v: 1;
  state: "ended";
  month: string;
  used: boolean;
  how: End;
  why: EndCode;
}
type Row = OpenRow | EndedRow;
interface Breaker {
  open: boolean;
  /** Raised by every change: closing names the one that was read. */
  seq: number;
  why: string | null;
  failures: number;
}

const STATES: readonly unknown[] = [
  "reserving",
  "waiting",
  "turn",
  "building",
  "ending",
  "ended",
] satisfies Row["state"][];
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A row this version did not write throws: unreadable is never "no row". */
function readRow(raw: unknown): Row | null {
  if (raw === undefined) return null;
  if (
    !isObject(raw) ||
    raw.v !== 1 ||
    !STATES.includes(raw.state) ||
    typeof raw.month !== "string" ||
    (raw.state === "ended"
      ? typeof raw.used !== "boolean"
      : [raw.build_id, raw.day].some((v) => typeof v !== "string") ||
        ![raw.accepted_at, raw.seen_at, raw.moved_at].every(isCount))
  )
    throw new TypeError("private ledger unreadable");
  return raw as unknown as Row;
}

const iso = (at: number) => new Date(at).toISOString();
const monthBefore = (now: number) => {
  const d = new Date(now);
  return iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).slice(0, 7);
};

// ------------------------------------------------------------ the answers

export interface Refused {
  ok: false;
  error: PrivateRefusal | "not_building";
}
export type PrivateAccepted = { ok: true; build_id: string } | Refused;
export type PrivateTurn =
  | { ok: true; go: true; build_id: string }
  /** Ask again. Nothing is launched and the count can still be given back. */
  | { ok: true; go: false; why: "reserving" | "queue" | "slots" | "paused" | "unavailable" }
  | Refused;
export type PrivateStarted = { ok: true } | (Refused & { again?: boolean; why?: string });
export type PrivateEnded =
  | {
      ok: true;
      /** False: the patrol goes on with the stop. The end itself is decided. */
      settled: boolean;
      how: End;
      why: EndCode;
      used: boolean;
    }
  | Refused;

export interface PrivateLedgerDeps {
  storage: PrivateStorage;
  pair: PrivatePair;
  cost: PrivateCost;
  /** private-switch.ts. */
  open: boolean;
  /** COST_PERMIT is exactly `enforce`, read at every call. */
  enforced: () => boolean;
  now: () => number;
  /** Random, and never made from the request's number. */
  buildId: () => string;
  /** Sets the alarm; called in the same turn as the write that needs it. */
  arm: (at: number) => void;
  /** Codes only. */
  log: (line: string) => void;
}

/** What the patrol may do, and all it can: it has no way to start anything. */
export type PrivatePatrolHands = Pick<PrivateRules, "overdue" | "giveUp" | "settle" | "prune">;

export class PrivateRules {
  constructor(private readonly deps: PrivateLedgerDeps) {}

  // ---- the reception ----

  /**
   * Counts the request and holds its money. The caller has counted it for the person
   * under the same number (apps/accounts createRequest) and takes that back on any
   * refusal. Repeating it, after a lost answer too, gives the first answer.
   *
   * @param input.month_cap the administrator's limit; above the code's it refuses.
   */
  async accept(input: { request_id: string; month_cap: number }): Promise<PrivateAccepted> {
    const { deps } = this;
    const { request_id: id, month_cap: cap } = input;
    if (!PRIVATE_REQUEST_RE.test(id)) return refuse("invalid_request");
    const now = deps.now();
    const first = this.tx((): OpenRow | PrivateAccepted => {
      const row = this.read(id);
      if (row?.state === "ended")
        return refuse(row.how === "refused" ? (row.why as PrivateRefusal) : "closed");
      if (row?.state === "ending") return refuse("closed");
      if (row !== null) return row.state === "reserving" ? row : done(row.build_id);
      const no = this.closedFor(cap, now);
      if (no !== null) return refuse(no);
      const made: OpenRow = {
        v: 1,
        state: "reserving",
        build_id: deps.buildId(),
        month: iso(now).slice(0, 7),
        day: iso(now).slice(0, 10),
        accepted_at: now,
        seen_at: now,
        moved_at: now,
      };
      this.write(id, made);
      deps.storage.kv.put(DAY, { day: made.day, count: this.today(now) + 1 });
      deps.storage.kv.put(ATTEMPTS, { day: made.day, count: this.attempts(now) + 1 });
      return made;
    });
    if ("ok" in first) return first;
    deps.arm(nextRound(now));

    let why: PrivateRefusal | null = "unavailable";
    try {
      const held = await deps.cost.reserve(first.build_id, first.day);
      if (held.ok === true) why = null;
      else if (held.error === "cost_ceiling" || held.error === "cost_busy") why = held.error;
    } catch {
      // It may have been held: `ending` gives it back.
    }
    if (why !== null) {
      const ended = await this.end(id, "refused", why);
      // A second call of the same request got its yes meanwhile, or a cancel came.
      return ended.ok && ended.how === "refused" ? refuse(why) : refuse("closed");
    }
    return this.tx(() => {
      const row = this.read(id);
      if (row === null || row.state === "ended" || row.state === "ending") return refuse("closed");
      if (row.state === "reserving") this.write(id, { ...row, state: "waiting" });
      return done(row.build_id);
    });
  }

  /** Why no new request is taken now; null = there is room. */
  private closedFor(cap: number, now: number): PrivateRefusal | null {
    if (!this.deps.open) return "not_open";
    if (!this.deps.enforced()) return "cost_not_enforced";
    if (!isCount(cap) || cap > PRIVATE_MONTH_MAX) return "unavailable";
    if (this.breaker().open) return "paused";
    if (this.used(iso(now).slice(0, 7)) >= cap) return "month_full";
    const full =
      this.today(now) >= PRIVATE_DAY_MAX || this.attempts(now) >= PRIVATE_DAY_ATTEMPTS_MAX;
    return full ? "day_full" : null;
  }

  // ---- the driver ----

  /**
   * "Is it my turn?" Yes holds both slots for this build. The public path never
   * waits for a private build and the private one waits for the public one (worker.ts
   * holdPrivate); among themselves private builds go one at a time, oldest first.
   */
  async turn(input: { request_id: string }): Promise<PrivateTurn> {
    const { deps } = this;
    const { request_id: id } = input;
    const wait = (why: Extract<PrivateTurn, { go: false }>["why"]): PrivateTurn => ({
      ok: true,
      go: false,
      why,
    });
    const now = deps.now();
    const seen = this.tx((): string | PrivateTurn => {
      const row = this.touch(id);
      if (row === null) return refuse("closed");
      if (row.state === "reserving") return wait("reserving");
      if (row.state === "building") return { ok: true, go: true, build_id: row.build_id };
      if (!deps.open || !deps.enforced() || this.breaker().open) return wait("paused");
      if (row.state === "waiting") {
        const others = this.rows().filter(([other]) => other !== id);
        if (others.some(([, r]) => ["turn", "building", "ending"].includes(r.state) && hasSlots(r)))
          return wait("queue");
        const before = ([other, r]: [string, Row]) =>
          r.state === "waiting" &&
          (r.accepted_at < row.accepted_at || (r.accepted_at === row.accepted_at && other < id));
        if (others.some(before)) return wait("queue");
        this.write(id, { ...row, state: "turn", slots: true, moved_at: now });
      }
      return row.build_id;
    });
    if (typeof seen !== "string") return seen;

    let held: boolean | null = null;
    try {
      held = await deps.pair.hold(seen);
    } catch {
      // Held or not: the next call asks again, or `ending` frees it.
    }
    const still = this.open(id)?.state;
    if (still !== "turn" && still !== "building") {
      // It ended while the slots were being asked, perhaps before they said yes.
      await this.ok(() => deps.pair.stop(seen));
      return refuse("closed");
    }
    if (held === true) return { ok: true, go: true, build_id: seen };
    if (held === null) return wait("unavailable");
    // One of the two may be held. Nobody else's turn comes before both are free.
    if (!(await this.ok(() => deps.pair.release(seen)))) return wait("unavailable");
    this.tx(() => {
      const row = this.open(id);
      if (row?.state === "turn") this.write(id, { ...row, state: "waiting", slots: undefined });
    });
    return wait("slots");
  }

  /**
   * Starts the build. From here on the count is used, unless the slot says that
   * nothing was launched. The theme goes to the slot and nowhere else.
   */
  async start(input: {
    request_id: string;
    theme: string;
    tip: string;
    tree: string;
  }): Promise<PrivateStarted> {
    const { request_id: id, theme, tip, tree } = input;
    const build_id = this.tx((): string | Refused => {
      const row = this.touch(id);
      if (row === null) return refuse("closed");
      if (row.state !== "turn" && row.state !== "building") return refuse("not_building");
      this.write(id, { ...row, state: "building", launched: (row.launched ?? 0) + 1 });
      return row.build_id;
    });
    if (typeof build_id !== "string") return build_id;
    const answer = await this.ask(() => this.deps.pair.start({ build_id, theme, tip, tree }));
    if (answer.ok || answer.error === "no_answer") return started(answer);
    // This call launched nothing. Another one, before it or beside it, may have.
    const none = this.tx(() => {
      const row = this.open(id);
      if (row === null || !row.launched) return false;
      const launched = row.launched - 1;
      const back = row.state === "building" && launched === 0 ? { state: "turn" as const } : {};
      this.write(id, { ...row, ...back, launched });
      return launched === 0;
    });
    if (none && !answer.again) await this.end(id, "failed", "start_failed");
    return started(answer);
  }

  /** Starts the check of a build that was started. */
  async verify(input: { request_id: string; tip: string; tree: string }): Promise<PrivateStarted> {
    const { request_id: id, tip, tree } = input;
    const row = this.tx(() => this.touch(id));
    if (row === null) return refuse("closed");
    if (row.state !== "building") return refuse("not_building");
    return started(
      await this.ask(() => this.deps.pair.verify({ build_id: row.build_id, tip, tree })),
    );
  }

  /** "Still here, how far is it?" */
  async look(input: { request_id: string }) {
    const row = this.tx(() => this.touch(input.request_id));
    if (row === null) return refuse("closed");
    let pair: unknown = null;
    try {
      if (row.state === "building") pair = await this.deps.pair.view(row.build_id);
    } catch {
      // null: not known now.
    }
    return { ok: true as const, state: row.state, build_id: row.build_id, pair };
  }

  // ---- the end ----

  /** After the result was saved: a crash in between only costs the patrol a look. */
  finish(input: { request_id: string }): Promise<PrivateEnded> {
    return this.end(input.request_id, "finished", null);
  }

  async fail(input: { request_id: string; reason: string }): Promise<PrivateEnded> {
    const { request_id, reason } = input;
    if (!LAUNCHED_FAILURES.includes(reason)) return refuse("invalid_request");
    return this.end(request_id, "failed", reason as LaunchedFailure);
  }

  /**
   * The person's cancel, a deleted account, or a request the other side took back.
   * A number that is not here yet is closed for good: its `accept` may be on its way.
   */
  cancel(input: { request_id: string }): Promise<PrivateEnded> {
    return this.end(input.request_id, "cancelled", null);
  }

  /** The patrol's: whoever drove this request is gone. */
  async giveUp(id: string, why: "lost" | "waited_too_long"): Promise<void> {
    await this.end(id, "failed", why);
  }

  /** The first end wins; the same call again tells what it was. */
  private async end(id: string, how: End, why: EndCode): Promise<PrivateEnded> {
    if (!PRIVATE_REQUEST_RE.test(id)) return refuse("invalid_request");
    const now = this.deps.now();
    const no = this.tx((): Refused | null => {
      const row = this.read(id);
      if (row === null) {
        if (how !== "cancelled") return refuse("closed");
        this.write(id, {
          v: 1,
          state: "ended",
          month: iso(now).slice(0, 7),
          used: false,
          how,
          why,
        });
        return null;
      }
      if (row.state === "ended" || row.state === "ending") return null;
      if (how === "finished" && row.state !== "building") return refuse("not_building");
      // Another call of the same `accept` has its yes already.
      if (how === "refused" && row.state !== "reserving") return null;
      this.write(id, { ...row, state: "ending", end: { how, why }, moved_at: now });
      return null;
    });
    if (no !== null) return no;
    this.deps.arm(nextRound(now));
    const settled = await this.settle(id);
    const row = this.read(id);
    if (row?.state === "ended")
      return { ok: true, settled, how: row.how, why: row.why, used: row.used };
    if (row?.state === "ending" && row.end)
      return { ok: true, settled, ...row.end, used: isUsed(row) };
    return refuse("closed");
  }

  /** Every step can be repeated. True: the row has ended. */
  async settle(id: string): Promise<boolean> {
    const row = this.read(id);
    if (row === null || row.state === "ended") return true;
    if (row.state !== "ending") return false;
    if (row.slots && !(await this.ok(() => this.deps.pair.stop(row.build_id)))) {
      this.tx(() => {
        const at = this.open(id);
        if (at?.state !== "ending" || at.stuck) return;
        if (this.deps.now() - at.moved_at < PRIVATE_STOP_LIMIT_MS) return;
        this.write(id, { ...at, stuck: true });
        this.trip("slots_not_stopped");
      });
      return false;
    }
    try {
      await this.deps.cost.close(row.build_id, row.day);
    } catch {
      return false;
    }
    this.tx(() => {
      const at = this.read(id);
      if (at?.state !== "ending" || at.end === undefined) return;
      const { how, why } = at.end;
      const used = isUsed(at);
      // A new object: nothing of the open row is left.
      this.write(id, { v: 1, state: "ended", month: at.month, used, how, why });
      const day = this.deps.storage.kv.get(DAY) as { day?: unknown; count?: unknown } | undefined;
      if (!used && day?.day === at.day && isCount(day.count) && day.count > 0)
        this.deps.storage.kv.put(DAY, { day: at.day, count: day.count - 1 });
      this.judge(how, why, at);
    });
    return true;
  }

  private judge(how: End, why: EndCode, row: OpenRow): void {
    const b = this.breaker();
    if (how === "finished" && b.failures > 0)
      this.deps.storage.kv.put(BREAKER, { ...b, failures: 0 });
    // A request nobody drives (a deleted account) says nothing about the builds.
    if (how !== "failed" || !row.slots || FAILURES[why as PrivateFailure] !== true) return;
    const failures = b.failures + 1;
    this.deps.storage.kv.put(BREAKER, { ...b, failures });
    if (failures >= PRIVATE_FAILURES_IN_A_ROW) this.trip("failures_in_a_row");
  }

  // ---- the other side's count (apps/accounts `Ledger`) ----

  /** Which of these numbers have a share in the count: open, or used. A number that
   * was given back is not known, and the person's own count comes back too. */
  known(ids: readonly string[]): Set<string> {
    return new Set(
      ids.filter((id) => {
        const row = this.read(id);
        return row !== null && (row.state !== "ended" || row.used);
      }),
    );
  }

  /** Which of these numbers ended with nothing launched. Only a row says so: a number
   * that is not here, or not any more, is not one of them. */
  unused(ids: readonly string[]): Set<string> {
    return new Set(
      ids.filter((id) => {
        const row = this.read(id);
        return row?.state === "ended" && !row.used;
      }),
    );
  }

  /** Builds that were started and ended without a result. */
  failed(ids: readonly string[]): Map<string, LaunchedFailure> {
    const out = new Map<string, LaunchedFailure>();
    for (const id of ids) {
      const row = this.read(id);
      if (row?.state === "ended" && row.used && row.how === "failed")
        out.set(id, row.why as LaunchedFailure);
    }
    return out;
  }

  // ---- the administrator ----

  /** Numbers and codes. The build's number is not among them. */
  state() {
    const now = this.deps.now();
    const month = iso(now).slice(0, 7);
    return {
      now,
      month,
      used: this.used(month),
      month_max: PRIVATE_MONTH_MAX,
      today: this.today(now),
      day_max: PRIVATE_DAY_MAX,
      attempts_today: this.attempts(now),
      attempts_max: PRIVATE_DAY_ATTEMPTS_MAX,
      breaker: this.breaker(),
      open: this.rows().flatMap(([request_id, r]) =>
        r.state === "ended"
          ? []
          : [
              {
                request_id,
                state: r.state,
                accepted_at: r.accepted_at,
                seen_at: r.seen_at,
                stuck: r.stuck === true,
              },
            ],
      ),
    };
  }

  breakerOpen(): Breaker {
    this.tx(() => this.trip("operator"));
    return this.breaker();
  }

  /** `seq` is the one that was read: a newer cause is not closed unseen. */
  breakerClose(input: { seq: number }): Breaker | { ok: false; error: "seq_mismatch" } {
    return this.tx(() => {
      const b = this.breaker();
      if (b.seq !== input.seq) return { ok: false as const, error: "seq_mismatch" as const };
      const closed = { open: false, seq: b.seq + 1, why: null, failures: 0 };
      this.deps.storage.kv.put(BREAKER, closed);
      return closed;
    });
  }

  // ---- the patrol's ----

  /** Open rows that need the patrol; `why` null = an end that is not settled. */
  overdue(): Array<{ id: string; why: "lost" | "waited_too_long" | null }> {
    const now = this.deps.now();
    type Due = { id: string; why: "lost" | "waited_too_long" | null };
    return this.readable().flatMap(([id, r]): Due[] => {
      if (r.state === "ended") return [];
      if (r.state === "ending") return [{ id, why: null }];
      if (now - r.seen_at >= PRIVATE_SILENT_MS) return [{ id, why: "lost" as const }];
      if (r.slots)
        return now - r.moved_at >= PRIVATE_BUILD_LIMIT_MS ? [{ id, why: "lost" as const }] : [];
      return now - r.accepted_at >= PRIVATE_WAIT_LIMIT_MS
        ? [{ id, why: "waited_too_long" as const }]
        : [];
    });
  }

  /** Ended rows go with `charges`: at the end of the following month. */
  prune(): void {
    const oldest = monthBefore(this.deps.now());
    for (const [id, r] of this.readable())
      if (r.state === "ended" && r.month < oldest) this.deps.storage.kv.delete(ROW + id);
  }

  /** When the patrol has to run again; null = there is nothing at all. */
  nextPatrol(): number | null {
    const now = this.deps.now();
    const all = [...this.deps.storage.kv.list({ prefix: ROW })].length;
    if (all === 0) return null;
    const ended = this.readable().filter(([, r]) => r.state === "ended").length;
    return ended < all ? nextRound(now) : now + DAY_MS;
  }

  // ---- storage ----

  private tx<T>(fn: () => T): T {
    return this.deps.storage.transactionSync(fn);
  }
  private read(id: string): Row | null {
    return PRIVATE_REQUEST_RE.test(id) ? readRow(this.deps.storage.kv.get(ROW + id)) : null;
  }
  /** The row while it has not ended. */
  private open(id: string): OpenRow | null {
    const row = this.read(id);
    return row === null || row.state === "ended" ? null : row;
  }
  private write(id: string, row: Row): void {
    this.deps.storage.kv.put(ROW + id, row);
  }
  private rows(): Array<[string, Row]> {
    return [...this.deps.storage.kv.list({ prefix: ROW })].map(([key, raw]) => [
      key.slice(ROW.length),
      readRow(raw) as Row,
    ]);
  }
  /** The patrol's view: a row it can not read keeps nobody else's waiting. */
  private readable(): Array<[string, Row]> {
    const out: Array<[string, Row]> = [];
    let bad = 0;
    for (const [key, raw] of this.deps.storage.kv.list({ prefix: ROW })) {
      try {
        out.push([key.slice(ROW.length), readRow(raw) as Row]);
      } catch {
        bad += 1;
      }
    }
    if (bad > 0) this.deps.log(`private ledger: ${bad} unreadable`);
    return out;
  }
  /** The driver is there. Null when nothing can go on any more. */
  private touch(id: string): OpenRow | null {
    const row = this.open(id);
    if (row === null || row.state === "ending") return null;
    const seen = { ...row, seen_at: this.deps.now() };
    this.write(id, seen);
    return seen;
  }
  private used(month: string): number {
    return this.rows().filter(([, r]) => r.month === month && (r.state === "ended" ? r.used : true))
      .length;
  }
  private today(now: number): number {
    return this.ofDay(DAY, now, PRIVATE_DAY_MAX);
  }
  private attempts(now: number): number {
    return this.ofDay(ATTEMPTS, now, PRIVATE_DAY_ATTEMPTS_MAX);
  }
  /** Unreadable counts as full. */
  private ofDay(key: string, now: number, full: number): number {
    const raw = this.deps.storage.kv.get(key);
    if (raw === undefined) return 0;
    if (!isObject(raw) || typeof raw.day !== "string" || !isCount(raw.count)) return full;
    return raw.day === iso(now).slice(0, 10) ? raw.count : 0;
  }
  private breaker(): Breaker {
    const raw = this.deps.storage.kv.get(BREAKER);
    if (raw === undefined) return { open: false, seq: 0, why: null, failures: 0 };
    if (isObject(raw) && typeof raw.open === "boolean" && isCount(raw.seq) && isCount(raw.failures))
      return raw as unknown as Breaker;
    return { open: true, seq: 0, why: "unreadable", failures: 0 };
  }
  private trip(why: string): void {
    const b = this.breaker();
    this.deps.storage.kv.put(BREAKER, { ...b, open: true, seq: b.seq + 1, why });
    this.deps.log(`private ledger: breaker opened (${why})`);
  }

  // ---- the slots ----

  private async ok(call: () => Promise<boolean>): Promise<boolean> {
    try {
      return (await call()) === true;
    } catch {
      return false;
    }
  }
  private async ask(call: () => Promise<PrivateStart>): Promise<PrivateStart> {
    try {
      return await call();
    } catch {
      // It may have acted. The error's text stays here: it could carry the theme.
      return { ok: false, error: "no_answer", again: true };
    }
  }
}

/** Rounds are at fixed times: requests that keep coming never put the patrol off. */
export const nextRound = (now: number) =>
  (Math.floor(now / PRIVATE_PATROL_MS) + 1) * PRIVATE_PATROL_MS;
const isUsed = (r: OpenRow) => (r.launched ?? 0) > 0;
const hasSlots = (r: Row) => r.state !== "ended" && r.slots === true;
const refuse = <E extends Refused["error"]>(error: E) => ({ ok: false as const, error });
const done = (build_id: string) => ({ ok: true as const, build_id });
const started = (a: PrivateStart): PrivateStarted =>
  a.ok ? { ok: true } : { ok: false, error: "unavailable", again: a.again, why: a.error };

/**
 * One round, every 5 minutes while a request is open. It ends what nobody drives any
 * more, goes on with ends that are not settled, and drops old rows. A row that fails
 * does not keep back the others.
 */
export async function patrolPrivate(
  ledger: PrivatePatrolHands,
  log: (line: string) => void,
): Promise<void> {
  const due = ledger.overdue();
  let left = 0;
  for (const { id, why } of due) {
    try {
      if (why !== null) await ledger.giveUp(id, why);
      if (!(await ledger.settle(id))) left += 1;
    } catch {
      left += 1;
    }
  }
  if (due.length > 0) log(`private ledger: patrol ${due.length} due, ${left} not settled`);
  ledger.prune();
}
