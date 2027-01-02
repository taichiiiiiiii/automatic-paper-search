// #1194 (design 58 §7.2, §11 row 4b-1): every start of a Container takes a cost
// permit first. Two halves:
//
//  - the LEDGER, in the Durable Object of `shadow-0` (which also counts the day's
//    pairs): one row per permit, one storage value per UTC month. Synchronous
//    storage, so two starts never share the last of the month's money;
//  - the SLOT's side: the permits whose end the ledger has not confirmed yet are
//    kept in the slot's own object, so an eviction or a lost call loses nothing.
//
// A permit: held at the worst case → settled with the measured time and CPU once
// the stop is confirmed, or released when nothing was launched. The last two are final.
//
// The switch is the pipeline Worker's variable COST_PERMIT (a Worker secret, like
// PIPELINE_ENABLED): `off` / `record` / `enforce`. Not set, or anything else, is
// `off`, which reads and writes nothing. `record` only counts: it is never waited
// for and its failures are one log line. `enforce` refuses a start that could pass
// the ceiling, and every start while the ledger gives no answer.
//
// No row names a theme. It is an estimate that stops us, not Cloudflare's bill.

import {
  PIPELINE_CUSTOM_INSTANCES,
  PIPELINE_INSTANCE,
  PIPELINE_ROUTED_MAX_RUN_MS,
  type PipelineEnv,
  type PipelineInstance,
  type PipelineInstanceSize,
  type PipelineRunSpec,
} from "./container-env.js";
import {
  bootWatched,
  endEvidence,
  type PermitRefusal,
  PIPELINE_SETTLE_MS,
  type PipelineRunRecord,
  type StartPermit,
  withStepTimeout,
} from "./container-run.js";
import {
  ROUTED_REQUEST_TTL_MS,
  ROUTED_SOURCE_INSTANCE,
  ROUTED_VERIFY_INSTANCE,
} from "./routed-runs.js";

// ------------------------------------------------------------ the switch

export type CostPermitMode = "off" | "record" | "enforce";

export function readCostPermit(env: Pick<PipelineEnv, "COST_PERMIT">): {
  mode: CostPermitMode;
  setting: "missing" | "valid" | "invalid";
} {
  const v = env.COST_PERMIT;
  if (v === undefined) return { mode: "off", setting: "missing" };
  if (v === "off" || v === "record" || v === "enforce") return { mode: v, setting: "valid" };
  return { mode: "off", setting: "invalid" };
}

// ------------------------------------------------------------ the money

/**
 * The plan's fee included. Design 58 ties it to the number of lineages a month:
 * $6 with 15, $10 with 50. Only a PR changes it.
 */
export const COST_CEILING_USD = 6;
const PLAN_USD = 5;
/** developers.cloudflare.com/containers/platform/pricing/ (read 2027-01-02): what
 * a month includes, and the price of a second beyond it. */
const INCLUDED = { gib_s: 25 * 3600, vcpu_s: 375 * 60, gb_s: 200 * 3600 };
const USD = { gib_s: 0.0000025, vcpu_s: 0.00002, gb_s: 0.00000007 };

/** Cloudflare's own sizes; a new name without its numbers does not compile. */
const NAMED_SIZES: Record<
  Exclude<PipelineInstance, keyof typeof PIPELINE_CUSTOM_INSTANCES>,
  PipelineInstanceSize
> = {
  "standard-1": { vcpu: 0.5, memoryMib: 4_096, diskMb: 8_000 },
  "standard-3": { vcpu: 2, memoryMib: 8_192, diskMb: 16_000 },
  "standard-4": { vcpu: 4, memoryMib: 12_288, diskMb: 20_000 },
};
export const permitSize = (name: PipelineInstance): PipelineInstanceSize => ({
  ...{ ...NAMED_SIZES, ...PIPELINE_CUSTOM_INSTANCES }[name],
});

/** A size for a time. */
interface Load {
  size: PipelineInstanceSize;
  ms: number;
  /** A finished run's own CPU time (#1187), as it was measured. */
  cpu_ms?: number;
}
/** The measurement leaves out the run's last moments and the VM's own share. */
const CPU_MARGIN = 1.25;
/** Nothing usable was measured: the CPU counts as fully used. */
const cpuUnknown = ({ size, ms, cpu_ms }: Load) =>
  cpu_ms === undefined || !Number.isFinite(cpu_ms) || cpu_ms <= 0 || cpu_ms > size.vcpu * ms;
