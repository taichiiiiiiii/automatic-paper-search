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
 *
 * #768 review additions (same virtual clock, same real client and ledger):
 *  - arrival model with a COLD connection: a runner whose last S2 send is
 *    > 4 s old (undici's idle timeout) pays DNS + TCP + TLS (2 extra round
 *    trips to S2) on top of its one-way delay — the reason the S2 min gap
 *    is 1300 ms (interval 1600 ms);
 *  - 3 runs with 1–2 of them failing into the fail-closed state (injected
 *    5xx / timeouts for minutes): they send NOTHING meanwhile, so every
 *    pair of sends stays ≥ the min gap (S2 ≥ 1300 ms at the send, ≥ 1000 ms
 *    on arrival; arXiv ≥ 15.5 s / 15 s), and they resume on the Pacer;
 *  - random transient 5xx / timeouts on 3 % of the calls;
 *  - the DO evicted mid-run (state rehydrated from storage, a few seconds
 *    of 503 while it restarts);
 *  - 4 background runs at once (first refused, first served: all progress);
 *  - the kill switch on and off mid-run (404 ↔ 200): every run goes to its
 *    own pacer and comes back within one re-probe; within a run the switch
 *    never shrinks the gap below one Pacer interval, and all global sends
 *    stay ≥ the min gap apart.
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
  PACER_MIN_GAP_MS,
  type PacerResourceState,
  type PacerResult,
  parseReservationRef,
  parseReserveRequest,
} from "../../../../api/src/lib/pacer.js";
import {
  PACER_KILL_REPROBE_MS,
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
  /** #768: on the global Pacer, or the run's own pacer (kill switch). */
  via: "global" | "own";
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
  /** #768: extra delay of a send on a cold connection (DNS + TCP + TLS). */
  cold?: (rand: () => number) => number;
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
  // 2 round trips to S2 (60–100 ms each from GitHub's US runners) + DNS.
  cold: (rand) => 2 * (60 + 40 * rand()) + 30 * rand(),
};

/** A runner far slower than the grace (every round trip 450–650 ms). */
const SLOW_RUNNER: NetModel = {
  rtt: (rand) => 450 + 200 * rand(),
  toProvider: (rand) => 20 + 50 * rand(),
  cold: (rand) => 2 * (60 + 40 * rand()) + 30 * rand(),
};

/** undici closes an idle keep-alive socket after 4 s. */
const KEEP_ALIVE_MS = 4_000;

type FaultKind = "5xx" | "timeout";

interface Fault {
  from: number;
  to: number;
  kind: FaultKind;
}

interface World {
  /** DO evictions: state rehydrated from storage; 503 for `downMs`. */
  evictions?: Array<{ at: number; downMs: number }>;
  /** Kill switch windows (PACER_ENABLED off): every call answers 404. */
  disabled?: Array<[number, number]>;
  /** Share of calls that fail transiently (5xx or timeout) at random. */
  randomFaultRate?: number;
}

