/**
 * Stage 1 global Pacer client (design 56 §1.5, #742).
 *
 * The Worker's Pacer Durable Object (`apps/api/src/lib/pacer.ts`) hands out
 * send slots for S2 and arxiv.org across every run. This client asks it for
 * a slot before each send, ON TOP of the run's own pacer (the S2 pacer in
 * `s2Citations.ts`, #555, and the arXiv pacer in `arxivPacer.ts`, #605),
 * which keeps working unchanged.
 *
 * Off unless both `PAPERPILOT_PACER_URL` and `PAPERPILOT_PACER_TOKEN` are
 * set: then {@link processPacerGate} returns `null` and no caller makes a
 * single extra request (the audited themes' bytes cannot depend on it).
 *
 * Protocol (the review on #742 is binding):
 *  - reserve `{resource, lane, runId}`; wait `waitMs` — measured by the
 *    DO's clock — on the local clock. Never wait until the absolute
 *    `notBefore` (the two clocks differ).
 *  - grace: if the local wait overshot by more than `graceMs[resource]`
 *    (the event loop was blocked), sending now would shrink the real gap to
 *    the next slot; cancel (best effort) and reserve again.
 *  - background lane: claim the slot with `commit` at notBefore and send
 *    only on 200. 409 `preempted` (a quick reservation took the slot) or
 *    `too_early`, or 404 (expired), → reserve again. Committing also moves
 *    the DO's anchor to the claim time, which only widens spacing.
 *  - quick lane: no commit (it is never preempted; saves a DO request —
 *    the Free plan's 100k requests/day is shared with /api/themes).
 *  - 429 (`queue_full`, `background_busy`, `background_blocked`,
 *    `background_share`): wait `retryAfterMs` (or Retry-After) and retry.
 *  - anything else (unreachable, timeout, 5xx, 404 = PACER_ENABLED off,
 *    401, malformed answer): fall back to the run's own pacer for the rest
 *    of the process and log that once.
 *
 * The caller's HTTP timeout starts after {@link PacerGate.acquire}
 * resolves (the wait is never inside a request's timeout).
 */

export type PacerResource = "s2" | "arxiv";
export type PacerLane = "quick" | "background";

/** Max local overshoot of `waitMs` before the slot is given up. S2: the
 * 250 ms margin of S2_KEYED_INTERVAL_MS (1250) over the 1 req/s key limit.
 * arXiv: 2 s (a 15 s Crawl-delay; the run's own pacer still keeps 15 s
 * between its own requests). */
export const PACER_GRACE_MS: Readonly<Record<PacerResource, number>> = {
  s2: 250,
  arxiv: 2_000,
};
/** Timeout of one call to the Pacer (reserve / commit / cancel). */
export const PACER_HTTP_TIMEOUT_MS = 5_000;
/** Re-reservations (grace, preempted, too_early) per acquire before the
 * client gives up on the Pacer for the rest of the process. */
export const PACER_MAX_ROUNDS = 20;
/** Total 429 back-off per acquire before the client gives up. */
export const PACER_MAX_BACKOFF_MS = 15 * 60_000;
const DEFAULT_RETRY_AFTER_MS = 1_000;

export interface PacerHttpResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type PacerFetch = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; timeoutMs: number },
) => Promise<PacerHttpResponse>;

export interface PacerClientDeps {
  /** Worker origin, e.g. `https://paperpilot-themes.<sub>.workers.dev`. */
  url: string;
  token: string;
  lane: PacerLane;
  runId: string;
  fetchImpl?: PacerFetch;
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic ms clock (only differences are used). */
  clock?: () => number;
  logger?: { warn: (msg: string) => void };
  graceMs?: Readonly<Record<PacerResource, number>>;
}

export interface PacerClientStats {
  reserves: number;
  commits: number;
  cancels: number;
  /** Re-reservations: overshoot past the grace. */
  graceRetries: number;
  /** Re-reservations: background claim refused (preempted/too_early/expired). */
  claimRetries: number;
  /** 429 answers waited out. */
  backoffs: number;
  /** Time waiting for a slot (waitMs + 429 back-off), ms. */
  waitMs: number;
}