const cpuMs = (l: Load) =>
  cpuUnknown(l) ? l.size.vcpu * l.ms : Math.min(l.size.vcpu * l.ms, l.cpu_ms! * CPU_MARGIN);
interface Usage {
  gib_s: number;
  vcpu_s: number;
  gb_s: number;
}
const usageOf = (loads: readonly Load[]): Usage => {
  const u = { gib_s: 0, vcpu_s: 0, gb_s: 0 };
  for (const load of loads) {
    const { size, ms } = load;
    u.gib_s += (size.memoryMib / 1024) * (ms / 1000);
    u.vcpu_s += cpuMs(load) / 1000;
    u.gb_s += (size.diskMb / 1000) * (ms / 1000);
  }
  return u;
};
const UNITS = ["gib_s", "vcpu_s", "gb_s"] as const;
const usdOf = (u: Usage): number =>
  UNITS.reduce((sum, k) => sum + Math.max(0, u[k] - INCLUDED[k]) * USD[k], PLAN_USD);

/**
 * §7.2: the weekly jobs of the sample themes: an average month of 30-minute builds
 * and their 75-second checks, held from the first of the month. Scheduled runs use
 * this up first.
 */
const WEEKS = 365 / 12 / 7;
export const SCHEDULED_HOLD: readonly Load[] = [
  { size: permitSize("2cpu-4gib"), ms: WEEKS * 30 * 60_000 },
  { size: permitSize("4cpu-4gib"), ms: WEEKS * 75_000 },
];
/** Those jobs run on GitHub today, so nothing is held for them. The PR that moves
 * them here turns this on with its start path; a test ties the two together. */
export const WEEKLY_JOBS_ON_CLOUDFLARE: boolean = false;
const WEEKLY_HOLD = WEEKLY_JOBS_ON_CLOUDFLARE ? SCHEDULED_HOLD : [];

// ------------------------------------------------------------ the ledger

/** `expansion` and `scheduled` have no start path yet; the PR that adds one names its
 * kind. `private` has its rules (below, and #1203) and no caller. */
export const PERMIT_KINDS = [
  "visitor",
  "rehearsal",
  "operator",
  "expansion",
  "scheduled",
  "private",
] as const;
export type PermitKind = (typeof PERMIT_KINDS)[number];

/** What one start asks for. `ms` is its worst case. */
export interface PermitAsk extends Load {
  /** One per attempt: a run id starts once, but may be refused and try again. */
  id: string;
  kind: PermitKind;
  /** When the permit was asked for; its UTC month pays for the whole run. */
  at: number;
  /** The request a pair belongs to. */
  group?: string;
  /** The pair's second run, held with the first: accepted work is not cut in half. */
  follow?: Load;
  /** #1203: not a run, but the money of a private lineage, held when it is accepted.
   * Each run of its `group` uses one of these up (`part` of its row). */
  reserve?: readonly Load[];
}

interface PermitRow extends Omit<PermitAsk, "id"> {
  state: "held" | "settled" | "released";
  /** It passed the ceiling and ran all the same (`record`). */
  over?: true;
  /** Which of its reservation's loads this private run uses. */
  part?: number;
}
interface CostMonth {
  v: 1;
  rows: Record<string, PermitRow>;
  /** Starts refused for the ceiling (`enforce`). */
  refused: number;
}
export interface PermitKv {
  get(key: string): unknown;
  put(key: string, value: unknown): void;
}

export const COST_MONTH_PREFIX = "cost-month:";
/** One storage value holds at most 2 MB; a row is about 200 bytes. */
const MAX_ROWS = 5_000;

const monthOf = (at: number) => new Date(at).toISOString().slice(0, 7);
/** A private build waits for hours at most, its expansion included. */
const RESERVE_TTL_MS = 2 * 24 * 60 * 60_000;
/** The months a permit of this time can be in: its own, or its pair's. */
const monthsOf = ({ at, kind, reserve }: PermitAsk) => {
  const back =
    kind !== "private" ? ROUTED_REQUEST_TTL_MS : reserve === undefined ? RESERVE_TTL_MS : 0;
  return [...new Set([monthOf(at), monthOf(at - back)])];
};