interface Plan {
  name: string;
  lane: PacerLane;
  net: NetModel;
  startMs: number;
  s2Sends: number;
  arxivSends: number;
  /** #768: this runner's calls to the Pacer fail in these windows. */
  faults?: Fault[];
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

async function simulate(
  seed: number,
  plans: Plan[],
  limitMs = 60 * 60_000,
  world: World = {},
): Promise<Outcome> {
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
  const inWindow = (windows: Array<[number, number]> | undefined, t: number): boolean =>
    (windows ?? []).some(([a, b]) => t >= a && t < b);
  // #768: DO evictions — the in-memory state is dropped and rebuilt from
  // storage (structuredClone = what the DO storage keeps).
  for (const ev of world.evictions ?? []) {
    void sim.sleep(ev.at).then(() => {
      states.s2 = structuredClone(states.s2);
      states.arxiv = structuredClone(states.arxiv);
    });
  }
  const down = (t: number): boolean =>
    (world.evictions ?? []).some((ev) => t >= ev.at && t < ev.at + ev.downMs);

  /** The route's validation, then the DO's rules, at the DO's time. */
  const applyOp = (op: string, body: unknown): PacerResult => {
    if (op === "reserve") {
      const req = parseReserveRequest(body);
      if (!req) throw new Error("invalid reserve body");
      // #769: the DO's old-client guard runs first (this client sends v).
      return (
        outdatedClientRefusal(req) ??
        doReserve(states[req.resource], req, sim.now, newId, DEFAULT_PACER_CONFIG)
      );
    }
    const ref = parseReservationRef(body);
    if (!ref) throw new Error(`invalid ${op} body`);
    const st = states[ref.resource];
    return op === "commit"
      ? doCommit(st, ref.reservationId, sim.now, DEFAULT_PACER_CONFIG)
      : doCancel(st, ref.reservationId, sim.now, DEFAULT_PACER_CONFIG);
  };

  const fetchFor =
    (net: NetModel, faults: Fault[]): PacerFetch =>
    async (url, init) => {
      const op = url.slice(url.lastIndexOf("/") + 1);
      const body = JSON.parse(init.body) as unknown;
      const rtt = net.rtt(rand);
      const up = rtt * (0.3 + 0.4 * rand());
      // #768: injected faults (this runner's window, or at random).
      const fault =
        faults.find((f) => sim.now >= f.from && sim.now < f.to)?.kind ??
        (rand() < (world.randomFaultRate ?? 0) ? (rand() < 0.5 ? "5xx" : "timeout") : null);
      if (fault === "timeout") {
        // The client's 5 s timeout. Half the time the call did reach the DO
        // (an orphan reservation or claim — spacing only widens).
        await sim.sleep(up);
        if (rand() < 0.5 && !down(sim.now) && !inWindow(world.disabled, sim.now)) {
          workerRequests += 1;
          applyOp(op, body);
        }
        await sim.sleep(5_000 - up);
        throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      }
      await sim.sleep(up);
      workerRequests += 1;
      const plain = (status: number) => ({
        status,
        headers: { get: () => null },
        json: async () => {
          throw new SyntaxError("not json");
        },
      });
      if (fault === "5xx" || down(sim.now)) {
        await sim.sleep(rtt - up);
        return plain(503);
      }
      if (inWindow(world.disabled, sim.now)) {
        await sim.sleep(rtt - up);
        return plain(404); // the route without PACER_ENABLED
      }
      // The route's validation, then the DO's rules, at the DO's time.
      const result = applyOp(op, body);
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
      fetchImpl: fetchFor(plan.net, plan.faults ?? []),
      clock: () => sim.now + offset,
      // A real timer overshoots a little.
      sleep: (ms) => sim.sleep(ms + 4 * rand()),
      logger: { warn: (m) => warnings.push(`${plan.name}: ${m}`) },
    });
    clients.set(plan.name, client);

