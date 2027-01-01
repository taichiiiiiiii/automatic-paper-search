/**
 * #570: collects where a theme build's time went, for the CLI's
 * `--result-json` (`timing`) and from there the Container run summary
 * (`@paperpilot/core/run-timing`). Observation only: nothing reads it to
 * decide, and it never touches the published lineage.
 *
 * build.ts marks its stages and registers probes over the counters its
 * sources already keep; the values are read when the CLI writes the result,
 * so a failed build still reports what it got to. A second build attempt
 * (auto-expand) adds to the same totals.
 */
import { performance } from "node:perf_hooks";
import {
  CLI_PHASES,
  CLI_TIMING_COUNTERS,
  CLI_TIMING_LATEST,
  type CliPhase,
  type CliTiming,
  type CliTimingCounter,
  parseCliTiming,
} from "@paperpilot/core/run-timing";
import type { ArxivRequestTimes } from "./arxivHtmlSource.js";

/** `elapsedMs`: ms since the first build's start on the collector's clock
 * (#1037, for a moment such as the last arXiv request; `undefined` before
 * any build started). */
export type TimingProbe = (elapsedMs?: number) => Partial<Record<CliTimingCounter, number>>;

/** #1152: one arxiv.org request that got a pacer slot, ms since the first
 * build's start; numbers and fixed words only (no id, URL or content). */
export interface ArxivRequestRow {
  why: "demand" | "prefetch";
  queued_ms: number;
  reserved_ms: number;
  sent_ms: number | null;
  finished_ms: number | null;
  status: number | null;
  used: boolean;
}

/** Rows written at most (a build reads 40 pages at most by default). */
export const ARXIV_REQUEST_ROWS_MAX = 200;

/** `times` (on a clock that reads `nowMs` now) as rows, in slot order; a
 * request dropped before it held a slot cost nothing and is left out. */
export function arxivRequestRows(
  times: readonly ArxivRequestTimes[],
  nowMs: number,
  elapsedMs: number,
): ArxivRequestRow[] {
  const at = (t: number): number => Math.max(0, Math.round(elapsedMs - (nowMs - t)));
  return times
    .flatMap((t) =>
      t.reservedAt === null
        ? []
        : [
            {
              why: t.why,
              queued_ms: at(t.queuedAt),
              reserved_ms: at(t.reservedAt),
              sent_ms: t.sentAt === null ? null : at(t.sentAt),
              finished_ms: t.finishedAt === null ? null : at(t.finishedAt),
              status: t.status,
              used: t.used,
            },
          ],
    )
    .sort((a, b) => a.reserved_ms - b.reserved_ms);
}

export class RunTimingCollector {
  private last: number | null = null;
  /** #1037: the first build's start (the origin of `elapsedMs`). */
  private first: number | null = null;
  private readonly phases: Partial<Record<CliPhase, number>> = {};
  private readonly probes: TimingProbe[] = [];
  private readonly arxivRows: Array<(elapsedMs: number) => ArxivRequestRow[]> = [];

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** A build's start. A later attempt first closes what the previous one
   * left open as `rest`, so it is not counted to the new attempt's seeds. */
  start(): void {
    if (this.last === null) {
      this.last = this.now();
      this.first = this.last;
    } else this.mark("rest");
  }

  /** The time since the previous mark belongs to `phase`. */
  mark(phase: CliPhase): void {
    if (this.last === null) return;
    const at = this.now();
    this.phases[phase] = (this.phases[phase] ?? 0) + (at - this.last);
    this.last = at;
  }

  addProbe(probe: TimingProbe): void {
    this.probes.push(probe);
  }

  /** #1152: a source of per-request arXiv rows, read with the result. */
  addArxivRows(rows: (elapsedMs: number) => ArxivRequestRow[]): void {
    this.arxivRows.push(rows);
  }

  /** #1152: every build attempt's arXiv requests, in slot order. */
  arxivRequests(): ArxivRequestRow[] {
    if (this.first === null) return [];
    const elapsedMs = this.now() - this.first;
    return this.arxivRows
      .flatMap((rows) => {
        try {
          return rows(elapsedMs);
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.reserved_ms - b.reserved_ms)
      .slice(0, ARXIV_REQUEST_ROWS_MAX);
  }

  /** Null when no build started. Does not end the running stage. */
  snapshot(): CliTiming | null {
    if (this.last === null) return null;
    const now = this.now();
    const phases = { ...this.phases };
    phases.rest = (phases.rest ?? 0) + (now - this.last);
    const elapsedMs = now - (this.first ?? this.last);
    const totals: Partial<Record<CliTimingCounter, number>> = {};
    for (const probe of this.probes) {
      let values: ReturnType<TimingProbe>;
      try {
        values = probe(elapsedMs);
      } catch {
        continue;
      }
      for (const k of CLI_TIMING_COUNTERS) {
        const v = values[k];
        if (v === undefined) continue;
        // #1037: a moment (the last arXiv request) is the latest, not a sum.
        totals[k] = (CLI_TIMING_LATEST as readonly string[]).includes(k)
          ? Math.max(totals[k] ?? 0, v)
          : (totals[k] ?? 0) + v;
      }
    }
    return parseCliTiming({
      ...totals,
      phases_ms: Object.fromEntries(
        CLI_PHASES.filter((p) => phases[p] !== undefined).map((p) => [p, phases[p]]),
      ),
    });
  }
}