/** Anything but a month this version wrote throws: unreadable is not empty. */
function readMonth(kv: PermitKv, month: string): CostMonth {
  const stored = kv.get(COST_MONTH_PREFIX + month);
  if (stored === undefined) return { v: 1, rows: {}, refused: 0 };
  const m = stored as Partial<CostMonth> | null;
  if (m?.v !== 1 || typeof m.rows !== "object" || m.rows === null || !Number.isInteger(m.refused))
    throw new TypeError("cost ledger unreadable");
  return m as CostMonth;
}

/** The follower's share is still held: not asked for yet, and it still may be. */
const followHeld = (row: PermitRow, rows: readonly PermitRow[], now: number) =>
  row.follow !== undefined &&
  row.state !== "released" &&
  now - row.at <= ROUTED_REQUEST_TTL_MS &&
  !rows.some((r) => r !== row && r.group === row.group && r.state !== "released");

/** #1203: what a private lineage may still start, by its index in `reserve`. */
const reserveLeft = (row: PermitRow, rows: readonly PermitRow[]): Array<[number, Load]> =>
  row.reserve === undefined || row.state !== "held"
    ? []
    : [...row.reserve.entries()].filter(
        ([i]) => !rows.some((r) => r.group === row.group && r.part === i && r.state !== "released"),
      );
/** The load a private run uses: of its own size, and not shorter than the run. */
const reservedFor = (ask: PermitAsk, rows: readonly PermitRow[]) =>
  rows
    .filter((r) => r.group === ask.group)
    .flatMap((r) => reserveLeft(r, rows))
    .find(([, l]) => JSON.stringify(l.size) === JSON.stringify(ask.size) && l.ms >= ask.ms)?.[0];

/** "Used + held + the scheduled jobs' share" (+ `extra`) in dollars. */
function countedUsd(
  m: CostMonth,
  now: number,
  weekly: readonly Load[],
  extra: readonly Load[] = [],
): number {
  const rows = Object.values(m.rows);
  const loads: Load[] = [...extra];
  for (const r of rows) {
    if (r.kind !== "scheduled") loads.push(r);
    if (r.follow !== undefined && followHeld(r, rows, now)) loads.push(r.follow);
    for (const [, load] of reserveLeft(r, rows)) loads.push(load);
  }
  const total = usageOf(loads);
  const scheduled = usageOf(rows.filter((r) => r.kind === "scheduled"));
  const hold = usageOf(weekly);
  for (const k of UNITS) total[k] += Math.max(scheduled[k], hold[k]);
  const usd = usdOf(total);
  if (!Number.isFinite(usd)) throw new TypeError("cost ledger unreadable");
  return usd;
}

/** Without what is only held: open runs, reservations and second runs to come. */
const finishedRows = (m: CostMonth): CostMonth["rows"] =>
  Object.fromEntries(
    Object.entries(m.rows)
      .filter(([, r]) => r.state !== "held")
      .map(([id, { follow: _, ...r }]) => [id, r]),
  );

const validLoad = (l: Load) =>
  [l.ms, l.size?.vcpu, l.size?.memoryMib, l.size?.diskMb].every(
    (n) => Number.isFinite(n) && n >= 0,
  );
function checkAsk(ask: PermitAsk): void {
  if (
    typeof ask.id !== "string" ||
    !PERMIT_KINDS.includes(ask.kind) ||
    !Number.isFinite(ask.at) ||
    !validLoad(ask) ||
    (ask.follow !== undefined && !validLoad(ask.follow)) ||
    (ask.reserve !== undefined && !ask.reserve.every(validLoad)) ||
    (ask.kind === "private" && typeof ask.group !== "string")
  )
    throw new TypeError("cost permit: bad ask");
}

