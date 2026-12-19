/**
 * #766 (stage 1 global Pacer, design 56 §1.5 / §4.1): a deterministic
 * simulation of several runs sharing the Pacer, with the REAL client
 * (pacerClient.ts) and the REAL ledger (apps/api/src/lib/pacer.ts) on one
 * virtual clock (= the DO's clock), and Worker round trips like the ones
 * measured from GitHub runners (#742: reserve RTT p50 140 ms, max 296 ms).
 *
 * The first stage 1 measurement livelocked: two background runs, each
 * background S2 slot ~280 ms late (reserve + commit) against a 150 ms
 * grace, and the other run's `background_busy` 429 reset the miss count —
 * 0 S2 sends in 60 min. This proves, for 2 background + 1 quick clients:
 *  - progress: every client finishes its sends; no client goes long
 *    without one (no livelock), and the Pacer requests per send stay low;
 *  - the spacing invariant on the DO clock: consecutive sends of all
 *    clients are ≥ the min gap (S2 1100 ms, arXiv 15.5 s) at the moment the
 *    client sends — including commit lateness — and ≥ the provider limit
 *    (S2 1000 ms, arXiv 15 s) when they ARRIVE at the provider after each
 *    runner's own (jittered) one-way delay;
 *  - quick arXiv waits ≤ one interval (+ its own round trip).
 */
import { setImmediate } from "node:timers";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PACER_CONFIG,
  cancel as doCancel,
  commit as doCommit,
  reserve as doReserve,
  emptyResourceState,
  PACER_INTERVAL_MS,
  PACER_MIN_GAP_MS,
  type PacerResourceState,
  type PacerResult,
  parseReservationRef,
  parseReserveRequest,
} from "../../../../api/src/lib/pacer.js";
import {
  PacerClient,
  type PacerFetch,
  type PacerLane,
  type PacerResource,
} from "../../../src/lineage/shared/pacerClient.js";

/** mulberry32: a small seeded PRNG (deterministic runs). */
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
      // Let every microtask chain run until it waits on a timer again.
      await new Promise<void>((r) => setImmediate(r));
      if (done()) return;
      if (this.timers.length === 0) throw new Error(`deadlock at ${this.now} ms`);
      this.timers.sort((x, y) => x.at - y.at || x.seq - y.seq);
      const next = this.timers.shift()!;
      if (next.at > limitMs) throw new Error(`not done after ${limitMs} ms (livelock?)`);
      this.now = next.at;
      next.resolve();
    }
  }
}

interface Send {
  client: string;
  resource: PacerResource;
  /** DO clock at the send (acquire resolved). */
  at: number;
  /** DO clock when it reaches the provider. */
  arrives: number;
}

interface NetModel {
  /** One Worker round trip, ms. */
  rtt: (rand: () => number) => number;
  /** Runner → provider one-way delay, ms. */
  toProvider: (rand: () => number) => number;
}

/** #742 measurement: p50 140 ms, max 296 ms; a 300 ms tail. */
const GITHUB_RUNNER: NetModel = {
  rtt: (rand) => {
    const u = rand();
    if (u < 0.9) return 110 + 60 * rand(); // 110–170
    if (u < 0.99) return 170 + 90 * rand(); // 170–260
    return 260 + 40 * rand(); // 260–300
  },
  toProvider: (rand) => 20 + 50 * rand(),
};

/** A runner far slower than the grace (every round trip 450–650 ms). */
const SLOW_RUNNER: NetModel = {
  rtt: (rand) => 450 + 200 * rand(),
  toProvider: (rand) => 20 + 50 * rand(),
};

interface Plan {
  name: string;
  lane: PacerLane;
  net: NetModel;
  startMs: number;
  s2Sends: number;
  arxivSends: number;
}

interface Outcome {
  sends: Send[];
  clients: Map<string, PacerClient>;
  warnings: string[];
  workerRequests: number;
  /** quick arXiv acquire durations, ms. */
  quickArxivWaits: number[];
  /** Per client, per resource: the longest gap between its own sends. */
  longestOwnGap: Map<string, number>;
  endMs: number;
}

