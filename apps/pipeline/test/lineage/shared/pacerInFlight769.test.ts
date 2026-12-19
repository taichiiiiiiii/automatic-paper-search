/**
 * #769 (b2, follow-up of the #768 review): inside one run, the switch from
 * the global Pacer to the run's own pacer (kill switch, 404) must also wait
 * for the run's IN-FLIGHT global acquires. Another caller of the same
 * resource may hold a granted slot (or have a reserve on the wire) when one
 * caller gets the 404; it sends on that slot later. Before #769 the first
 * own send waited only for the LAST USED global slot, so caller B could send
 * on its own pacer at 1250 ms while caller A still sent its global slot at
 * 3000 ms — and B's own pacer then sent again ~500 ms before A's slot.
 *
 * The real client on one virtual clock; the second test also runs the real
 * ledger (apps/api/src/lib/pacer.ts) with the kill switch toggled while
 * three callers per run are in flight.
 */
import { setImmediate } from "node:timers";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PACER_CONFIG,
  cancel as doCancel,
  commit as doCommit,
  reserve as doReserve,
  emptyResourceState,
  outdatedClientRefusal,
  PACER_INTERVAL_MS,
  type PacerResourceState,
  type PacerResult,
  parseReservationRef,
  parseReserveRequest,
} from "../../../../api/src/lib/pacer.js";
import {
  PacerClient,
  type PacerFetch,
  type PacerHttpResponse,
  type PacerLane,
  type PacerResource,
} from "../../../src/lineage/shared/pacerClient.js";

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
      if (done()) return;
      if (this.timers.length === 0) throw new Error(`deadlock at ${this.now} ms`);
      this.timers.sort((x, y) => x.at - y.at || x.seq - y.seq);
      const next = this.timers.shift()!;
      if (next.at > limitMs) throw new Error(`not done after ${limitMs} ms`);
      this.now = next.at;
      next.resolve();
    }
  }
}

/** mulberry32 (deterministic runs). */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const json = (status: number, body: unknown): PacerHttpResponse => ({
  status,
  headers: { get: () => null },
  json: async () => body,
});
/** The route without PACER_ENABLED: a plain 404 page. */
const killSwitch = (): PacerHttpResponse => ({
  status: 404,
  headers: { get: () => null },
  json: async () => {
    throw new SyntaxError("not json");
  },
});

