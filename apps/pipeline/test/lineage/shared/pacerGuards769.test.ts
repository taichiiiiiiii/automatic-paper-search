/**
 * #769 (follow-up of the #768 review, before the Pacer is re-enabled):
 *  - deterministic misconfiguration ends the run early with
 *    EXIT_PACER_FATAL (8) instead of failing closed until the job timeout:
 *    401/403 from the Pacer, 429 `client_outdated`, and no proper answer
 *    for PACER_UNANSWERED_MAX_MS (fail-closed / foreign 429s);
 *  - the protocol field `v` on every call, and the DO's old-client guard:
 *    a reserve without it gets 429 `client_outdated` (10 min). The frozen
 *    clients of the workflow runs that a re-run could start again (#756,
 *    #768; fixtures/) wait on it and never send — proved against the REAL
 *    ledger on a virtual clock for a whole 40-min step.
 * (b2, the in-flight transition, is in pacerInFlight769.test.ts.)
 */
import { setImmediate } from "node:timers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PACER_CONFIG,
  PACER_PROTOCOL_VERSION as DO_PROTOCOL_VERSION,
  cancel as doCancel,
  commit as doCommit,
  reserve as doReserve,
  emptyResourceState,
  outdatedClientRefusal,
  PACER_CLIENT_OUTDATED_RETRY_MS,
  type PacerResourceState,
  type PacerResult,
  parseReservationRef,
  parseReserveRequest,
} from "../../../../api/src/lib/pacer.js";
import {
  EXIT_PACER_FATAL,
  PACER_FOREIGN_429_MS,
  PACER_KILL_REPROBE_MS,
  PACER_PROTOCOL_VERSION,
  PACER_TRANSIENT_ATTEMPTS,
  PACER_UNANSWERED_MAX_MS,
  PacerClient,
  PacerFatalError,
  type PacerFetch,
  type PacerHttpResponse,
  type PacerLane,
  type PacerResource,
  pacerClientFromEnv,
} from "../../../src/lineage/shared/pacerClient.js";
import { PacerClient as PacerClient756 } from "./fixtures/legacyPacerClient756.js";
import { PacerClient as PacerClient768 } from "./fixtures/legacyPacerClient768.js";

const URL_BASE = "https://pacer.example.workers.dev";
const TOKEN = "test-pacer-token-769";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  ({
    status,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
  }) satisfies PacerHttpResponse;
const plain = (status: number): PacerHttpResponse => ({
  status,
  headers: { get: () => null },
  json: async () => {
    throw new SyntaxError("not json");
  },
});
const granted = (id: string, waitMs: number) =>
  json(200, { ok: true, reservationId: id, notBefore: 1, waitMs, intervalMs: 1600, span: 1 });

