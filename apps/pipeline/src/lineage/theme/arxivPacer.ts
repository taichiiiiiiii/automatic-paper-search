/**
 * #605: one pacer for every request to arxiv.org in a process.
 *
 * arXiv's robots.txt asks for `Crawl-delay: 15`. Before #605 each
 * `ArxivHtmlContextSource` kept its own "last request" time, so two sources
 * in one process (the auto-expand retry builds a second one) or a
 * prefetcher next to the demand path could start requests closer than
 * 15 s. Every arxiv.org request now goes through an {@link ArxivPacer}:
 *
 *  - one request at a time (the next one starts only after the previous one
 *    has finished), and at least `delayMs` between the STARTS of any two
 *    requests;
 *  - demand requests (a pair is being classified now) go before queued
 *    prefetch requests; a prefetch that is waiting out the delay yields its
 *    turn when a demand request arrives, so speculative work never delays a
 *    decision by more than the spacing itself;
 *  - a queued request can be promoted (its result is needed now) or
 *    cancelled (not started yet).
 *
 * The process pacer ({@link processArxivPacer}) also records the start time
 * of its last request in a stamp file, so sequential CLI processes on one
 * runner (the regen loop builds one theme per process) keep the spacing
 * across process boundaries too.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type PacerGate, processPacerGate } from "../shared/pacerClient.js";

/** arXiv robots.txt `Crawl-delay: 15` (seconds), as milliseconds. */
export const ARXIV_CRAWL_DELAY_MS = 15_000;

/** #742 PR2b: a global Pacer slot handed from one request to the next is
 * used only this soon after the gate granted it (both run in the same
 * tick); later it is dropped (it stays counted as sent) and the next
 * request asks the gate again. */
export const GATE_HANDOFF_MAX_MS = 50;

export const PRIORITY_DEMAND = 0;
export const PRIORITY_PREFETCH = 1;

export interface ArxivPacerDeps {
  sleep: (ms: number) => Promise<void>;
  /** Milliseconds; only differences are used (wall clock with a stamp file). */
  clock: () => number;
  delayMs: number;
  /** Persist / read the last request start (process pacer only). */
  stampPath?: string | null;
  /** #742: the global Pacer (design 56 §1.5), asked after this pacer's own
   * spacing and before the request starts; `null`/omitted = off. */
  gate?: PacerGate | null;
}

export type TicketState = "queued" | "started" | "done" | "cancelled";

/** A queued request: `promote()` makes it a demand request, `cancel()`
 * drops it if it has not started (its promise then resolves to `null`). */
export interface ArxivTicket<T> {
  readonly promise: Promise<T | null>;
  promote(): void;
  cancel(): void;
  /** `queued` until its request starts, then `started`, then `done`. */
  state(): TicketState;
}

interface Waiter {
  priority: number;
  seq: number;
  grant: () => void;
}

export class ArxivPacer {
  private readonly deps: ArxivPacerDeps;
  private lastStart: number | null = null;
  private busy = false;
  private readonly waiters: Waiter[] = [];
  private seq = 0;
  /** #742 PR2b: when a global slot was handed over (a prefetch yielded to
   * a demand, or a ticket was cancelled, right after the gate). */
  private handedSlotAt: number | null = null;
  /** Number of requests started through this pacer (telemetry / tests). */
  started = 0;

  constructor(deps: ArxivPacerDeps) {
    this.deps = deps;
  }

  get delayMs(): number {
    return this.deps.delayMs;
  }

  /** Run `fn` (one arxiv.org request) under the pacer. */
  run<T>(
    fn: () => Promise<T>,
    priority = PRIORITY_DEMAND,
    onSlot?: (held: boolean) => void,
  ): Promise<T> {
    return this.schedule(fn, priority, onSlot).promise as Promise<T>;
  }