/** Where the permit is, or belongs: its pair's month when that holds its share. */
function locate(kv: PermitKv, ask: PermitAsk) {
  const months = monthsOf(ask).map((name) => ({ name, m: readMonth(kv, name) }));
  const stored = months.find(({ m }) => Object.hasOwn(m.rows, ask.id));
  const pair = months.find(({ m }) => {
    const rows = Object.values(m.rows);
    return (
      ask.kind !== "private" &&
      ask.group !== undefined &&
      ask.follow === undefined &&
      rows.some((r) => r.group === ask.group && followHeld(r, rows, ask.at))
    );
  });
  // #1203: a private run belongs to its lineage's reservation.
  let part: number | undefined;
  const own =
    ask.kind !== "private" || ask.reserve !== undefined
      ? undefined
      : months.find(({ m }) => {
          part = reservedFor(ask, Object.values(m.rows));
          return part !== undefined;
        });
  const { name, m } = stored ?? pair ?? own ?? months[0]!;
  return {
    name,
    m,
    row: stored?.m.rows[ask.id],
    covered: pair !== undefined || own !== undefined,
    part: part === undefined ? {} : { part },
  };
}

const rowOf = ({ id: _id, ...ask }: PermitAsk, state: PermitRow["state"]): PermitRow => ({
  ...ask,
  state,
});
const save = (kv: PermitKv, name: string, m: CostMonth) => kv.put(COST_MONTH_PREFIX + name, m);
const addRow = (m: CostMonth, id: string, row: PermitRow) => {
  if (Object.keys(m.rows).length >= MAX_ROWS) throw new TypeError("cost ledger full");
  m.rows[id] = row;
};

export type PermitAnswer =
  | { ok: true }
  /** `cost_busy` (#1203, a private lineage only): there may be room once open work ends. */
  | { ok: false; error: "cost_ceiling" | "cost_busy" | "permit_closed" };

/** Holds the worst case. Repeating an ask changes nothing. */
export function takePermit(
  kv: PermitKv,
  ask: PermitAsk,
  enforce: boolean,
  now: number,
  weekly = WEEKLY_HOLD,
): PermitAnswer {
  checkAsk(ask);
  const { name, m, row, covered, part } = locate(kv, ask);
  if (row !== undefined)
    return row.state === "held" ? { ok: true } : { ok: false, error: "permit_closed" };
  // #1203: a private run was paid for when its request was accepted, or it does not start.
  if (ask.kind === "private" && ask.reserve === undefined && !covered)
    return { ok: false, error: "permit_closed" };
  const extra = [ask, ...(ask.follow ? [ask.follow] : []), ...(ask.reserve ?? [])];
  const over = !covered && countedUsd(m, now, weekly, extra) > COST_CEILING_USD;
  if (over && enforce) {
    m.refused += 1;
    save(kv, name, m);
    const busy =
      ask.reserve !== undefined &&
      countedUsd({ ...m, rows: finishedRows(m) }, now, weekly, extra) <= COST_CEILING_USD;
    return { ok: false, error: busy ? "cost_busy" : "cost_ceiling" };
  }
  addRow(m, ask.id, { ...rowOf(ask, "held"), ...part, ...(over ? { over: true as const } : {}) });
  save(kv, name, m);
  return { ok: true };
}

/** What became of a permit. `held` = still running past its worst case. */
export interface PermitNews {
  state: PermitRow["state"];
  ms: number;
  /** Only with `settled`. */
  cpu_ms?: number;
}

/**
 * Carries the whole ask, so a run whose ask was lost is counted all the same, and a
 * late ask finds its permit closed. Settled and released are final.
 */
export function reportPermit(kv: PermitKv, ask: PermitAsk, news: PermitNews): void {
  checkAsk({ ...ask, ms: news.ms });
  const { name, m, row, part } = locate(kv, ask);
  const cpu = news.cpu_ms === undefined ? {} : { cpu_ms: news.cpu_ms };
  if (row === undefined)
    addRow(m, ask.id, { ...rowOf(ask, news.state), ...part, ms: news.ms, ...cpu });
  else if (row.state !== "held") return;
  else {
    row.ms = news.state === "held" ? Math.max(row.ms, news.ms) : news.ms;
    row.state = news.state;
    Object.assign(row, cpu);
  }
  save(kv, name, m);
}