/** What a pacer (S2 / arXiv) calls before one send. */
export interface PacerGate {
  /** Resolves when one request to `resource` may be sent now. Never
   * rejects: a Pacer failure switches to the run's own pacer. */
  acquire(resource: PacerResource): Promise<void>;
}

class Fallback extends Error {}

interface Answer {
  status: number;
  body: Record<string, unknown>;
  retryAfterMs: number | null;
}

const defaultFetch: PacerFetch = async (url, init) => {
  const resp = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(init.timeoutMs),
  });
  return resp;
};

function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export class PacerClient implements PacerGate {
  private readonly deps: PacerClientDeps;
  private readonly fetchImpl: PacerFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly clock: () => number;
  private readonly grace: Readonly<Record<PacerResource, number>>;
  private readonly base: string;
  private disabledReason: string | null = null;
  readonly stats: PacerClientStats = {
    reserves: 0,
    commits: 0,
    cancels: 0,
    graceRetries: 0,
    claimRetries: 0,
    backoffs: 0,
    waitMs: 0,
  };

  constructor(deps: PacerClientDeps) {
    this.deps = deps;
    this.fetchImpl = deps.fetchImpl ?? defaultFetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.clock = deps.clock ?? Date.now;
    this.grace = deps.graceMs ?? PACER_GRACE_MS;
    this.base = deps.url.replace(/\/+$/, "");
  }

  get lane(): PacerLane {
    return this.deps.lane;
  }

  /** `null` while the Pacer is in use; otherwise why the run fell back. */
  get fallbackReason(): string | null {
    return this.disabledReason;
  }

  async acquire(resource: PacerResource): Promise<void> {
    if (this.disabledReason !== null) return;
    try {
      await this.acquireOrThrow(resource);
    } catch (exc) {
      this.fallBack(exc instanceof Fallback ? exc.message : `error ${String(exc)}`);
    }
  }

  private fallBack(reason: string): void {
    if (this.disabledReason !== null) return;
    this.disabledReason = reason;
    // Once per process; never the URL's secret parts or the token.
    this.deps.logger?.warn(
      `global pacer: ${reason}; using this run's own pacer for the rest of the run`,
    );
  }

  private async acquireOrThrow(resource: PacerResource): Promise<void> {
    let backoff = 0;
    for (let round = 0; round < PACER_MAX_ROUNDS; ) {
      const got = await this.call("reserve", {
        resource,
        lane: this.deps.lane,
        runId: this.deps.runId,
      });
      this.stats.reserves += 1;
      if (got.status === 429) {
        const wait = Math.max(1, got.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS);
        backoff += wait;
        if (backoff > PACER_MAX_BACKOFF_MS) throw new Fallback("waited too long on 429");
        this.stats.backoffs += 1;
        this.stats.waitMs += wait;
        await this.sleep(wait);
        continue;
      }
      const id = got.body.reservationId;
      const waitMs = finiteNumber(got.body.waitMs);
      if (got.status !== 200 || typeof id !== "string" || waitMs === null || waitMs < 0) {
        throw new Fallback(`reserve answered ${got.status}`);
      }
      round += 1;
      // The DO's waitMs on the local clock (never the absolute notBefore).
      const start = this.clock();
      if (waitMs > 0) await this.sleep(waitMs);
      const waited = this.clock() - start;
      this.stats.waitMs += waited;
      if (waited - waitMs > this.grace[resource]) {
        // Sending this late would shrink the gap to the next slot.
        this.stats.graceRetries += 1;
        await this.cancelQuietly(id);
        continue;
      }
      if (this.deps.lane === "quick") return;
      // Background: the slot is ours only if the claim succeeds.
      const claim = await this.call("commit", { reservationId: id });
      this.stats.commits += 1;
      if (claim.status === 200) return;
      const error = claim.body.error;
      if (claim.status === 409 && error === "too_early") {
        this.stats.claimRetries += 1;
        await this.cancelQuietly(id);
        continue;
      }
      if (
        (claim.status === 409 && error === "preempted") ||
        (claim.status === 404 && error === "unknown_or_expired")
      ) {
        this.stats.claimRetries += 1;
        continue;
      }
      throw new Fallback(`commit answered ${claim.status}`);
    }
    throw new Fallback(`no slot after ${PACER_MAX_ROUNDS} reservations`);
  }

  /** Gives a slot back (after notBefore the DO answers 409 already_started
   * and keeps it counted as sent — either way, no send happens). */
  private async cancelQuietly(id: string): Promise<void> {
    this.stats.cancels += 1;
    try {
      await this.call("cancel", { reservationId: id });
    } catch {
      // The slot expires on its own and stays counted as sent.
    }
  }

  private async call(op: "reserve" | "commit" | "cancel", body: unknown): Promise<Answer> {
    let resp: PacerHttpResponse;
    try {
      resp = await this.fetchImpl(`${this.base}/api/pacer/${op}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.deps.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        timeoutMs: PACER_HTTP_TIMEOUT_MS,
      });
    } catch (exc) {
      const name = exc instanceof Error ? exc.name : "error";
      throw new Fallback(`${op} unreachable (${name})`);
    }
    if (resp.status === 404 && op === "reserve") {
      throw new Fallback("disabled (404, PACER_ENABLED off)");
    }
    if (resp.status >= 500) throw new Fallback(`${op} answered ${resp.status}`);
    let parsed: unknown = null;
    try {
      parsed = await resp.json();
    } catch {
      parsed = null;
    }
    const record =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    let retryAfterMs = finiteNumber(record.retryAfterMs);
    if (retryAfterMs === null) {
      const header = Number(resp.headers.get("retry-after"));
      retryAfterMs = Number.isFinite(header) && header > 0 ? header * 1000 : null;
    }
    return { status: resp.status, body: record, retryAfterMs };
  }
}

/** `PAPERPILOT_PACER_LANE`: `quick` (theme-on-demand's first build of a
 * field / a published theme's re-request); anything else = `background`. */
export function pacerLaneFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): PacerLane {
  return env.PAPERPILOT_PACER_LANE?.trim() === "quick" ? "quick" : "background";
}

/** `<GITHUB_RUN_ID>-<GITHUB_RUN_ATTEMPT>`, or `local-<pid>` off Actions. */
export function pacerRunIdFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const id = env.GITHUB_RUN_ID?.trim() ?? "";
  if (/^[0-9]{1,20}$/.test(id)) {
    const attempt = env.GITHUB_RUN_ATTEMPT?.trim() ?? "";
    return `${id}-${/^[0-9]{1,6}$/.test(attempt) ? attempt : "1"}`;
  }
  return `local-${process.pid}`;
}

/** The client configured by the environment, or `null` (= off) unless
 * both `PAPERPILOT_PACER_URL` (https) and `PAPERPILOT_PACER_TOKEN` are set. */
export function pacerClientFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  extra: Partial<Omit<PacerClientDeps, "url" | "token" | "lane" | "runId">> = {},
): PacerClient | null {
  const url = env.PAPERPILOT_PACER_URL?.trim() ?? "";
  const token = env.PAPERPILOT_PACER_TOKEN?.trim() ?? "";
  if (url === "" || token === "") return null;
  const logger = extra.logger ?? { warn: (msg: string) => console.warn(msg) };
  if (!/^https:\/\/[^\s/]+/.test(url)) {
    logger.warn("global pacer: PAPERPILOT_PACER_URL is not an https URL; not used");
    return null;
  }
  return new PacerClient({
    ...extra,
    logger,
    url,
    token,
    lane: pacerLaneFromEnv(env),
    runId: pacerRunIdFromEnv(env),
  });
}

let processGate: PacerClient | null | undefined;

/** The one client every S2 / arXiv pacer of this process shares (so the
 * fallback is per process and logged once). `null` when the env is unset. */
export function processPacerGate(): PacerClient | null {
  if (processGate === undefined) processGate = pacerClientFromEnv();
  return processGate;
}

/** Tests only. */
export function resetProcessPacerGateForTests(): void {
  processGate = undefined;
}