/** Scripted answers on a virtual clock (sleeps advance it at once). */
function scripted(lane: PacerLane, script: PacerHttpResponse[]) {
  const clock = { t: 1_000 };
  const calls: Array<{ op: string; body: Record<string, unknown> }> = [];
  const fatal: string[] = [];
  const warnings: string[] = [];
  const client = new PacerClient({
    url: URL_BASE,
    token: TOKEN,
    lane,
    runId: "769-1",
    clock: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    fetchImpl: async (url, init) => {
      calls.push({
        op: url.slice(url.lastIndexOf("/") + 1),
        body: JSON.parse(init.body) as Record<string, unknown>,
      });
      const next = script.shift();
      if (next === undefined) throw new Error("unscripted call");
      return next;
    },
    logger: { warn: (m) => warnings.push(m) },
    onFatal: (reason) => fatal.push(reason),
  });
  return { client, calls, fatal, warnings, clock };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("#769: the protocol field", () => {
  it("v equals the DO's PACER_PROTOCOL_VERSION and rides on reserve, commit and cancel", async () => {
    expect(PACER_PROTOCOL_VERSION).toBe(DO_PROTOCOL_VERSION);
    const h = scripted("background", [
      granted("s2_a", 10),
      json(409, { ok: false, error: "too_early" }),
      json(200, { ok: true }), // cancel
      granted("s2_b", 10),
      json(200, { ok: true, firstClaim: true, sendWithinMs: 300 }),
    ]);
    await h.client.acquire("s2");
    expect(h.calls.map((c) => c.op)).toEqual(["reserve", "commit", "cancel", "reserve", "commit"]);
    for (const c of h.calls) expect(c.body.v).toBe(PACER_PROTOCOL_VERSION);
    // the DO's parser keeps it (the route forwards the parsed body)
    expect(parseReserveRequest(h.calls[0]!.body)?.v).toBe(PACER_PROTOCOL_VERSION);
    expect(outdatedClientRefusal(parseReserveRequest(h.calls[0]!.body)!)).toBeNull();
  });
});

describe("#769: deterministic misconfiguration ends the run (exit 8)", () => {
  for (const status of [401, 403]) {
    it(`reserve ${status}: at once, one request, no send, never the token`, async () => {
      const h = scripted("quick", [json(status, { ok: false, error: "unauthorized" })]);
      await expect(h.client.acquire("s2")).rejects.toBeInstanceOf(PacerFatalError);
      expect(h.calls).toHaveLength(1);
      expect(h.fatal).toHaveLength(1);
      expect(h.fatal[0]).toMatch(
        new RegExp(`^s2: reserve answered ${status} — PAPERPILOT_PACER_TOKEN does not match`),
      );
      expect(h.client.stats.sends + h.client.stats.ownSends).toBe(0);
      expect(h.warnings.at(-1)).toMatch(/ending the run \(exit 8\)/);
      for (const line of [...h.fatal, ...h.warnings, h.client.summary()]) {
        expect(line).not.toContain(TOKEN);
        expect(line).not.toContain(URL_BASE);
      }
      // every later acquire, any resource, rejects without a request
      await expect(h.client.acquire("arxiv")).rejects.toBeInstanceOf(PacerFatalError);
      expect(h.calls).toHaveLength(1);
      expect(h.fatal).toHaveLength(1);
    });
  }

  it("commit 403 (background): fatal, the claimed slot is not used", async () => {
    const h = scripted("background", [granted("arxiv_a", 10), json(403, { ok: false })]);
    await expect(h.client.acquire("arxiv")).rejects.toBeInstanceOf(PacerFatalError);
    expect(h.fatal[0]).toMatch(/^arxiv: commit answered 403/);
    expect(h.client.stats.sends).toBe(0);
  });

  it("401 on a kill-switch re-probe (the Pacer is back with another token): fatal", async () => {
    const h = scripted("quick", [plain(404), json(401, { ok: false })]);
    await h.client.acquire("s2"); // kill switch: own pacer
    h.clock.t += PACER_KILL_REPROBE_MS;
    await expect(h.client.acquire("s2")).rejects.toBeInstanceOf(PacerFatalError);
    expect(h.client.stats.ownSends).toBe(1);
  });

  it("429 client_outdated (the Pacer is newer than this code): fatal at once", async () => {
    const h = scripted("quick", [
      json(429, { ok: false, error: "client_outdated", retryAfterMs: 600_000 }),
    ]);
    await expect(h.client.acquire("s2")).rejects.toBeInstanceOf(PacerFatalError);
    expect(h.fatal[0]).toMatch(/client_outdated.*dispatch the workflow again/);
    expect(h.calls).toHaveLength(1);
  });

  it(`foreign 429s (not the Pacer's answer) for ${PACER_UNANSWERED_MAX_MS / 60_000} min: fatal`, async () => {
    const script = Array.from({ length: 40 }, () => plain(429));
    const h = scripted("quick", script);
    const t0 = h.clock.t;
    await expect(h.client.acquire("s2")).rejects.toBeInstanceOf(PacerFatalError);
    expect(h.clock.t - t0).toBeGreaterThanOrEqual(PACER_UNANSWERED_MAX_MS);
    expect(h.clock.t - t0).toBeLessThan(PACER_UNANSWERED_MAX_MS + PACER_FOREIGN_429_MS);
    expect(h.fatal[0]).toMatch(/^s2: no answer from the Pacer for 10 min \(429 without/);
    expect(h.client.stats.sends).toBe(0);
  });

  it("Pacer 429s (pressure) for an hour never end the run", async () => {
    const script: PacerHttpResponse[] = Array.from({ length: 3_600 }, () =>
      json(429, { ok: false, error: "background_busy", retryAfterMs: 1_000 }),
    );
    script.push(granted("s2_a", 0));
    const h = scripted("background", script);
    await h.client.acquire("s2");
    expect(h.fatal).toEqual([]);
    expect(h.client.stats.sends).toBe(1);
  });

  it("transient errors then fail-closed: the cap counts from the first unanswered probe window", async () => {
    const script: PacerHttpResponse[] = Array.from({ length: 200 }, () => plain(503));
    const h = scripted("quick", script);
    await expect(h.client.acquire("s2")).rejects.toBeInstanceOf(PacerFatalError);
    expect(h.calls.length).toBeGreaterThan(PACER_TRANSIENT_ATTEMPTS);
    expect(h.client.stats.sends + h.client.stats.ownSends).toBe(0);
  });

  it("pacerClientFromEnv: logs one ::error:: line (no URL, no token) and exits with 8", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    const written: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
      written.push(String(chunk));
      return true;
    }) as never);
    const client = pacerClientFromEnv(
      {
        PAPERPILOT_PACER_URL: URL_BASE,
        PAPERPILOT_PACER_TOKEN: TOKEN,
        PAPERPILOT_PACER_LANE: "quick",
      },
      {
        fetchImpl: async () => json(401, { ok: false, error: "unauthorized" }),
        logger: { warn: () => {} },
      },
    );
    expect(client).not.toBeNull();
    await expect(client!.acquire("s2")).rejects.toBeInstanceOf(PacerFatalError);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(EXIT_PACER_FATAL);
    expect(EXIT_PACER_FATAL).toBe(8);
    const lines = written.join("").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^::error::global pacer: s2: reserve answered 401 .* \(exit 8; /);
    expect(lines[0]).not.toContain(TOKEN);
    expect(lines[0]).not.toContain(URL_BASE);
  });
});

