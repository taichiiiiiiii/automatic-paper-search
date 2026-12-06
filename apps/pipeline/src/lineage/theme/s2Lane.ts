/**
 * #669: one lane for every Semantic Scholar request of a theme build.
 *
 * The S2 pacer (`S2CitationSource.paceGap`) keeps >= `interval` between two
 * sends, but it only worked because every caller was sequential. The
 * reference-list read-ahead (#669) runs beside the BFS walk, so each send
 * (pacer wait + request + body) now holds this lane: at most one S2
 * request is in flight from the citation source, and a waiting walk
 * request always goes before a waiting read-ahead request. Backoff sleeps
 * after a 429 / 5xx are taken outside the lane.
 */

/** The BFS walk and the other S2 callers (`pace()`): served first. */
export const LANE_WALK = 0;
/** The read-ahead: only when no walk request is waiting. */
export const LANE_READ_AHEAD = 1;

interface Waiter {
  priority: number;
  seq: number;
  grant: () => void;
}

export class S2Lane {
  private busy = false;
  private seq = 0;
  private readonly waiting: Waiter[] = [];

  /** Resolves with a release function once the lane is ours. */
  acquire(priority: number): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = () => {
        this.busy = true;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.busy = false;
          this.next();
        });
      };
      if (!this.busy && this.waiting.length === 0) grant();
      else this.waiting.push({ priority, seq: this.seq++, grant });
    });
  }

  private next(): void {
    if (this.busy || this.waiting.length === 0) return;
    let best = 0;
    for (let i = 1; i < this.waiting.length; i++) {
      const w = this.waiting[i] as Waiter;
      const b = this.waiting[best] as Waiter;
      if (w.priority < b.priority || (w.priority === b.priority && w.seq < b.seq)) best = i;
    }
    const [w] = this.waiting.splice(best, 1);
    w?.grant();
  }
}