describe("#769 (b2): global → own waits for the run's in-flight global slots", () => {
  it("probe case: B (404 → own) never sends before A's in-flight global slot + one interval", async () => {
    const sim = new Sim();
    let disabled = false;
    const fetchImpl: PacerFetch = async () => {
      if (disabled) return killSwitch();
      // A's reserve at t=0: a quick slot due at 3000 ms.
      return json(200, {
        ok: true,
        reservationId: "s2_a",
        notBefore: 3_000,
        waitMs: 3_000 - sim.now,
        intervalMs: PACER_INTERVAL_MS.s2,
        span: 1,
      });
    };
    const client = new PacerClient({
      url: "https://pacer.example.workers.dev",
      token: "t",
      lane: "quick",
      runId: "1-1",
      fetchImpl,
      clock: () => sim.now,
      sleep: (ms) => sim.sleep(ms),
      logger: { warn: () => {} },
    });
    const sentAt: Record<string, number> = {};
    let done = 0;
    void client.acquire("s2").then(() => {
      sentAt.A = sim.now;
      done += 1;
    });
    void sim.sleep(1_000).then(async () => {
      disabled = true; // PACER_ENABLED deleted while A waits for its slot
      await client.acquire("s2");
      sentAt.B = sim.now;
      done += 1;
    });
    await sim.run(() => done === 2, 60_000);
    expect(sentAt.A).toBe(3_000); // A's global slot
    expect(client.modeOf("s2")).toBe("own");
    // Before #769: B sent at 1000 ms (no global send had happened yet).
    // Now: after A's slot, from its latest possible send (3000 + the 300 ms
    // allowance) + one interval.
    expect(sentAt.B).toBeGreaterThanOrEqual(sentAt.A! + PACER_INTERVAL_MS.s2);
    expect(sentAt.B).toBe(3_000 + 300 + PACER_INTERVAL_MS.s2);
    expect(client.stats.inFlightWaits).toBe(1);
    expect(client.summary()).toMatch(/ in_flight_waits=1 /);
  });

  it("real ledger, 2 runs × 3 concurrent callers, kill switch toggled twice: global and own sends of a run stay ≥ one interval apart", async () => {
    for (const seed of [1, 7, 769]) {
      const sim = new Sim();
      const rand = prng(seed);
      const states: Record<PacerResource, PacerResourceState> = {
        s2: emptyResourceState(),
        arxiv: emptyResourceState(),
      };
      let ids = 0;
      const newId = () => {
        ids += 1;
        return `00000000-0000-4000-8000-${ids.toString(16).padStart(12, "0")}`;
      };
      // PACER_ENABLED off in these windows (every op answers the plain 404).
      const off: Array<[number, number]> = [
        [20_000, 150_000],
        [300_000, 450_000],
      ];
      const disabled = (t: number) => off.some(([a, b]) => t >= a && t < b);
      const applyOp = (op: string, body: unknown): PacerResult => {
        if (op === "reserve") {
          const req = parseReserveRequest(body);
          if (!req) throw new Error("invalid reserve body");
          return (
            outdatedClientRefusal(req) ??
            doReserve(states[req.resource], req, sim.now, newId, DEFAULT_PACER_CONFIG)
          );
        }
        const ref = parseReservationRef(body);
        if (!ref) throw new Error(`invalid ${op} body`);
        return op === "commit"
          ? doCommit(states[ref.resource], ref.reservationId, sim.now, DEFAULT_PACER_CONFIG)
          : doCancel(states[ref.resource], ref.reservationId, sim.now, DEFAULT_PACER_CONFIG);
      };
      const fetchImpl: PacerFetch = async (url, init) => {
        const op = url.slice(url.lastIndexOf("/") + 1);
        const rtt = 110 + 190 * rand();
        const up = rtt * (0.3 + 0.4 * rand());
        await sim.sleep(up);
        const reply = disabled(sim.now) ? killSwitch() : null;
        const result = reply === null ? applyOp(op, JSON.parse(init.body)) : null;
        await sim.sleep(rtt - up);
        return reply ?? json(result!.status, result!.body);
      };
      const runs: Array<{ name: string; lane: PacerLane }> = [
        { name: "q", lane: "quick" },
        { name: "b", lane: "background" },
      ];
      const completions = new Map<string, number[]>();
      const globalSends = new Map<string, number[]>();
      let running = 0;
      for (const run of runs) {
        completions.set(run.name, []);
        globalSends.set(run.name, []);
        const offset = Math.round(rand() * 1e9);
        const client = new PacerClient({
          url: "https://pacer.example.workers.dev",
          token: "t",
          lane: run.lane,
          runId: `${run.name}-1`,
          fetchImpl,
          clock: () => sim.now + offset,
          sleep: (ms) => sim.sleep(ms + 4 * rand()),
          logger: { warn: () => {} },
          // Every used global slot is traced synchronously before acquire
          // resolves, at the send time.
          trace: () => globalSends.get(run.name)!.push(sim.now),
        });
        for (let caller = 0; caller < 3; caller += 1) {
          running += 1;
          void (async () => {
            await sim.sleep(rand() * 3_000);
            for (let i = 0; i < 60; i += 1) {
              await client.acquire("s2");
              completions.get(run.name)!.push(sim.now);
              // The request (200–900 ms), then the caller's next step.
              await sim.sleep(200 + 700 * rand() + 3_000 * rand());
            }
          })().finally(() => {
            running -= 1;
          });
        }
      }
      await sim.run(() => running === 0, 60 * 60_000);
      for (const run of runs) {
        const all = [...completions.get(run.name)!].sort((a, b) => a - b);
        const global = [...globalSends.get(run.name)!].sort((a, b) => a - b);
        expect(all).toHaveLength(180);
        // own sends = completions minus the traced global sends (same times)
        const own = [...all];
        for (const g of global) own.splice(own.indexOf(g), 1);
        expect(own.length).toBeGreaterThan(0); // the kill switch was hit
        expect(global.length).toBeGreaterThan(0);
        let closest = Number.POSITIVE_INFINITY;
        for (const o of own) for (const g of global) closest = Math.min(closest, Math.abs(o - g));
        expect(closest, `seed ${seed} run ${run.name}`).toBeGreaterThanOrEqual(
          PACER_INTERVAL_MS.s2,
        );
      }
    }
  });
});