    let lastS2Arrival = Number.NEGATIVE_INFINITY;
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
        // #768: a cold connection (idle > keep-alive) pays the handshake.
        let arrives = sim.now + plan.net.toProvider(rand);
        if (resource === "s2") {
          if (sim.now - lastS2Arrival > KEEP_ALIVE_MS) arrives += plan.net.cold?.(rand) ?? 0;
          lastS2Arrival = sim.now;
        }
        sends.push({
          client: plan.name,
          resource,
          via: client.modeOf(resource) === "own" ? "own" : "global",
          at: sim.now,
          arrives,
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
function minGap(
  sends: Send[],
  resource: PacerResource,
  key: "at" | "arrives",
  via?: "global",
): number {
  const ts = sends
    .filter((s) => s.resource === resource && (via === undefined || s.via === via))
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
      // #768: with the 1600 ms S2 interval the quick slots come a little
      // slower (≈ 2.6–3.4 s apart, quick's own pacer + request) → ≤ ~27 s.
      for (const [key, gap] of o.longestOwnGap) {
        if (key.endsWith("/s2")) expect(gap, key).toBeLessThan(30_000);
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

/** #768: per run and resource, the gap between two consecutive sends on
 * different sides of an own ↔ global switch (smallest). */
function minSwitchGap(sends: Send[], client: string, resource: PacerResource): number {
  const own = sends
    .filter((s) => s.client === client && s.resource === resource)
    .sort((a, b) => a.at - b.at);
  let min = Number.POSITIVE_INFINITY;
  for (let i = 1; i < own.length; i += 1) {
    if (own[i]!.via !== own[i - 1]!.via) min = Math.min(min, own[i]!.at - own[i - 1]!.at);
  }
  return min;
}

function expectGlobalSpacing(o: Outcome): void {
  expect(minGap(o.sends, "s2", "at", "global")).toBeGreaterThanOrEqual(PACER_MIN_GAP_MS.s2);
  expect(minGap(o.sends, "arxiv", "at", "global")).toBeGreaterThanOrEqual(PACER_MIN_GAP_MS.arxiv);
  expect(minGap(o.sends, "s2", "arrives", "global")).toBeGreaterThanOrEqual(1000);
  expect(minGap(o.sends, "arxiv", "arrives", "global")).toBeGreaterThanOrEqual(15_000);
}

function expectAllDone(o: Outcome, plans: Plan[]): void {
  for (const p of plans) {
    expect(
      o.sends.filter((s) => s.client === p.name),
      p.name,
    ).toHaveLength(p.s2Sends + p.arxivSends);
  }
}

describe("#768 review: failures, restarts, more runs and the kill switch (same sim)", () => {
  it("3 runs, 2 of them failing closed for minutes (5xx / timeouts): they send nothing meanwhile; pair gaps hold", async () => {
    const plans: Plan[] = [
      {
        name: "bg1",
        lane: "background",
        net: GITHUB_RUNNER,
        startMs: 0,
        s2Sends: 120,
        arxivSends: 5,
        faults: [{ from: 60_000, to: 300_000, kind: "5xx" }],
      },
      {
        name: "bg2",
        lane: "background",
        net: GITHUB_RUNNER,
        startMs: 500,
        s2Sends: 120,
        arxivSends: 5,
        faults: [{ from: 90_000, to: 200_000, kind: "timeout" }],
      },
      {
        name: "quick",
        lane: "quick",
        net: GITHUB_RUNNER,
        startMs: 30_000,
        s2Sends: 50,
        arxivSends: 6,
      },
    ];
    for (const seed of [21, 22]) {
      const o = await simulate(seed, plans);
      console.log(report(seed, o));
      expectAllDone(o, plans);
      // nothing but the global Pacer, ever (fail closed, never an own interval)
      expect(o.sends.every((s) => s.via === "global")).toBe(true);
      for (const c of o.clients.values()) expect(c.stats.ownSends).toBe(0);
      expect(o.clients.get("bg1")!.stats.probes).toBeGreaterThan(2);
      expect(o.clients.get("bg2")!.stats.probes).toBeGreaterThan(0);
      expect(o.clients.get("bg1")!.stats.closedWaitMs).toBeGreaterThan(0);
      // silent while failed closed
      const during = (name: string, a: number, b: number) =>
        o.sends.filter((s) => s.client === name && s.at >= a && s.at < b);
      expect(during("bg1", 65_000, 300_000)).toEqual([]);
      expect(during("bg2", 95_000, 200_000)).toEqual([]);
      // and back on the Pacer afterwards
      expect(o.clients.get("bg1")!.modeOf("s2")).toBe("global");
      // the pair gaps: S2 ≥ 1300 ms at the send / ≥ 1000 ms on arrival,
      // arXiv ≥ 15.5 s / 15 s — the reviewer's 2 fallen-back + 1 on the
      // Pacer case no longer exists
      expectGlobalSpacing(o);
    }
  });

  it("random transient 5xx / timeouts on 3 % of the calls: retried, spacing holds, nobody leaves the Pacer for long", async () => {
    const plans = TWO_BACKGROUND_ONE_QUICK();
    const o = await simulate(31, plans, 60 * 60_000, { randomFaultRate: 0.03 });
    console.log(report(31, o));
    expectAllDone(o, plans);
    expect(o.sends.every((s) => s.via === "global")).toBe(true);
    const retried = [...o.clients.values()].reduce((n, c) => n + c.stats.transientRetries, 0);
    expect(retried).toBeGreaterThan(0);
    expectGlobalSpacing(o);
  });

  it("the DO is evicted mid-run twice (state rehydrated, 503 while restarting): spacing holds", async () => {
    const plans = TWO_BACKGROUND_ONE_QUICK();
    const o = await simulate(41, plans, 60 * 60_000, {
      evictions: [
        { at: 120_000, downMs: 3_000 },
        { at: 400_000, downMs: 8_000 },
      ],
    });
    console.log(report(41, o));
    expectAllDone(o, plans);
    expect(o.sends.every((s) => s.via === "global")).toBe(true);
    expectGlobalSpacing(o);
  });

  it("4 background runs at once: first refused, first served — all progress, spacing holds", async () => {
    const plans: Plan[] = ["b1", "b2", "b3", "b4"].map((name, i) => ({
      name,
      lane: "background" as const,
      net: GITHUB_RUNNER,
      startMs: i * 300,
      s2Sends: 80,
      arxivSends: 3,
    }));
    const o = await simulate(51, plans);
    console.log(report(51, o));
    expectAllDone(o, plans);
    expectGlobalSpacing(o);
    // 320 S2 sends at the Pacer's pace, shared fairly: ≈ 320 × 1.6 s
    expect(o.endMs).toBeLessThan(320 * PACER_INTERVAL_MS.s2 * 1.3);
    // the waiters behind the head poll by their place in the queue (#768):
    // a few Worker requests per send, not one per 200 ms per run
    expect(o.workerRequests / o.sends.length).toBeLessThan(5);
    for (const [key, gap] of o.longestOwnGap) {
      if (key.endsWith("/s2")) expect(gap, key).toBeLessThan(30_000);
    }
  });

  it("the kill switch mid-run and back (404 ↔ 200): own pacer, re-probe, switch spacing ≥ one interval", async () => {
    // Long enough that every run is still sending when the Pacer is back.
    const plans = TWO_BACKGROUND_ONE_QUICK().map((p) => ({
      ...p,
      s2Sends: 400,
    }));
    const off = 120_000;
    const on = 300_000;
    for (const seed of [61, 62]) {
      const o = await simulate(seed, plans, 60 * 60_000, { disabled: [[off, on]] });
      console.log(report(seed, o));
      expectAllDone(o, plans);
      // while off: only own sends; global sends never during the window
      expect(o.sends.filter((s) => s.via === "global" && s.at >= off + 1_000 && s.at < on)).toEqual(
        [],
      );
      expect(o.sends.some((s) => s.via === "own")).toBe(true);
      for (const p of plans) {
        const c = o.clients.get(p.name)!;
        // back on the Pacer: no own send later than one re-probe after it is on
        const lastOwn = Math.max(
          ...o.sends.filter((s) => s.client === p.name && s.via === "own").map((s) => s.at),
          0,
        );
        expect(lastOwn, p.name).toBeLessThan(on + PACER_KILL_REPROBE_MS + 20_000);
        expect(c.modeOf("s2"), p.name).toBe("global");
        // within the run, across every switch: ≥ one Pacer interval
        for (const resource of ["s2", "arxiv"] as const) {
          expect(
            minSwitchGap(o.sends, p.name, resource),
            `${p.name}/${resource}`,
          ).toBeGreaterThanOrEqual(PACER_INTERVAL_MS[resource]);
        }
      }
      // every global send of every run stays ≥ the min gap from the others
      expectGlobalSpacing(o);
    }
  });
});