const S2_OWN_INTERVAL_MS = 1250; // a run's own S2 pacer (s2Citations.ts)
const ARXIV_OWN_INTERVAL_MS = 15_000; // a run's own arXiv pacer (Crawl-delay)

async function simulate(seed: number, plans: Plan[], limitMs = 60 * 60_000): Promise<Outcome> {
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
  let workerRequests = 0;
  const warnings: string[] = [];
  const sends: Send[] = [];
  const clients = new Map<string, PacerClient>();
  const quickArxivWaits: number[] = [];
  const longestOwnGap = new Map<string, number>();
  let running = 0;

  const fetchFor =
    (net: NetModel): PacerFetch =>
    async (url, init) => {
      const op = url.slice(url.lastIndexOf("/") + 1);
      const body = JSON.parse(init.body) as unknown;
      const rtt = net.rtt(rand);
      const up = rtt * (0.3 + 0.4 * rand());
      await sim.sleep(up);
      workerRequests += 1;
      // The route's validation, then the DO's rules, at the DO's time.
      let result: PacerResult;
      if (op === "reserve") {
        const req = parseReserveRequest(body);
        if (!req) throw new Error("invalid reserve body");
        result = doReserve(states[req.resource], req, sim.now, newId, DEFAULT_PACER_CONFIG);
      } else {
        const ref = parseReservationRef(body);
        if (!ref) throw new Error(`invalid ${op} body`);
        const st = states[ref.resource];
        result =
          op === "commit"
            ? doCommit(st, ref.reservationId, sim.now, DEFAULT_PACER_CONFIG)
            : doCancel(st, ref.reservationId, sim.now, DEFAULT_PACER_CONFIG);
      }
      await sim.sleep(rtt - up);
      return { status: result.status, headers: { get: () => null }, json: async () => result.body };
    };

  for (const plan of plans) {
    // Each runner's clock has its own offset: only differences may matter.
    const offset = Math.round(rand() * 1e9);
    const client = new PacerClient({
      url: "https://pacer.example.workers.dev",
      token: "sim-token",
      lane: plan.lane,
      runId: `${plan.name}-1`,
      fetchImpl: fetchFor(plan.net),
      clock: () => sim.now + offset,
      // A real timer overshoots a little.
      sleep: (ms) => sim.sleep(ms + 4 * rand()),
      logger: { warn: (m) => warnings.push(`${plan.name}: ${m}`) },
    });
    clients.set(plan.name, client);

    const lane = async (resource: PacerResource, count: number, own: number): Promise<void> => {
      await sim.sleep(plan.startMs);
      let last: number | null = null;
      for (let i = 0; i < count; i += 1) {
        // The run's own pacer first (as in s2Citations.ts / arxivPacer.ts).
        if (last !== null && last + own > sim.now) await sim.sleep(last + own - sim.now);
        const t0 = sim.now;
        await client.acquire(resource);
        if (plan.lane === "quick" && resource === "arxiv") quickArxivWaits.push(sim.now - t0);
        const key = `${plan.name}/${resource}`;
        if (last !== null) {
          longestOwnGap.set(key, Math.max(longestOwnGap.get(key) ?? 0, sim.now - last));
        }
        last = sim.now;
        sends.push({
          client: plan.name,
          resource,
          at: sim.now,
          arrives: sim.now + plan.net.toProvider(rand),
        });
        // The request itself (S2 200–900 ms, an arXiv page 0.5–3 s).
        await sim.sleep(resource === "s2" ? 200 + 700 * rand() : 500 + 2500 * rand());
      }
    };
    for (const [resource, count, own] of [
      ["s2", plan.s2Sends, S2_OWN_INTERVAL_MS],
      ["arxiv", plan.arxivSends, ARXIV_OWN_INTERVAL_MS],
    ] as const) {
      if (count === 0) continue;
      running += 1;
      void lane(resource, count, own).finally(() => {
        running -= 1;
      });
    }
  }
  await sim.run(() => running === 0, limitMs);
  return {
    sends,
    clients,
    warnings,
    workerRequests,
    quickArxivWaits,
    longestOwnGap,
    endMs: sim.now,
  };
}

