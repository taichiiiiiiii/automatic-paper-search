// #1108 (design 57 §19.9.14, PR 5): the ledger rows of REHEARSALS.
//
// A rehearsal drives the real Containers without publishing. Its rows follow
// the visitors' rules (src/lib/route-ledger.ts, used unchanged) with these
// differences, all of them here:
//
//  - the id is `rehearsal-<uuid>`. `isRequestId` still refuses it, so no visitor
//    path accepts one; in storage the row carries the `theme-<uuid>` form plus
//    `rehearsal: true`;
//  - the key is `inflight:~rehearsal:<slug>`. No slug contains `~`, so a visitor
//    who asks for the same theme never meets the row, while the "one Cloudflare
//    request at a time" rule, which looks at every `inflight:` row, sees it in
//    both directions: no pair overwrites a result nobody has read yet;
//  - the visitors' caps and the hand-offs in a row are neither read nor written
//    (RoutedRuns has its own limit of pairs per day). The breaker IS shared: an
//    open one stops a rehearsal, a stuck rehearsal opens it;
//  - a row moves to `building` and `verified` only, then `end`s. It can not
//    become `applying`, `committed` or `github`, so nothing that publishes or
//    dispatches by looking at the ledger can ever pick it up.

import { INFLIGHT_KEY_PREFIX, INFLIGHT_TTL_MS, REQUEST_INDEX_PREFIX } from "./inflight.js";
import { isRequestId } from "./request-id.js";
import {
  type HandoffReason,
  type LedgerStorage,
  type LedgerTxn,
  REHEARSAL_SLUG_MARK,
  RouteLedger,
  type RouteOp,
  type RouteReply,
} from "./route-ledger.js";

const REHEARSAL = "rehearsal-";
const VISITOR = "theme-";

export function isRehearsalId(value: unknown): value is string {
  return (
    typeof value === "string" && value.startsWith(REHEARSAL) && isRequestId(visitorForm(value))
  );
}
const visitorForm = (id: string) => `${VISITOR}${id.slice(REHEARSAL.length)}`;
/** The rehearsal id of a stored row's `request_id`. */
export const rehearsalForm = (id: string) => `${REHEARSAL}${id.slice(VISITOR.length)}`;

export const REHEARSAL_OUTCOMES = [
  /** Everything up to the publish passed. */
  "would_publish",
  /** A visitor's request would now go to GitHub. Nothing is dispatched. */
  "would_hand_over",
  /** develop has the theme or another name of it, or it is on the block list. */
  "would_refuse",
] as const;
export type RehearsalOutcome = (typeof REHEARSAL_OUTCOMES)[number];
export type RefusalReason = "theme_not_new" | "theme_alias_published" | "theme_suppressed";

export interface RehearsalResult {
  outcome: RehearsalOutcome;
  reason: HandoffReason | RefusalReason | null;
  detail: string | null;
}

const PASSED_ON = [
  "take",
  "lookup",
  "heartbeat",
  "takeover",
  "stuck",
  "mark_stuck",
  "close_row",
] as const satisfies readonly RouteOp[];
export type RehearsalOp = (typeof PASSED_ON)[number] | "move" | "end";
export type RehearsalBackend = (
  op: RehearsalOp,
  body: Record<string, unknown>,
) => Promise<RouteReply>;

/** Counters of the visitors' route: absent for a rehearsal, never written. */
const VISITOR_COUNTERS = ["route:usage", "route:outcomes"];
const CODE_RE = /^[a-z0-9_]{1,64}$/;
const isCode = (v: unknown): v is string => typeof v === "string" && CODE_RE.test(v);

/** The storage as RouteLedger sees it for a rehearsal. Writes land after `fn`,
 * and not at all when `keep` says so. */
