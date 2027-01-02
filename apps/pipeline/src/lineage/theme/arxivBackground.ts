/**
 * #1206: the arXiv pages are read beside the walk instead of inside it.
 *
 * Until now the walk stood still at every pair that needs an arXiv page (one
 * page per ~16.5 s). {@link ArxivBackground} is one queue, in the order the walk
 * reached the pairs, that makes exactly the same `ArxivHtmlContextSource`
 * calls one after the other, each only after the one before it has finished.
 * The source therefore sees the call sequence it always saw: the choice of the
 * next page, the page budget and its #527 reservation, the memo, the stored
 * pairs, the 404 / error / 429 rules are its own and do not change. The pacer
 * (15 s, the global slot) is not touched.
 *
 * The walk goes on with what the pair is when the page says nothing (the
 * Semantic Scholar answer, or the plain citation). A page can only replace that
 * by a quoted strong relation, and nothing in the walk reads a relation. Where
 * the walk does need the page it waits ({@link ArxivBackground.wait}): when
 * without the page there would be no edge at all (later steps ask which edges
 * exist), and while the S2 circuit breaker is open (its cool-down is measured
 * on the clock, so the walk keeps today's pace).
 *
 * The edges are replaced only in {@link ArxivBackground.settle}, in queue
 * order, after the last walk and before the first step that reads a relation:
 * a page's arrival time can not show in the graph.
 *
 * Off: `PAPERPILOT_ARXIV_BACKGROUND=off`, and in LLM mode (there the page
 * decides whether a model is asked). An offline capture / replay may use it:
 * the set of requests does not depend on when a page arrives.
 */

export const ARXIV_BACKGROUND_ENV = "PAPERPILOT_ARXIV_BACKGROUND";

/** `false` when `PAPERPILOT_ARXIV_BACKGROUND` is `off`/`0`/`false`/`no`. */
export function arxivBackgroundEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const v = (env[ARXIV_BACKGROUND_ENV] ?? "").trim().toLowerCase();
  return !(v === "off" || v === "0" || v === "false" || v === "no");
}

/** One queued read: `value` is set when `done` has resolved without a failure. */
export interface BackgroundRead<T> {
  readonly done: Promise<void>;
  value: T | null;
}

/** Counts the walk made for a provisional edge that a page then replaced: the
 * waiting walk never makes them, so the build takes them off again. */
export interface ProvisionalCounts {
  apiCitationEdges: number;
  s2Unreachable: number;
}

/** What {@link ArxivBackground.settle} does when a page gave a strong relation. */
export interface Upgrade<T> {
  read: BackgroundRead<T>;
  apply: (value: T) => void;
}

export class ArxivBackground<T> {
  private tail: Promise<void> = Promise.resolve();
  private failure: { error: unknown } | null = null;
  private closed = false;
  private upgrades: Upgrade<T>[] = [];
  /** The walk stands still for a page right now. */
  walkWaiting = false;
  /** ms the walk stood still for pages (timing only). */
  blockedMs = 0;
  /** Reads queued / reads the walk had to wait for (log only). */
  readonly stats = { queued: 0, waited: 0, replaced: 0 };
  /** To subtract from the build's counters after {@link settle}. */
  readonly provisional: ProvisionalCounts = { apiCitationEdges: 0, s2Unreachable: 0 };

  constructor(
    private readonly deps: {
      clock: () => number;
      /** Told when the walk begins to stand still (the S2 read-ahead). */
      onWait?: () => void;
      /** True = read each page at once, as without this queue (see above:
       * the S2 breaker is open). */
      mustWait?: () => boolean;
    },
  ) {}

  /** Queue one read behind all earlier ones. Throws the failure of an earlier
   * read: the walk would have stopped there. */
  add(read: () => Promise<T | null>): BackgroundRead<T> {
    this.throwIfFailed();
    const entry: BackgroundRead<T> & { done: Promise<void> } = {
      done: Promise.resolve(),
      value: null,
    };
    entry.done = this.tail.then(async () => {
      if (this.closed || this.failure !== null) return;
      try {
        entry.value = await read();
      } catch (error) {
        this.failure = { error };
      }
    });
    this.tail = entry.done;
    this.stats.queued += 1;
    return entry;
  }

  /** The walk must stand still for the page it just queued. */
  mustWait(): boolean {
    return this.deps.mustWait?.() === true;
  }

  /** The walk needs this answer now. */
  async wait(entry: BackgroundRead<T>): Promise<T | null> {
    this.stats.waited += 1;
    await this.standStill(entry.done);
    return entry.value;
  }

  /** Every read queued so far has finished. */
  async drain(): Promise<void> {
    await this.standStill(this.tail);
  }

  onStrong(upgrade: Upgrade<T>): void {
    this.upgrades.push(upgrade);
  }

  /** Wait for every page, then apply the answers in queue order. */
  async settle(): Promise<void> {
    await this.drain();
    for (const { read, apply } of this.upgrades.splice(0)) {
      if (read.value === null) continue;
      this.stats.replaced += 1;
      apply(read.value);
    }
  }

  /** The build failed: nothing queued starts any more. */
  close(): void {
    this.closed = true;
  }

  private async standStill(until: Promise<void>): Promise<void> {
    const from = this.deps.clock();
    this.walkWaiting = true;
    this.deps.onWait?.();
    try {
      await until;
    } finally {
      this.walkWaiting = false;
      this.blockedMs += this.deps.clock() - from;
    }
    this.throwIfFailed();
  }

  private throwIfFailed(): void {
    if (this.failure !== null) throw this.failure.error;
  }
}