/** Smallest gap between consecutive sends (all clients) of a resource. */
function minGap(sends: Send[], resource: PacerResource, key: "at" | "arrives"): number {
  const ts = sends
    .filter((s) => s.resource === resource)
    .map((s) => s[key])
    .sort((a, b) => a - b);
  let min = Number.POSITIVE_INFINITY;
  for (let i = 1; i < ts.length; i += 1) min = Math.min(min, ts[i]! - ts[i - 1]!);
  return min;
}

const TWO_BACKGROUND_ONE_QUICK = (net: NetModel = GITHUB_RUNNER): Plan[] => [
  { name: "bg1", lane: "background", net, startMs: 0, s2Sends: 150, arxivSends: 6 },
  { name: "bg2", lane: "background", net, startMs: 700, s2Sends: 150, arxivSends: 6 },
  // A field's first build arrives while both background runs are busy.
  { name: "quick", lane: "quick", net, startMs: 30_000, s2Sends: 60, arxivSends: 10 },
];

function report(seed: number, o: Outcome): string {
  const per = [...o.clients].map(
    ([n, c]) =>
      `${n}: sends=${c.stats.sends} reserves=${c.stats.reserves} commits=${c.stats.commits} ` +
      `graceRetries=${c.stats.graceRetries} lateClaims=${c.stats.lateClaims} ` +
      `claimRetries=${c.stats.claimRetries} backoffs=${c.stats.backoffs} span=${c.slotSpan}`,
  );
  return (
    `seed=${seed} end=${(o.endMs / 1000).toFixed(1)}s ` +
    `minGap s2 send/arrive=${Math.round(minGap(o.sends, "s2", "at"))}/${Math.round(minGap(o.sends, "s2", "arrives"))} ms ` +
    `arxiv send/arrive=${Math.round(minGap(o.sends, "arxiv", "at"))}/${Math.round(minGap(o.sends, "arxiv", "arrives"))} ms ` +
    `quickArxivMaxWait=${Math.round(Math.max(...o.quickArxivWaits))} ms ` +
    `workerReq/send=${(o.workerRequests / o.sends.length).toFixed(2)} ` +
    `longestOwnGap=${JSON.stringify(Object.fromEntries([...o.longestOwnGap].map(([k, v]) => [k, Math.round(v)])))}\n  ${per.join("\n  ")}`
  );
}