  /** Queue `fn`; see {@link ArxivTicket}. `fn` returning `null` is allowed
   * (e.g. a prefetch that decides not to run after all). `onSlot` (#1152,
   * timing only) hears `true` when this request holds its slot (the global
   * one when the gate is on) and `false` when it hands the slot on. */
  schedule<T>(
    fn: () => Promise<T | null>,
    priority = PRIORITY_PREFETCH,
    onSlot?: (held: boolean) => void,
  ): ArxivTicket<T> {
    const st: { v: TicketState } = { v: "queued" };
    // A function, not `st.v === …` inline: `cancel()` changes it across awaits.
    const isCancelled = (): boolean => st.v === "cancelled";
    const waiter: Waiter = { priority, seq: this.seq++, grant: () => {} };
    const settle: { cancelled: () => void } = { cancelled: () => {} };
    const promise = new Promise<T | null>((resolve, reject) => {
      settle.cancelled = () => resolve(null);
      const go = async (): Promise<void> => {
        await this.acquire(waiter);
        if (isCancelled()) {
          this.release();
          return;
        }
        try {
          const gate = this.deps.gate ?? null;
          let handed = false;
          for (;;) {
            // Wait out the spacing; a prefetch yields to a demand that
            // arrived meanwhile (re-queued at its own priority).
            for (;;) {
              const wait = this.waitMs();
              if (wait > 0) await this.deps.sleep(wait);
              if (isCancelled()) return;
              if (waiter.priority > PRIORITY_DEMAND && this.hasWaiterAbove(waiter.priority)) {
                this.release();
                await this.acquire(waiter);
                if (isCancelled()) return;
                continue;
              }
              if (this.waitMs() > 0) continue;
              break;
            }
            // #742: the global slot (all runs). The request's own timeout
            // starts in `fn`, after this wait.
            handed = gate !== null && this.takeHandedSlot();
            if (gate === null || handed) break;
            await gate.acquire("arxiv");
            onSlot?.(true);
            if (isCancelled()) {
              // Not sent: the next request may use the slot right away.
              this.handedSlotAt = this.deps.clock();
              return;
            }
            // This pacer's lock was held during the gate wait: a demand
            // that arrived meanwhile goes first, on this very slot (no
            // second gate wait); the prefetch queues again.
            if (waiter.priority > PRIORITY_DEMAND && this.hasWaiterAbove(waiter.priority)) {
              this.handedSlotAt = this.deps.clock();
              onSlot?.(false);
              this.release();
              await this.acquire(waiter);
              if (isCancelled()) return;
              continue;
            }
            break;
          }
          if (gate === null || handed) onSlot?.(true);
          st.v = "started";
          this.markStart();
          resolve(await fn());
        } catch (exc) {
          reject(exc);
        } finally {
          if (!isCancelled()) st.v = "done";
          this.release();
        }
      };
      void go();
    });
    return {
      promise,
      promote: () => {
        if (waiter.priority !== PRIORITY_DEMAND) {
          waiter.priority = PRIORITY_DEMAND;
        }
      },
      cancel: () => {
        if (st.v !== "queued") return;
        st.v = "cancelled";
        settle.cancelled();
      },
      state: () => st.v,
    };
  }

  /** #669: ms until the spacing allows the next request (0 = now). */
  nextSlotInMs(): number {
    return Math.max(0, this.waitMs());
  }

  private waitMs(): number {
    const last = this.lastStartMs();
    if (last === null) return 0;
    return last + this.deps.delayMs - this.deps.clock();
  }

  private lastStartMs(): number | null {
    const path = this.deps.stampPath ?? null;
    if (path === null) return this.lastStart;
    let stamped: number | null = null;
    try {
      const v = Number(readFileSync(path, "utf8").trim());
      stamped = Number.isFinite(v) ? v : null;
    } catch {
      stamped = null;
    }
    if (stamped === null) return this.lastStart;
    // A stamp "in the future" (clock skew) waits at most one delay.
    stamped = Math.min(stamped, this.deps.clock());
    return this.lastStart === null ? stamped : Math.max(this.lastStart, stamped);
  }

  private markStart(): void {
    this.lastStart = this.deps.clock();
    this.started += 1;
    const path = this.deps.stampPath ?? null;
    if (path === null) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${this.lastStart}\n`);
    } catch {
      // The in-process spacing still holds; the stamp is best effort.
    }
  }

  /** Takes a global slot handed over within {@link GATE_HANDOFF_MAX_MS}
   * (the next request runs in the same tick, so it is not late). */
  private takeHandedSlot(): boolean {
    const at = this.handedSlotAt;
    this.handedSlotAt = null;
    return at !== null && this.deps.clock() - at <= GATE_HANDOFF_MAX_MS;
  }

  private hasWaiterAbove(priority: number): boolean {
    return this.waiters.some((w) => w.priority < priority);
  }

  private acquire(w: Waiter): Promise<void> {
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      w.grant = resolve;
      this.waiters.push(w);
    });
  }

  private release(): void {
    if (this.waiters.length === 0) {
      this.busy = false;
      return;
    }
    let best = 0;
    for (let i = 1; i < this.waiters.length; i++) {
      const a = this.waiters[i] as Waiter;
      const b = this.waiters[best] as Waiter;
      if (a.priority < b.priority || (a.priority === b.priority && a.seq < b.seq)) best = i;
    }
    const [next] = this.waiters.splice(best, 1);
    (next as Waiter).grant();
  }
}

let processPacer: ArxivPacer | null = null;

/** The stamp file shared by sequential processes on one machine. */
export function arxivStampPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(env.RUNNER_TEMP || tmpdir(), "paperpilot-arxiv-last-request");
}

/**
 * The pacer every production arxiv.org caller in this process shares
 * (wall clock, real timers, the stamp file, {@link ARXIV_CRAWL_DELAY_MS},
 * and the global Pacer when the environment configures it, #742).
 * Created on first use.
 */
export function processArxivPacer(): ArxivPacer {
  processPacer ??= new ArxivPacer({
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    clock: () => Date.now(),
    delayMs: ARXIV_CRAWL_DELAY_MS,
    stampPath: arxivStampPath(),
    // #742: on only when PAPERPILOT_PACER_URL and _TOKEN are set.
    gate: processPacerGate(),
  });
  return processPacer;
}