/**
 * #1203 (design 58 §7.2): the worst case of one private lineage: both runs of its
 * build and both of its expansion to their last minute, about $0.39. Design 58 has no
 * limit for the expansion yet; the PR that adds it starts nothing longer than this.
 */
export const PRIVATE_EXPANSION_MAX_MS = 30 * 60_000;
export const PRIVATE_RESERVE: readonly Load[] = [
  PIPELINE_ROUTED_MAX_RUN_MS,
  PRIVATE_EXPANSION_MAX_MS,
].flatMap((ms) =>
  [ROUTED_SOURCE_INSTANCE, ROUTED_VERIFY_INSTANCE].map((name) => ({
    size: permitSize(name),
    ms: ms + PIPELINE_SETTLE_MS,
  })),
);
/** `day` is the UTC day the lineage was accepted on: its month pays. */
export function privateReserve(buildId: string, day: string): PermitAsk {
  const at = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(at)) throw new TypeError("cost permit: bad day");
  const size = PRIVATE_RESERVE[0]!.size;
  // No run of its own: 0 ms.
  const ask = { id: `reserve.${buildId}`, kind: "private" as const, group: buildId };
  return { ...ask, at, size, ms: 0, reserve: PRIVATE_RESERVE };
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;

/** Numbers only: no id, no request, no theme. This month, then the last one; one
 * that can not be read does not hide the other. */
export function viewPermits(kv: PermitKv, now: number, weekly = WEEKLY_HOLD) {
  const first = new Date(now);
  const before = Date.UTC(first.getUTCFullYear(), first.getUTCMonth() - 1, 1);
  return [monthOf(now), monthOf(before)].map((month) => {
    try {
      return viewMonth(kv, month, now, weekly);
    } catch {
      return { month, error: "unreadable" as const };
    }
  });
}

function viewMonth(kv: PermitKv, month: string, now: number, weekly: readonly Load[]) {
  const m = readMonth(kv, month);
  const all = Object.values(m.rows);
  const rows = all.filter((r) => r.reserve === undefined);
  const settled = rows.filter((r) => r.state === "settled");
  const held = rows.filter((r) => r.state === "held");
  const open = all.filter((r) => r.state === "held");
  const u = usageOf(settled);
  return {
    month,
    ceiling_usd: COST_CEILING_USD,
    /** What the ceiling is compared with. */
    counted_usd: round(countedUsd(m, now, weekly)),
    /** The finished runs alone, with the plan's fee. */
    settled_usd: round(usdOf(u)),
    settled: {
      gib_h: round(u.gib_s / 3600),
      vcpu_min: round(u.vcpu_s / 60),
      gb_h: round(u.gb_s / 3600),
    },
    runs: Object.fromEntries(
      PERMIT_KINDS.map((kind) => {
        const count = (list: PermitRow[]) => list.filter((r) => r.kind === kind).length;
        return [kind, { held: count(held), settled: count(settled) }];
      }),
    ),
    /** Finished runs whose CPU counts as fully used. */
    cpu_unknown: settled.filter(cpuUnknown).length,
    never_started: rows.filter((r) => r.state === "released").length,
    oldest_held_at: open.length === 0 ? null : Math.min(...open.map((r) => r.at)),
    would_refuse: all.filter((r) => r.over).length,
    refused: m.refused,
  };
}

// ------------------------------------------------------------ the slot's side

/** shadow-0's object, asked by both slots. */
export interface PermitLedger {
  costTake(ask: PermitAsk, enforce: boolean): Promise<PermitAnswer>;
  costReport(ask: PermitAsk, news: PermitNews): Promise<void>;
}

/** A permit the ledger has not confirmed the end of. */
interface OpenPermit {
  ask: PermitAsk;
  run_id: string;
  /** When its Container was launched; absent = it was not. */
  started_at?: number;
  /** When it was last seen running after its end had been recorded. */
  ran_on_at?: number;
  news?: PermitNews;
}
export const OPEN_PERMITS_KEY = "cost-open";
/** `enforce`: how long a start waits for the ledger before it is refused. */
export const PERMIT_ANSWER_TIMEOUT_MS = 5_000;