function rehearsalView(storage: LedgerStorage, keep: (reply: unknown) => boolean): LedgerStorage {
  const keyOf = (key: string) =>
    key.startsWith(INFLIGHT_KEY_PREFIX)
      ? `${INFLIGHT_KEY_PREFIX}${REHEARSAL_SLUG_MARK}${key.slice(INFLIGHT_KEY_PREFIX.length)}`
      : key;
  const wrap = (txn: LedgerTxn, writes: Array<() => Promise<unknown>>): LedgerTxn => ({
    get: async <T>(key: string) => {
      if (VISITOR_COUNTERS.includes(key)) return undefined;
      const value = await txn.get<T>(keyOf(key));
      return key.startsWith(REQUEST_INDEX_PREFIX) &&
        typeof value === "string" &&
        value.startsWith(REHEARSAL_SLUG_MARK)
        ? (value.slice(REHEARSAL_SLUG_MARK.length) as T)
        : value;
    },
    put: async (key, value) => {
      if (VISITOR_COUNTERS.includes(key)) return;
      const stored = key.startsWith(REQUEST_INDEX_PREFIX)
        ? `${REHEARSAL_SLUG_MARK}${value}`
        : key.startsWith(INFLIGHT_KEY_PREFIX)
          ? { ...(value as object), rehearsal: true }
          : value;
      writes.push(() => txn.put(keyOf(key), stored));
    },
    delete: async (key) => {
      writes.push(() => txn.delete(keyOf(key)));
    },
    // Every row, the visitors' included: one open request at a time.
    list: (options) => txn.list(options),
  });
  return {
    ...wrap(storage, []),
    transaction: (fn) =>
      storage.transaction(async (txn) => {
        const writes: Array<() => Promise<unknown>> = [];
        const reply = await fn(wrap(txn, writes));
        if (keep(reply)) for (const write of writes) await write();
        return reply;
      }),
  };
}

const refuse = (status: number, error: string, extra: Record<string, unknown> = {}) => ({
  status,
  body: { ok: false, error, ...extra },
});

export class RehearsalLedger {
  private readonly view: LedgerStorage;
  private readonly rules: RouteLedger;

  constructor(
    storage: LedgerStorage,
    private readonly now: () => number = () => Date.now(),
  ) {
    // A rehearsal the rules send to GitHub leaves no row: there is no run to follow.
    this.view = rehearsalView(
      storage,
      (reply) => (reply as Partial<RouteReply> | null)?.body?.route !== "github",
    );
    this.rules = new RouteLedger(this.view, now);
  }

  async handle(op: string, raw: unknown): Promise<RouteReply> {
    const b = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    if (!isRehearsalId(b.request_id)) return refuse(400, "invalid_request");
    const body = { ...b, request_id: visitorForm(b.request_id) };
    let reply: RouteReply;
    if (op === "end") reply = await this.end(body);
    else if (op === "move") {
      if (b.to !== "building" && b.to !== "verified") return refuse(400, "rehearsal_only");
      reply = await this.rules.handle(op, body);
    } else if ((PASSED_ON as readonly string[]).includes(op)) {
      reply = await this.rules.handle(op, body);
    } else return refuse(404, "unknown_op");
    const { request_id: id } = reply.body;
    return typeof id === "string"
      ? { ...reply, body: { ...reply.body, request_id: rehearsalForm(id) } }
      : reply;
  }

  /** Closes the row with what would have happened. Repeating it changes nothing. */
  private end(b: Record<string, unknown> & { request_id: string }): Promise<RouteReply> {
    const { epoch, state, outcome, reason = null, detail = null } = b;
    if (
      !REHEARSAL_OUTCOMES.includes(outcome as RehearsalOutcome) ||
      !(reason === null ? outcome === "would_publish" : isCode(reason)) ||
      !(detail === null || isCode(detail))
    )
      return Promise.resolve(refuse(400, "invalid_request"));
    return this.view.transaction(async (txn): Promise<RouteReply> => {
      const slug = await txn.get<string>(`${REQUEST_INDEX_PREFIX}${b.request_id}`);
      const key = `${INFLIGHT_KEY_PREFIX}${slug}`;
      const row = slug === undefined ? undefined : await txn.get<Record<string, unknown>>(key);
      if (row?.request_id !== b.request_id) return refuse(404, "no_row");
      if (row.epoch === epoch && row.phase === "closed" && row.result !== undefined)
        return { status: 200, body: { ok: true, changed: false, result: row.result } };
      // Never named: a success may only be claimed by a verified row.
      if (outcome === "would_publish" && state !== "verified")
        return refuse(400, "invalid_request");
      if (row.epoch !== epoch || row.phase !== state || row.phase === "closed")
        return refuse(409, "state_mismatch", { state: row.phase, epoch: row.epoch });
      const at = this.now();
      const { theme: _theme, stuck: _stuck, ...rest } = row;
      const result = { outcome, reason, detail, from: state, at };
      await txn.put(key, { ...rest, phase: "closed", result, expiresAt: at + INFLIGHT_TTL_MS });
      return { status: 200, body: { ok: true, changed: true, result } };
    });
  }
}
