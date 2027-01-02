/**
 * #570: where a pipeline run's time went, for its run summary. Numbers only,
 * under fixed names: the parsers copy known keys and drop everything else, so
 * no string (URL, key, header value) can ride along. Observation only: no
 * gate, exit code or published byte depends on it.
 *
 * One definition for the writer (apps/pipeline theme CLI + Container wrapper)
 * and the reader (apps/api run-result.ts).
 */

/** The theme CLI's stages, wall ms between marks (`rest` = after the last). */
export const CLI_PHASES = [
  "seeds",
  "ancestors",
  "descendants",
  "cross_node",
  "influential_classics",
  // #1206: the walk is done and only the arXiv pages read beside it are still on
  // their way (absent when the walk waited for each page itself). The phases
  // before it add up to the earliest moment a first view could start.
  "arxiv_wait",
  "rest",
] as const;
export type CliPhase = (typeof CLI_PHASES)[number];

/**
 * #1037: added after the first Container images (an older Worker's parser
 * drops them, it copies known keys only; an older image sends none):
 *  - `arxiv_last_request_ms`: when the last arxiv.org request was sent, ms
 *    since the first build's start (the origin of `phases_ms`); with
 *    several builds (auto-expand) the latest, not a sum;
 *  - the S2 reference-list read-ahead (#669), only when it ran: `used`
 *    (hits: the walk took its answer), `missed` (the walk reached a queued
 *    job first and asked itself), `unused` (answers fetched but never used:
 *    wasted or aborted), `extra` (requests of those unused answers = what
 *    the read-ahead added to S2's load), `early_used` (hits of the jobs
 *    queued early for the descendants pass).
 *  - #1206: `s2_walk_ms`: wall time the walk itself stood in Semantic Scholar
 *    lookups (spacing, requests, back-off, waiting for a read-ahead answer),
 *    never an arXiv wait (`arxiv_blocked_ms` is the walk's, in both orders).
 * The wrapper drops them first when a summary would exceed the body cap.
 */
export const CLI_TIMING_FIELDS_1037 = [
  "arxiv_last_request_ms",
  "s2_readahead_used",
  "s2_readahead_missed",
  "s2_readahead_unused",
  "s2_readahead_extra",
  "s2_readahead_early_used",
  "s2_walk_ms",
] as const;

/** #1037: counters that are a moment, combined by max (not summed). */
export const CLI_TIMING_LATEST = ["arxiv_last_request_ms"] as const;

/**
 * Counts and ms. The `*_ms` counters of one API are summed over its requests
 * (parallel ones add up), so they can exceed the wall time of the phases.
 * S2 counts cover the citation walk, its read-ahead (`s2_readahead_429`,
 * answers never used) and the abstract fallback; not the citation-count pass.
 */
export const CLI_TIMING_COUNTERS = [
  "s2_requests",
  "s2_429",
  "s2_readahead_429",
  "s2_pace_wait_ms",
  "s2_backoff_429_ms",
  "s2_backoff_other_ms",
  "s2_http_ms",
  "s2_fallback_429",
  "s2_fallback_wait_ms",
  "arxiv_pages",
  "arxiv_http_ms",
  "arxiv_blocked_ms",
  "arxiv_pacer_wait_ms",
  "openalex_calls",
  "openalex_429",
  "openalex_ms",
  "embedding_texts",
  "embedding_ms",
  ...CLI_TIMING_FIELDS_1037,
] as const;
export type CliTimingCounter = (typeof CLI_TIMING_COUNTERS)[number];

export type CliTiming = { phases_ms?: Partial<Record<CliPhase, number>> } & Partial<
  Record<CliTimingCounter, number>
>;

export const GATE_STAGES = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10"] as const;
export type GateStage = (typeof GATE_STAGES)[number];
export type GateStages = Partial<Record<GateStage, number>>;

/**
 * #1187: what the run's Container used, from its cgroup, read once right before
 * the summary: the memory peak (page cache included), the size it really got,
 * the CPU time of all its processes, and the processes the kernel killed for
 * memory. A file that can not be read leaves its field out.
 */
export const RUN_USAGE_FIELDS = [
  "memory_peak_mib",
  "memory_limit_mib",
  "cpu_ms",
  "oom_kills",
] as const;
export type RunUsage = Partial<Record<(typeof RUN_USAGE_FIELDS)[number], number>>;

export interface RunTiming {
  cli?: CliTiming;
  gate_stages_ms?: GateStages;
  /**
   * #1061: the vitest workers G8 ran with in the Container (the cgroup's
   * usable CPUs, bounded; else vitest's default). Added after the first
   * images: an older Worker's parser drops it, an older image sends none.
   */
  gate_vitest_workers?: number;
  /** #1187: added later still; older Workers drop it, older images send none. */
  usage?: RunUsage;
}

/** Larger than any run in ms or any request count: not a measurement. */
const MAX_VALUE = 1_000_000_000;

function object(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function numbers<K extends string>(
  value: unknown,
  keys: readonly K[],
): Partial<Record<K, number>> | null {
  const v = object(value);
  if (v === null) return null;
  const out: Partial<Record<K, number>> = {};
  let n = 0;
  for (const k of keys) {
    const x = Object.hasOwn(v, k) ? v[k] : undefined;
    if (typeof x !== "number" || !Number.isFinite(x) || x < 0 || x > MAX_VALUE) continue;
    out[k] = Math.round(x);
    n += 1;
  }
  return n > 0 ? out : null;
}

export function parseGateStages(value: unknown): GateStages | null {
  return numbers(value, GATE_STAGES);
}

export function parseCliTiming(value: unknown): CliTiming | null {
  const v = object(value);
  if (v === null) return null;
  const phases = numbers(v.phases_ms, CLI_PHASES);
  const counters = numbers(v, CLI_TIMING_COUNTERS);
  if (phases === null && counters === null) return null;
  return { ...(phases !== null ? { phases_ms: phases } : {}), ...counters };
}

export function parseRunUsage(value: unknown): RunUsage | null {
  return numbers(value, RUN_USAGE_FIELDS);
}

export function parseRunTiming(value: unknown): RunTiming | null {
  const v = object(value);
  if (v === null) return null;
  const cli = parseCliTiming(v.cli);
  const gate = parseGateStages(v.gate_stages_ms);
  const w = v.gate_vitest_workers;
  const workers = typeof w === "number" && Number.isInteger(w) && w >= 1 && w <= 64 ? w : null;
  const usage = parseRunUsage(v.usage);
  if (cli === null && gate === null && workers === null && usage === null) return null;
  return {
    ...(cli !== null ? { cli } : {}),
    ...(gate !== null ? { gate_stages_ms: gate } : {}),
    ...(workers !== null ? { gate_vitest_workers: workers } : {}),
    ...(usage !== null ? { usage } : {}),
  };
}