describe("#766: 2 background + 1 quick runs on the Pacer (realistic round trips)", () => {
  for (const seed of [1, 2, 3]) {
    it(`seed ${seed}: progress, spacing on the DO clock, quick arXiv wait ≤ one interval`, async () => {
      const plans = TWO_BACKGROUND_ONE_QUICK();
      const o = await simulate(seed, plans);
      console.log(report(seed, o));
      // Progress: everyone finished all sends, via the Pacer.
      for (const p of plans) {
        const c = o.clients.get(p.name)!;
        expect(c.fallbackReason, p.name).toBeNull();
        expect(c.stats.sends, p.name).toBe(p.s2Sends + p.arxivSends);
        expect(o.sends.filter((s) => s.client === p.name)).toHaveLength(p.s2Sends + p.arxivSends);
      }
      // No livelock, no starvation: while quick is active the background
      // lane gets 1 of every 4 S2 slots, shared first refused first served
      // by the 2 background runs → one per 2 × 3 quick slots (≤ ~3.1 s
      // apart: quick's own 1250 ms pacer + its request) ≈ 19 s at most.
      for (const [key, gap] of o.longestOwnGap) {
        if (key.endsWith("/s2")) expect(gap, key).toBeLessThan(25_000);
      }
      expect(o.longestOwnGap.get("quick/s2")).toBeLessThan(2 * PACER_INTERVAL_MS.s2 + 1000);
      // background arXiv is blocked while quick uses arXiv, but resumes.
      expect(o.endMs).toBeLessThan(20 * 60_000);
      // The spacing invariant: at the send (DO clock, commit lateness
      // included) ≥ the min gap; at the provider ≥ the limit.
      expect(minGap(o.sends, "s2", "at")).toBeGreaterThanOrEqual(PACER_MIN_GAP_MS.s2);
      expect(minGap(o.sends, "arxiv", "at")).toBeGreaterThanOrEqual(PACER_MIN_GAP_MS.arxiv);
      expect(minGap(o.sends, "s2", "arrives")).toBeGreaterThanOrEqual(1000);
      expect(minGap(o.sends, "arxiv", "arrives")).toBeGreaterThanOrEqual(15_000);
      // quick arXiv: at most one interval (+ its reserve round trip).
      expect(o.quickArxivWaits).toHaveLength(10);
      expect(Math.max(...o.quickArxivWaits)).toBeLessThanOrEqual(PACER_INTERVAL_MS.arxiv + 300);
      // Worker load stays bounded (the livelock was ~1.1 requests/s per run
      // with no send at all): a few requests per send.
      expect(o.workerRequests / o.sends.length).toBeLessThan(4);
      // Realistic round trips never need wide slots or the throttle.
      expect(o.warnings.filter((w) => /wide slots|unusable/.test(w))).toEqual([]);
    });
  }

  it("the #742 failure case: 2 background runs alone both progress (no livelock)", async () => {
    const plans: Plan[] = TWO_BACKGROUND_ONE_QUICK().filter((p) => p.lane === "background");
    const o = await simulate(7, plans);
    console.log(report(7, o));
    for (const p of plans) {
      expect(o.clients.get(p.name)!.stats.sends, p.name).toBe(p.s2Sends + p.arxivSends);
    }
    // Two runs sharing one key at the Pacer's pace: ≈ 300 S2 sends × 1.4 s.
    expect(o.endMs).toBeLessThan(300 * PACER_INTERVAL_MS.s2 * 1.25);
    expect(minGap(o.sends, "s2", "at")).toBeGreaterThanOrEqual(PACER_MIN_GAP_MS.s2);
    expect(minGap(o.sends, "arxiv", "at")).toBeGreaterThanOrEqual(PACER_MIN_GAP_MS.arxiv);
  });

  it("a runner too slow for the grace widens its slots, keeps the spacing and progresses", async () => {
    const plans: Plan[] = [
      {
        name: "slow",
        lane: "background",
        net: SLOW_RUNNER,
        startMs: 0,
        s2Sends: 60,
        arxivSends: 3,
      },
      {
        name: "bg",
        lane: "background",
        net: GITHUB_RUNNER,
        startMs: 300,
        s2Sends: 60,
        arxivSends: 3,
      },
      {
        name: "quick",
        lane: "quick",
        net: GITHUB_RUNNER,
        startMs: 20_000,
        s2Sends: 30,
        arxivSends: 4,
      },
    ];
    const o = await simulate(11, plans);
    console.log(report(11, o));
    for (const p of plans) {
      const c = o.clients.get(p.name)!;
      expect(c.fallbackReason, p.name).toBeNull();
      expect(c.stats.sends, p.name).toBe(p.s2Sends + p.arxivSends);
    }
    expect(o.clients.get("slow")!.slotSpan).toBeGreaterThan(1);
    expect(minGap(o.sends, "s2", "at")).toBeGreaterThanOrEqual(PACER_MIN_GAP_MS.s2);
    expect(minGap(o.sends, "arxiv", "at")).toBeGreaterThanOrEqual(PACER_MIN_GAP_MS.arxiv);
    expect(minGap(o.sends, "s2", "arrives")).toBeGreaterThanOrEqual(1000);
  });
});