/** One virtual clock with timers; `run` advances it timer by timer. */
class Sim {
  now = 0;
  private seq = 0;
  private timers: Array<{ at: number; seq: number; resolve: () => void }> = [];

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.timers.push({ at: this.now + Math.max(0, ms), seq: this.seq++, resolve });
    });
  }

  async run(done: () => boolean, limitMs: number): Promise<void> {
    for (;;) {
      await new Promise<void>((r) => setImmediate(r));
      if (done() || this.timers.length === 0) return;
      this.timers.sort((x, y) => x.at - y.at || x.seq - y.seq);
      const next = this.timers.shift()!;
      if (next.at > limitMs) return;
      this.now = next.at;
      next.resolve();
    }
  }
}

interface LegacyLike {
  acquire(resource: PacerResource): Promise<void>;
  readonly fallbackReason: string | null;
  readonly stats: { sends: number };
}

type LegacyCtor = new (deps: {
  url: string;
  token: string;
  lane: PacerLane;
  runId: string;
  fetchImpl: PacerFetch;
  sleep: (ms: number) => Promise<void>;
  clock: () => number;
  logger: { warn: (m: string) => void };
}) => LegacyLike;

describe("#769: the old-client guard — re-runs of runs started before #769 fail closed", () => {
  it("the DO's refusal: 429 client_outdated, 10 min, for a reserve without v (or v 1)", () => {
    const old = parseReserveRequest({ resource: "s2", lane: "quick", runId: "1-1" })!;
    expect(outdatedClientRefusal(old)).toEqual({
      status: 429,
      body: { ok: false, error: "client_outdated", retryAfterMs: PACER_CLIENT_OUTDATED_RETRY_MS },
    });
    expect(PACER_CLIENT_OUTDATED_RETRY_MS).toBe(600_000);
    const v1 = parseReserveRequest({ resource: "s2", lane: "quick", runId: "1-1", v: 1 })!;
    expect(outdatedClientRefusal(v1)?.body.error).toBe("client_outdated");
  });

  const legacy: Array<[string, LegacyCtor]> = [
    ["#756 client (fa57f6b3)", PacerClient756 as unknown as LegacyCtor],
    ["#768 client (dcc83f98)", PacerClient768 as unknown as LegacyCtor],
  ];
  for (const [name, Ctor] of legacy) {
    for (const lane of ["quick", "background"] as const) {
      it(`${name}, ${lane}: waits a whole 40-min step without one send or a fallback; ≤ 5 Worker requests; a current run keeps its slots`, async () => {
        const sim = new Sim();
        const states: Record<PacerResource, PacerResourceState> = {
          s2: emptyResourceState(),
          arxiv: emptyResourceState(),
        };
        let ids = 0;
        const newId = () => {
          ids += 1;
          return `00000000-0000-4000-8000-${ids.toString(16).padStart(12, "0")}`;
        };
        // The DO (pacer-object.ts): the route's parser, the guard, the ledger.
        const applyOp = (op: string, body: unknown): PacerResult => {
          if (op === "reserve") {
            const req = parseReserveRequest(body);
            if (!req) return { status: 400, body: { ok: false, error: "invalid_body" } };
            return (
              outdatedClientRefusal(req) ??
              doReserve(states[req.resource], req, sim.now, newId, DEFAULT_PACER_CONFIG)
            );
          }
          const ref = parseReservationRef(body);
          if (!ref) return { status: 400, body: { ok: false, error: "invalid_body" } };
          return op === "commit"
            ? doCommit(states[ref.resource], ref.reservationId, sim.now, DEFAULT_PACER_CONFIG)
            : doCancel(states[ref.resource], ref.reservationId, sim.now, DEFAULT_PACER_CONFIG);
        };
        const requests = { legacy: 0, current: 0 };
        const fetchFor =
          (who: "legacy" | "current"): PacerFetch =>
          async (url, init) => {
            requests[who] += 1;
            await sim.sleep(70);
            const result = applyOp(url.slice(url.lastIndexOf("/") + 1), JSON.parse(init.body));
            await sim.sleep(70);
            const retry: Record<string, string> =
              result.status === 429 && typeof result.body.retryAfterMs === "number"
                ? { "retry-after": String(Math.ceil(result.body.retryAfterMs / 1000)) }
                : {};
            return json(result.status, result.body, retry);
          };
        const warnings: string[] = [];
        const old = new Ctor({
          url: URL_BASE,
          token: TOKEN,
          lane,
          runId: "100-1",
          fetchImpl: fetchFor("legacy"),
          sleep: (ms) => sim.sleep(ms),
          clock: () => sim.now,
          logger: { warn: (m) => warnings.push(m) },
        });
        const current = new PacerClient({
          url: URL_BASE,
          token: TOKEN,
          lane: "background",
          runId: "200-1",
          fetchImpl: fetchFor("current"),
          sleep: (ms) => sim.sleep(ms),
          clock: () => sim.now,
          logger: { warn: () => {} },
        });
        let oldSent = 0;
        void (async () => {
          for (;;) {
            await old.acquire("s2");
            oldSent += 1; // must never happen
          }
        })();
        let currentSent = 0;
        void (async () => {
          for (let i = 0; i < 200; i += 1) {
            await current.acquire("s2");
            currentSent += 1;
            await sim.sleep(300);
          }
        })();
        const STEP_TIMEOUT_MS = 40 * 60_000;
        await sim.run(() => false, STEP_TIMEOUT_MS);
        expect(oldSent).toBe(0);
        expect(old.stats.sends).toBe(0);
        expect(old.fallbackReason).toBeNull(); // never left the Pacer
        // one reserve per 10 min (retryAfterMs 600 000)
        expect(requests.legacy).toBeLessThanOrEqual(5);
        expect(requests.legacy).toBeGreaterThanOrEqual(4);
        // the old run holds no slot and no place in the background queue
        expect(states.s2.backgroundWaiters?.some((w) => w.runId === "100-1") ?? false).toBe(false);
        expect(states.s2.reservations.some((r) => r.runId === "100-1")).toBe(false);
        expect(currentSent).toBe(200);
        for (const w of warnings) expect(w).not.toContain(TOKEN);
      });
    }
  }
});