export function permitAsk(
  spec: PipelineRunSpec,
  ceilingMs: number,
  at: number,
  attempt: string,
): PermitAsk {
  const { routed, gate } = spec;
  // A run is destroyed by the alarm at its ceiling, which looks every SETTLE_MS.
  const worst = (name: PipelineInstance, ms: number): Load => ({
    size: permitSize(name),
    ms: ms + PIPELINE_SETTLE_MS,
  });
  return {
    id: `${spec.runId}.${attempt}`,
    kind:
      routed === undefined
        ? "operator"
        : routed.private === true
          ? "private"
          : routed.request_id.startsWith("rehearsal-")
            ? "rehearsal"
            : "visitor",
    at,
    ...worst(spec.instance ?? PIPELINE_INSTANCE, ceilingMs),
    ...(routed !== undefined ? { group: routed.request_id } : {}),
    ...(routed !== undefined && routed.private !== true && gate?.mode === "candidate"
      ? { follow: worst(ROUTED_VERIFY_INSTANCE, PIPELINE_ROUTED_MAX_RUN_MS) }
      : {}),
  };
}

/** What the slot knows of a permit's run; null = nothing new. */
function newsOf(
  p: OpenPermit,
  slot: { record: PipelineRunRecord | null; running: boolean; starting?: string; now: number },
): PermitNews | null {
  const { now } = slot;
  if (slot.starting === p.run_id) return null;
  const record = slot.record?.runId === p.run_id ? slot.record : null;
  const started = p.started_at ?? record?.startedAt;
  if (started === undefined) return { state: "released", ms: 0 };
  const settled = (end: number, cpu_ms?: number): PermitNews => ({
    state: "settled",
    ms: Math.min(Math.max(0, end - started), p.ask.ms),
    ...(cpu_ms === undefined ? {} : { cpu_ms }),
  });
  // Read right before the process ends, so only good for a run that ended itself.
  const cpu = record?.summary?.timing?.usage?.cpu_ms;
  // Its end was never seen here (the switch was off, or it was given up as never
  // booted) and the slot moved on: the worst case stands.
  if (record === null) return settled(Number.POSITIVE_INFINITY);
  // A recorded end is no proof: stop and the ceiling write it BEFORE they destroy,
  // and monitor() can fail while the Container goes on.
  if (slot.running)
    return now - started > p.ask.ms
      ? { state: "held", ms: now - started + PIPELINE_SETTLE_MS }
      : null;
  if (record.endedAt === undefined) return endEvidence(record, now) ? settled(now, cpu) : null;
  if (record.outcome !== "stopped" && record.outcome !== "timed_out") {
    const end = Math.max(record.endedAt, p.ran_on_at ?? 0);
    return settled(end, end - record.endedAt > PIPELINE_SETTLE_MS ? undefined : cpu);
  }
  if (bootWatched(record, now)) return null;
  return settled(record.stoppedUnconfirmedAt === undefined ? now : Number.POSITIVE_INFINITY);
}

/** One slot's permits. The state is in storage: an instance lives for one call. */
export class SlotPermits implements StartPermit {
  private current: string | null = null;

  constructor(
    private readonly deps: {
      mode: Exclude<CostPermitMode, "off">;
      kv: PermitKv;
      ledger: () => PermitLedger;
      slot: () => Promise<{
        record: PipelineRunRecord | null;
        running: boolean;
        starting?: string;
      }>;
      /** Keeps the object alive for work nobody waits for. */
      background: (work: Promise<unknown>) => void;
      now: () => number;
      attempt: () => string;
      log: (line: string) => void;
      answerTimeoutMs?: number;
    },
  ) {}

  async take(
    spec: PipelineRunSpec,
    ceilingMs: number,
    prior: PipelineRunRecord | null,
  ): Promise<PermitRefusal | null> {
    const { deps } = this;
    const enforce = deps.mode === "enforce";
    let ask: PermitAsk;
    try {
      const now = deps.now();
      ask = permitAsk(spec, ceilingMs, now, deps.attempt());
      this.edit((open) => {
        // The start is about to replace `prior`: last chance to see its end.
        this.look(open, { record: prior, running: false, now });
        open.push({ ask, run_id: spec.runId });
      });
      this.current = ask.id;
    } catch (error) {
      this.failed("not stored", error);
      return enforce ? unavailable() : null;
    }
    if (!enforce) {
      this.sweepLater();
      this.spawn(async () => void (await deps.ledger().costTake(ask, false)));
      return null;
    }
    try {
      const answer = await withStepTimeout(
        // Inside a promise: a missing binding is a refusal too.
        (async () => {
          // What finished is counted as measured before this one asks for room.
          await this.sweep().catch((error: unknown) => this.failed("not reported", error));
          return deps.ledger().costTake(ask, true);
        })(),
        deps.answerTimeoutMs ?? PERMIT_ANSWER_TIMEOUT_MS,
        "cost permit",
      );
      if (answer.ok === true) return null;
      this.released();
      return answer.error === "cost_ceiling"
        ? { status: 429, body: { ok: false, error: "cost_ceiling" } }
        : unavailable();
    } catch (error) {
      // The ledger may have counted it: the release goes after it.
      this.failed("no answer", error);
      this.released();
      return unavailable();
    }
  }

  launched(startedAt: number): void {
    this.mark((p) => {
      p.started_at = startedAt;
    });
  }

  /** Nothing was launched. */
  released(): void {
    this.mark((p) => {
      p.news = { state: "released", ms: 0 };
    });
    this.sweepLater();
  }

  ended(): void {
    this.sweepLater();
  }

  sweepLater(): void {
    this.spawn(() => this.sweep());
  }

  /** Looks at the slot, then tells the ledger what it has not confirmed yet. */
  async sweep(): Promise<void> {
    const { deps } = this;
    if (this.read().length === 0) return;
    const slot = await deps.slot();
    let news: OpenPermit[] = [];
    this.edit((open) => {
      this.look(open, { ...slot, now: deps.now() });
      news = open.filter((p) => p.news !== undefined);
    });
    // One that the ledger never accepts must not keep back the others.
    const errors: unknown[] = [];
    for (const p of news) {
      try {
        await deps.ledger().costReport(p.ask, p.news!);
        this.edit((open) => {
          const i = open.findIndex((o) => o.ask.id === p.ask.id);
          if (i < 0) return;
          if (p.news!.state !== "held") open.splice(i, 1);
          else if (open[i]!.news?.state === "held") delete open[i]!.news;
        });
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
  }

  private look(open: OpenPermit[], slot: Parameters<typeof newsOf>[1]): void {
    for (const p of open) {
      if (p.news !== undefined && p.news.state !== "held") continue;
      if (slot.running && slot.record?.runId === p.run_id && slot.record.endedAt !== undefined)
        p.ran_on_at = slot.now;
      const news = newsOf(p, slot);
      if (news === null) continue;
      p.news = news;
      if (news.state === "held") p.ask.ms = news.ms;
    }
  }

  private read(): OpenPermit[] {
    const stored = this.deps.kv.get(OPEN_PERMITS_KEY);
    if (stored === undefined) return [];
    if (!Array.isArray(stored)) throw new TypeError("open permits unreadable");
    return stored as OpenPermit[];
  }

  /** Read, change, write without an await in between. Every poll of a run comes
   * here, so nothing is written when nothing changed. */
  private edit(change: (open: OpenPermit[]) => void): void {
    const open = this.read();
    const before = JSON.stringify(open);
    change(open);
    if (JSON.stringify(open) !== before) this.deps.kv.put(OPEN_PERMITS_KEY, open);
  }

  private mark(change: (p: OpenPermit) => void): void {
    try {
      this.edit((open) => {
        const p = open.find((o) => o.ask.id === this.current);
        if (p !== undefined) change(p);
      });
    } catch (error) {
      this.failed("not marked", error);
    }
  }

  private spawn(work: () => Promise<void>): void {
    try {
      this.deps.background(
        Promise.resolve()
          .then(work)
          .catch((error: unknown) => this.failed("not reported", error)),
      );
    } catch (error) {
      this.failed("not reported", error);
    }
  }

  private failed(what: string, error: unknown): void {
    this.deps.log(
      `pipeline: cost permit ${what} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

const unavailable = (): PermitRefusal => ({
  status: 503,
  body: { ok: false, error: "cost_permit_unavailable" },
});
