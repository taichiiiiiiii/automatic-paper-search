/**
 * #742 stage 1 PR2: the global Pacer client (design 56 §1.5) and its wiring
 * into the S2 pacer (s2Citations.ts, #555) and the arXiv pacer
 * (arxivPacer.ts, #605). Fake HTTP and a virtual clock only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FetchInit, HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import {
  EXIT_PACER_FATAL,
  PACER_429_FAST_POLLS,
  PACER_429_SLOW_POLL_MS,
  PACER_CLOSED_REPROBE_MS,
  PACER_DEFAULT_INTERVAL_MS,
  PACER_FOREIGN_429_MS,
  PACER_GRACE_ARXIV_MS,
  PACER_GRACE_MISS_LIMIT,
  PACER_GRACE_MS,
  PACER_GRACE_S2_MS,
  PACER_KILL_REPROBE_MS,
  PACER_MAX_ROUNDS_PER_ACQUIRE,
  PACER_MAX_SPAN,
  PACER_MIN_GAP_MS,
  PACER_ROUNDS_LOG_EVERY,
  PACER_THROTTLE_MAX_MS,
  PACER_THROTTLE_MS,
  PACER_TRANSIENT_ATTEMPTS,
  PACER_UNANSWERED_MAX_MS,
  PACER_WAIT_LOG_EVERY_MS,
  PacerClient,
  PacerFatalError,
  type PacerFetch,
  type PacerGate,
  type PacerHttpResponse,
  type PacerLane,
  type PacerResource,
  pacerClientFromEnv,
  pacerGatedMs,
  pacerLaneFromEnv,
  pacerRunIdFromEnv,
  processPacerGate,
  resetProcessPacerGateForTests,
  withPacerGate,
} from "../../../src/lineage/shared/pacerClient.js";
import {
  ArxivPacer,
  GATE_HANDOFF_MAX_MS,
  PRIORITY_DEMAND,
  PRIORITY_PREFETCH,
  processArxivPacer,
} from "../../../src/lineage/theme/arxivPacer.js";
import { S2_KEYED_INTERVAL_MS, S2CitationSource } from "../../../src/lineage/theme/s2Citations.js";

const URL_BASE = "https://pacer.example.workers.dev";
const TOKEN = "test-pacer-token";

function answer(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): PacerHttpResponse {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    headers: { get: (k) => h.get(k.toLowerCase()) ?? null },
    json: async () => body,
  };
}

type Step = PacerHttpResponse | Error;

interface Harness {
  client: PacerClient;
  calls: Array<{ op: string; body: Record<string, unknown>; at: number; auth: string }>;
  sleeps: number[];
  warnings: string[];
  clock: { t: number };
}

/** `script` answers the calls in order; `overshoot` adds that many ms to
 * the n-th sleep (a blocked event loop); `replyDelayMs[n]` is how long the
 * n-th Pacer call takes (the clock moves while the answer travels). */
function harness(
  lane: PacerLane,
  script: Step[],
  overshoot: Record<number, number> = {},
  replyDelayMs: Record<number, number> = {},
  onFatal?: (reason: string) => void,
): Harness {
  const clock = { t: 1_000 };
  const calls: Harness["calls"] = [];
  const sleeps: number[] = [];
  const warnings: string[] = [];
  const queue = [...script];
  const fetchImpl: PacerFetch = async (url, init) => {
    const op = url.slice(`${URL_BASE}/api/pacer/`.length);
    calls.push({
      op,
      body: JSON.parse(init.body) as Record<string, unknown>,
      at: clock.t,
      auth: init.headers.authorization ?? "",
    });
    expect(init.headers["content-type"]).toBe("application/json");
    const next = queue.shift();
    clock.t += replyDelayMs[calls.length - 1] ?? 0;
    if (next === undefined) throw new Error(`unscripted call ${op}`);
    if (next instanceof Error) throw next;
    return next;
  };
  const client = new PacerClient({
    url: `${URL_BASE}/`,
    token: TOKEN,
    lane,
    runId: "123-1",
    fetchImpl,
    clock: () => clock.t,
    sleep: async (ms) => {
      sleeps.push(ms);
      // A runaway loop (e.g. failing closed on an unscripted call) must end
      // the test, not spin on resolved sleeps.
      if (sleeps.length > 50_000) throw new Error("runaway: too many sleeps");
      clock.t += ms + (overshoot[sleeps.length - 1] ?? 0);
    },
    logger: { warn: (m) => warnings.push(m) },
    ...(onFatal ? { onFatal } : {}),
  });
  return { client, calls, sleeps, warnings, clock };
}

const granted = (id: string, waitMs: number, notBefore = 9_999_999_999_999) =>
  answer(200, { ok: true, reservationId: id, notBefore, waitMs, expiresAt: notBefore + 5000 });
const OK = answer(200, { ok: true });
const ops = (h: Harness) => h.calls.map((c) => c.op);

afterEach(() => {
  resetProcessPacerGateForTests();
});

describe("off by default: no network change when the env is unset", () => {
  it("pacerClientFromEnv is null unless URL and token are both set (https only)", () => {
    expect(pacerClientFromEnv({})).toBeNull();
    expect(pacerClientFromEnv({ PAPERPILOT_PACER_URL: URL_BASE })).toBeNull();
    expect(pacerClientFromEnv({ PAPERPILOT_PACER_TOKEN: TOKEN })).toBeNull();
    expect(pacerClientFromEnv({ PAPERPILOT_PACER_URL: " ", PAPERPILOT_PACER_TOKEN: TOKEN })).toBe(
      null,
    );
    const warn: string[] = [];
    expect(
      pacerClientFromEnv(
        { PAPERPILOT_PACER_URL: "http://plain.example", PAPERPILOT_PACER_TOKEN: TOKEN },
        { logger: { warn: (m) => warn.push(m) } },
      ),
    ).toBeNull();
    expect(warn.join()).not.toContain(TOKEN);
    const c = pacerClientFromEnv({
      PAPERPILOT_PACER_URL: URL_BASE,
      PAPERPILOT_PACER_TOKEN: TOKEN,
      PAPERPILOT_PACER_LANE: "quick",
    });
    expect(c).toBeInstanceOf(PacerClient);
    expect(c?.lane).toBe("quick");
  });

  it("this test process has no Pacer env, so the process gates are off", () => {
    expect(process.env.PAPERPILOT_PACER_URL ?? "").toBe("");
    expect(processPacerGate()).toBeNull();
  });

  it("S2CitationSource and the arXiv pacer send only their own requests (env unset)", async () => {
    const urls: string[] = [];
    const sleeps: number[] = [];
    const s2 = new S2CitationSource(null, {
      fetchImpl: async (url: string): Promise<HttpResponseLike> => {
        urls.push(url);
        return {
          status: 200,
          headers: { get: () => null },
          json: async () => ({ data: [] }),
        };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      apiKey: "k",
    });
    await s2.referenceList({
      paperId: "openalex:W2",
      title: "A",
      year: 2020,
      externalIds: { ArXiv: "1710.10903" },
    });
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.startsWith("https://api.semanticscholar.org/"))).toBe(true);
    // processArxivPacer is built without a gate when the env is unset.
    const pacer = processArxivPacer() as unknown as { deps: { gate: PacerGate | null } };
    expect(pacer.deps.gate).toBeNull();
  });
});

describe("env: lane and run id", () => {
  it("lane: quick only when PAPERPILOT_PACER_LANE=quick; default background", () => {
    expect(pacerLaneFromEnv({})).toBe("background");
    expect(pacerLaneFromEnv({ PAPERPILOT_PACER_LANE: "quick" })).toBe("quick");
    expect(pacerLaneFromEnv({ PAPERPILOT_PACER_LANE: "background" })).toBe("background");
    expect(pacerLaneFromEnv({ PAPERPILOT_PACER_LANE: "urgent" })).toBe("background");
  });

  it("runId = GITHUB_RUN_ID-GITHUB_RUN_ATTEMPT (DO's run id pattern)", () => {
    expect(pacerRunIdFromEnv({ GITHUB_RUN_ID: "17000000001", GITHUB_RUN_ATTEMPT: "2" })).toBe(
      "17000000001-2",
    );
    expect(pacerRunIdFromEnv({ GITHUB_RUN_ID: "17000000001" })).toBe("17000000001-1");
    expect(pacerRunIdFromEnv({ GITHUB_RUN_ID: "x y" })).toMatch(/^local-[0-9]+$/);
  });
});

describe("quick lane", () => {
  it("waits waitMs on the local clock (not the absolute notBefore) and does not commit", async () => {
    const h = harness("quick", [granted("s2_a", 700)]);
    await h.client.acquire("s2");
    expect(h.sleeps).toEqual([700]);
    expect(ops(h)).toEqual(["reserve"]);
    expect(h.calls[0]?.body).toEqual({ resource: "s2", lane: "quick", runId: "123-1", v: 2 });
    expect(h.calls[0]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(h.client.stats.commits).toBe(0);
  });

  it("waitMs 0: no sleep at all", async () => {
    const h = harness("quick", [granted("arxiv_a", 0)]);
    await h.client.acquire("arxiv");
    expect(h.sleeps).toEqual([]);
  });
});

describe("grace: a late wake-up gives the slot up and reserves again", () => {
  it(`S2: overshoot > ${PACER_GRACE_MS.s2} ms -> cancel + re-reserve`, async () => {
    const h = harness(
      "quick",
      [
        granted("s2_a", 1000),
        answer(409, { ok: false, error: "already_started" }),
        granted("s2_b", 1250),
      ],
      { 0: PACER_GRACE_MS.s2 + 1 },
    );
    await h.client.acquire("s2");
    expect(ops(h)).toEqual(["reserve", "cancel", "reserve"]);
    expect(h.calls[1]?.body).toEqual({ reservationId: "s2_a", v: 2 });
    expect(h.sleeps).toEqual([1000, 1250]);
    expect(h.client.stats.graceRetries).toBe(1);
    expect(h.client.fallbackReason).toBeNull();
  });

  it("S2: overshoot within the grace sends", async () => {
    const h = harness("quick", [granted("s2_a", 1000)], { 0: PACER_GRACE_MS.s2 });
    await h.client.acquire("s2");
    expect(ops(h)).toEqual(["reserve"]);
  });

  it("grace values (#766): S2 300 ms (reserve round trip max 296 ms), arXiv 1 s", () => {
    expect(PACER_GRACE_MS).toEqual({ s2: PACER_GRACE_S2_MS, arxiv: PACER_GRACE_ARXIV_MS });
    expect(PACER_GRACE_S2_MS).toBe(300);
    expect(PACER_GRACE_ARXIV_MS).toBe(1_000);
  });

  it("#766: the grace is capped at the granted intervalMs − min gap (an older Pacer's 1250 ms → 150 ms)", async () => {
    const withInterval = (id: string, waitMs: number, intervalMs: number) =>
      answer(200, { ok: true, reservationId: id, notBefore: 1, waitMs, intervalMs });
    // 1450 − 1300 = 150: 151 ms late is a miss even though the grace is 300.
    const old = harness("quick", [withInterval("s2_a", 1000, 1450), OK, granted("s2_b", 0)], {
      0: 151,
    });
    await old.client.acquire("s2");
    expect(ops(old)).toEqual(["reserve", "cancel", "reserve"]);
    // The new interval (#768): 1600 − 1300 = 300.
    const now = harness("quick", [withInterval("s2_a", 1000, 1600)], { 0: 300 });
    await now.client.acquire("s2");
    expect(ops(now)).toEqual(["reserve"]);
    expect(PACER_MIN_GAP_MS).toEqual({ s2: 1300, arxiv: 15_500 });
  });

  it("arXiv: 1 s grace", async () => {
    const ok = harness("quick", [granted("arxiv_a", 15_000)], { 0: PACER_GRACE_MS.arxiv });
    await ok.client.acquire("arxiv");
    expect(ops(ok)).toEqual(["reserve"]);
    const late = harness("quick", [granted("arxiv_a", 15_000), OK, granted("arxiv_b", 0)], {
      0: PACER_GRACE_MS.arxiv + 1,
    });
    await late.client.acquire("arxiv");
    expect(ops(late)).toEqual(["reserve", "cancel", "reserve"]);
  });

  it("#766: a background slot reached late is still claimed; the DO's sendWithinMs decides", async () => {
    // 400 ms late on the reserve clock (old rule: a miss), but the commit
    // reply comes 100 ms after the commit request and the DO allows 300.
    const h = harness(
      "background",
      [granted("s2_a", 500), answer(200, { ok: true, sendWithinMs: 300 })],
      { 0: 400 },
      { 1: 100 },
    );
    await h.client.acquire("s2");
    expect(ops(h)).toEqual(["reserve", "commit"]);
    expect(h.client.stats.graceRetries).toBe(0);
    expect(h.client.stats.sends).toBe(1);
  });

  it("#766: commit reply later than sendWithinMs (measured from the commit request): not sent, no cancel", async () => {
    const h = harness(
      "background",
      [
        granted("s2_a", 500),
        answer(200, { ok: true, sendWithinMs: 150 }),
        granted("s2_b", 500),
        answer(200, { ok: true, sendWithinMs: 150 }),
      ],
      {},
      { 1: 151, 3: 150 },
    );
    await h.client.acquire("s2");
    expect(ops(h)).toEqual(["reserve", "commit", "reserve", "commit"]);
    expect(h.client.stats.lateClaims).toBe(1);
    expect(h.client.stats.cancels).toBe(0);
    // A negative allowance (the slot was claimed too late) never sends.
    const neg = harness("background", [
      granted("s2_a", 500),
      answer(200, { ok: true, sendWithinMs: -1 }),
      granted("s2_b", 0),
    ]);
    await neg.client.acquire("s2");
    expect(neg.client.stats.lateClaims).toBe(1);
  });

  it("lateness counts the reserve reply's travel time (measured from before the request)", async () => {
    // Sleep itself is exact; the reply alone takes grace + 1 ms.
    for (const resource of ["s2", "arxiv"] as const) {
      const g = PACER_GRACE_MS[resource];
      const late = harness(
        "quick",
        [granted(`${resource}_a`, 1000), OK, granted(`${resource}_b`, 0)],
        {},
        { 0: g + 1 },
      );
      await late.client.acquire(resource);
      expect(ops(late), resource).toEqual(["reserve", "cancel", "reserve"]);
      // Reply delay + sleep overshoot add up: each alone is within the grace.
      const sum = harness(
        "quick",
        [granted(`${resource}_a`, 1000), OK, granted(`${resource}_b`, 0)],
        {
          0: Math.ceil(g / 2) + 1,
        },
        { 0: Math.ceil(g / 2) },
      );
      await sum.client.acquire(resource);
      expect(ops(sum), resource).toEqual(["reserve", "cancel", "reserve"]);
      const ok = harness("quick", [granted(`${resource}_a`, 1000)], { 0: g - 10 }, { 0: 10 });
      await ok.client.acquire(resource);
      expect(ops(ok), resource).toEqual(["reserve"]);
    }
  });
});

describe("background lane: claim with commit, send only on 200", () => {
  it("commits at notBefore (after waitMs) and resolves on 200", async () => {
    const h = harness("background", [granted("arxiv_a", 15_000), OK]);
    await h.client.acquire("arxiv");
    expect(ops(h)).toEqual(["reserve", "commit"]);
    expect(h.calls[1]!.at - h.calls[0]!.at).toBe(15_000);
    expect(h.calls[1]?.body).toEqual({ reservationId: "arxiv_a", v: 2 });
  });

  it("409 preempted -> re-reserve (no send on the lost slot)", async () => {
    const h = harness("background", [
      granted("arxiv_a", 14_000),
      answer(409, { ok: false, error: "preempted" }),
      granted("arxiv_b", 15_000),
      OK,
    ]);
    await h.client.acquire("arxiv");
    expect(ops(h)).toEqual(["reserve", "commit", "reserve", "commit"]);
    expect(h.calls[3]?.body).toEqual({ reservationId: "arxiv_b", v: 2 });
    expect(h.client.stats.claimRetries).toBe(1);
  });

  it("waitMs 0: already due, cannot be preempted -> no commit", async () => {
    const h = harness("background", [granted("s2_a", 0)]);
    await h.client.acquire("s2");
    expect(ops(h)).toEqual(["reserve"]);
    expect(h.client.stats.commits).toBe(0);
  });

  it("409 too_early -> cancel + re-reserve; 404 expired -> re-reserve", async () => {
    const h = harness("background", [
      granted("s2_a", 10),
      answer(409, { ok: false, error: "too_early" }),
      OK,
      granted("s2_b", 10),
      answer(404, { ok: false, error: "unknown_or_expired" }),
      granted("s2_c", 10),
      OK,
    ]);
    await h.client.acquire("s2");
    expect(ops(h)).toEqual([
      "reserve",
      "commit",
      "cancel",
      "reserve",
      "commit",
      "reserve",
      "commit",
    ]);
    expect(h.client.stats.claimRetries).toBe(2);
  });
});

describe("429: back off per retryAfterMs / Retry-After", () => {
  it("queue_full waits retryAfterMs then reserves again", async () => {
    const h = harness("quick", [
      answer(429, { ok: false, error: "queue_full", retryAfterMs: 1250 }, { "retry-after": "2" }),
      granted("s2_a", 0),
    ]);
    await h.client.acquire("s2");
    expect(h.sleeps).toEqual([1250]);
    expect(ops(h)).toEqual(["reserve", "reserve"]);
  });

  it("falls back to the Retry-After header (seconds)", async () => {
    const h = harness("background", [
      answer(429, { ok: false, error: "background_blocked" }, { "retry-after": "3" }),
      granted("arxiv_a", 0),
    ]);
    await h.client.acquire("arxiv");
    expect(h.sleeps).toEqual([3000]);
  });
});

describe("Pacer pressure never switches the Pacer off (PR2b)", () => {
  it("sustained 429 (an hour of background_blocked) keeps waiting, then sends via the Pacer", async () => {
    const n = 3600; // 1 s each = 60 min, past the old 15 min give-up
    const script: Step[] = [];
    for (let i = 0; i < n; i++) {
      script.push(answer(429, { ok: false, error: "background_blocked", retryAfterMs: 1000 }));
    }
    script.push(granted("arxiv_a", 500), OK, granted("arxiv_b", 0));
    const h = harness("background", script);
    await h.client.acquire("arxiv");
    expect(h.client.fallbackReason).toBeNull();
    expect(h.client.stats.backoffs).toBe(n);
    expect(ops(h).slice(-2)).toEqual(["reserve", "commit"]);
    // progress lines only (every 5 min of back-off), never the fallback line
    expect(h.warnings).toHaveLength(Math.floor((n * 1000) / PACER_WAIT_LOG_EVERY_MS));
    expect(h.warnings.every((w) => /still waiting for a arxiv slot/.test(w))).toBe(true);
    // the gate is still on for the next request
    await h.client.acquire("arxiv");
    expect(ops(h).at(-1)).toBe("reserve");
    expect(h.client.fallbackReason).toBeNull();
  });

  it("many re-reservations (preempted again and again) keep the gate", async () => {
    const n = PACER_ROUNDS_LOG_EVERY * 2 + 3;
    const script: Step[] = [];
    for (let i = 0; i < n; i++) {
      script.push(granted(`s2_${i}`, 100), answer(409, { ok: false, error: "preempted" }));
    }
    script.push(granted("s2_last", 100), OK);
    const h = harness("background", script);
    await h.client.acquire("s2");
    expect(h.client.fallbackReason).toBeNull();
    expect(h.client.stats.claimRetries).toBe(n);
    expect(h.calls.at(-1)?.body).toEqual({ reservationId: "s2_last", v: 2 });
    expect(h.warnings).toHaveLength(2);
    expect(h.warnings[0]).toMatch(/still no s2 slot after 20 reservations/);
  });
});

describe("#768 (L1): a broken Pacer fails closed — no send until it answers again", () => {
  const unreachable = (): Step => new TypeError("fetch failed");
  const timeout = (): Step => Object.assign(new Error("timed out"), { name: "TimeoutError" });
  const unavailable = (): Step => answer(503, { ok: false, error: "pacer_unavailable" });
  // #766: transient errors are retried (5 attempts, 1/2/4/8 s apart) first.
  const transient: Array<[string, () => Step]> = [
    ["unreachable", unreachable],
    ["timeout", timeout],
    ["5xx", unavailable],
  ];
  for (const [name, step] of transient) {
    it(`${name}: retried ${PACER_TRANSIENT_ATTEMPTS} times, then no send; one probe every ${PACER_CLOSED_REPROBE_MS / 1000} s until it answers`, async () => {
      const h = harness("quick", [
        ...Array.from({ length: PACER_TRANSIENT_ATTEMPTS }, step),
        step(), // probe 1: still broken (one request, no retries)
        step(), // probe 2
        granted("s2_a", 0), // probe 3: the Pacer is back — its slot is used
      ]);
      const t0 = h.clock.t;
      await h.client.acquire("s2");
      expect(ops(h)).toEqual(Array(PACER_TRANSIENT_ATTEMPTS + 3).fill("reserve"));
      expect(h.sleeps).toEqual([
        1000,
        2000,
        4000,
        8000,
        PACER_CLOSED_REPROBE_MS,
        PACER_CLOSED_REPROBE_MS,
        PACER_CLOSED_REPROBE_MS,
      ]);
      // nothing was sent before the Pacer granted the slot
      expect(h.client.stats.sends).toBe(1);
      expect(h.client.stats.ownSends).toBe(0);
      expect(h.client.stats.probes).toBe(3);
      expect(h.client.stats.closedWaitMs).toBe(3 * PACER_CLOSED_REPROBE_MS);
      expect(h.clock.t - t0).toBe(15_000 + 3 * PACER_CLOSED_REPROBE_MS);
      expect(h.client.fallbackReason).toBeNull();
      expect(h.client.modeOf("s2")).toBe("global");
      expect(h.warnings).toHaveLength(2);
      expect(h.warnings[0]).toMatch(/^global pacer: s2: .*failing closed — no s2 request/);
      expect(h.warnings[1]).toMatch(
        /^global pacer: s2: the Pacer answers again after 135 s closed/,
      );
      for (const w of h.warnings) expect(w).not.toContain(TOKEN);
    });
  }

  it("a blip shorter than the retries keeps the Pacer", async () => {
    const h = harness("quick", [unreachable(), unavailable(), granted("s2_a", 0)]);
    await h.client.acquire("s2");
    expect(h.client.fallbackReason).toBeNull();
    expect(h.client.stats.sends).toBe(1);
    expect(h.client.stats.probes).toBe(0);
  });

  // #769: 401/403 end the run instead (see the #769 tests below).
  const final: Array<[string, () => Step]> = [
    ["malformed", () => answer(200, { ok: true })],
    ["unexpected 4xx", () => answer(400, { ok: false, error: "invalid_body" })],
  ];
  for (const [name, step] of final) {
    it(`${name}: fails closed at once (no retries), probes until a proper answer`, async () => {
      const h = harness("quick", [step(), step(), granted("s2_a", 0)]);
      await h.client.acquire("s2");
      expect(ops(h)).toEqual(["reserve", "reserve", "reserve"]);
      expect(h.sleeps).toEqual([PACER_CLOSED_REPROBE_MS, PACER_CLOSED_REPROBE_MS]);
      expect(h.client.stats.sends).toBe(1);
      expect(h.client.stats.ownSends).toBe(0);
      expect(h.warnings[0]).toMatch(/failing closed/);
      expect(h.warnings[0]).not.toContain(TOKEN);
    });
  }

  /** A client whose probe waits block until `release()` and whose fetch
   * answers by resource (so concurrent callers of two resources cannot
   * take each other's answers). */
  const gated = (lane: PacerLane, scripts: Record<PacerResource, Step[]>) => {
    const clock = { t: 1_000 };
    const calls: Array<{ op: string; resource: PacerResource }> = [];
    const releases: Array<() => void> = [];
    const client = new PacerClient({
      url: URL_BASE,
      token: TOKEN,
      lane,
      runId: "1-1",
      clock: () => clock.t,
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        const resource: PacerResource =
          body.resource === "arxiv" || String(body.reservationId ?? "").startsWith("arxiv_")
            ? "arxiv"
            : "s2";
        calls.push({ op: url.slice(url.lastIndexOf("/") + 1), resource });
        const next = scripts[resource].shift();
        if (next === undefined) throw new Error("unscripted");
        if (next instanceof Error) throw next;
        return next;
      },
      sleep: (ms) =>
        ms === PACER_CLOSED_REPROBE_MS
          ? new Promise<void>((r) =>
              releases.push(() => {
                clock.t += ms;
                r();
              }),
            )
          : Promise.resolve(),
      logger: { warn: () => {} },
    });
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 200; i++) await Promise.resolve();
    };
    return { client, calls, releases, flush };
  };

  it("concurrent callers share one probe (one Worker request per probe interval)", async () => {
    const g = gated("background", {
      s2: [
        answer(200, { ok: true }), // malformed (#769: a 401 ends the run)
        answer(200, { ok: true }), // probe 1 (shared by all three)
        granted("s2_a", 0), // probe 2: back
        granted("s2_b", 0),
        granted("s2_c", 0),
      ],
      arxiv: [],
    });
    const a = g.client.acquire("s2");
    await g.flush();
    expect(g.client.modeOf("s2")).toBe("closed");
    const b = g.client.acquire("s2");
    const c = g.client.acquire("s2");
    await g.flush();
    expect(g.calls).toHaveLength(1); // b and c wait for the probe
    g.releases.shift()?.();
    await g.flush();
    expect(g.calls).toHaveLength(2); // probe 1: one request
    expect(g.releases).toHaveLength(1);
    g.releases.shift()?.();
    await Promise.all([a, b, c]);
    expect(g.calls.map((x) => x.op)).toEqual(Array(5).fill("reserve"));
    expect(g.client.stats.probes).toBe(2);
    expect(g.client.stats.sends).toBe(3);
  });

  it("per resource: a closed S2 never holds arXiv back", async () => {
    const g = gated("quick", {
      s2: [answer(200, { ok: true }), granted("s2_a", 0)],
      arxiv: [granted("arxiv_a", 0)],
    });
    const s2 = g.client.acquire("s2");
    await g.flush();
    expect(g.client.modeOf("s2")).toBe("closed");
    await g.client.acquire("arxiv");
    expect(g.client.modeOf("arxiv")).toBe("global");
    expect(g.client.stats.sends).toBe(1); // arXiv sent while S2 is closed
    g.releases.shift()?.();
    await s2;
    expect(g.client.stats.sends).toBe(2);
  });

  it("a commit 5xx (after the retries) fails closed too; the claimed slot is not used", async () => {
    const h = harness("background", [
      granted("s2_a", 10),
      ...Array.from({ length: PACER_TRANSIENT_ATTEMPTS }, () => answer(500, {})),
      granted("s2_b", 0),
    ]);
    await h.client.acquire("s2");
    expect(ops(h).at(-1)).toBe("reserve");
    expect(h.client.stats.sends).toBe(1);
    expect(h.client.stats.probes).toBe(1);
    expect(h.warnings[0]).toMatch(/commit answered 500.*failing closed/);
  });

  it(`#769: a Pacer that never comes back ends the run after ${PACER_UNANSWERED_MAX_MS / 60_000} min (exit ${EXIT_PACER_FATAL}), sending nothing`, async () => {
    const script: Step[] = [];
    for (let i = 0; i < 400; i++) script.push(unavailable());
    const fatal: string[] = [];
    const h = harness("quick", script, {}, {}, (r) => fatal.push(r));
    const t0 = h.clock.t;
    await expect(h.client.acquire("s2")).rejects.toBeInstanceOf(PacerFatalError);
    expect(fatal).toHaveLength(1);
    expect(fatal[0]).toMatch(/^s2: no answer from the Pacer for 1\d min/);
    expect(h.client.stats.sends).toBe(0);
    expect(h.client.stats.ownSends).toBe(0);
    // closed after the 5 attempts (15 s), then one probe per 45 s: the
    // first failed probe at or after 10 min ends it
    const closedFor = h.clock.t - t0 - 15_000;
    expect(closedFor).toBeGreaterThanOrEqual(PACER_UNANSWERED_MAX_MS);
    expect(closedFor).toBeLessThan(PACER_UNANSWERED_MAX_MS + PACER_CLOSED_REPROBE_MS);
    expect(h.client.stats.probes).toBe(
      Math.ceil(PACER_UNANSWERED_MAX_MS / PACER_CLOSED_REPROBE_MS),
    );
    // a progress line about every 5 min, then the fatal line
    expect(h.warnings.filter((w) => /still failed closed/.test(w)).length).toBeGreaterThanOrEqual(
      1,
    );
    expect(h.warnings.at(-1)).toMatch(/ending the run \(exit 8\)/);
    for (const w of h.warnings) expect(w).not.toContain(TOKEN);
    // every later acquire (any resource) rejects at once, without a request
    const calls = h.calls.length;
    await expect(h.client.acquire("arxiv")).rejects.toBeInstanceOf(PacerFatalError);
    expect(h.calls.length).toBe(calls);
    expect(h.client.summary()).toMatch(/ fatal=yes /);
  });

  it("#769: a Pacer that answers again before the cap keeps the run (the clock restarts)", async () => {
    const probes = Math.ceil(PACER_UNANSWERED_MAX_MS / PACER_CLOSED_REPROBE_MS) - 1;
    const script: Step[] = [answer(200, { ok: true })]; // malformed → closed
    for (let i = 0; i < probes - 1; i++) script.push(unavailable());
    script.push(granted("s2_a", 0)); // answers just before the cap
    script.push(answer(200, { ok: true })); // breaks again: a new 10 min
    for (let i = 0; i < probes - 1; i++) script.push(unavailable());
    script.push(granted("s2_b", 0));
    const fatal: string[] = [];
    const h = harness("quick", script, {}, {}, (r) => fatal.push(r));
    await h.client.acquire("s2");
    await h.client.acquire("s2");
    expect(fatal).toEqual([]);
    expect(h.client.stats.sends).toBe(2);
  });
});

describe("#768 (C5): the kill switch (404) — own pacer, re-probe, spacing across switches", () => {
  const notFound = (): Step => answer(404, "Not Found");

  it("404: the run's own pacer as before (no extra spacing without a global send), logged once", async () => {
    const h = harness("quick", [notFound()]);
    await h.client.acquire("s2");
    await h.client.acquire("s2");
    expect(ops(h)).toEqual(["reserve"]);
    expect(h.sleeps).toEqual([]);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toMatch(
      /^global pacer: s2: disabled \(404, PACER_ENABLED off\); using this run's own pacer/,
    );
    expect(h.client.stats.ownSends).toBe(2);
    expect(h.client.modeOf("s2")).toBe("own");
  });

  it(`re-probes every ${PACER_KILL_REPROBE_MS / 1000} s; back on the Pacer once it answers, ≥ one interval after the last own send`, async () => {
    const h = harness("quick", [notFound(), notFound(), granted("s2_a", 0)]);
    await h.client.acquire("s2"); // 404 → own
    h.clock.t += PACER_KILL_REPROBE_MS - 1;
    await h.client.acquire("s2"); // still before the probe time: own, no request
    expect(ops(h)).toEqual(["reserve"]);
    const lastOwn = h.clock.t;
    h.clock.t += 1;
    await h.client.acquire("s2"); // probe: the own send was just now
    // the probe waited one interval after that own send before reserving
    expect(h.calls[1]!.at - lastOwn).toBe(PACER_DEFAULT_INTERVAL_MS.s2);
    expect(h.client.modeOf("s2")).toBe("own"); // still 404
    h.clock.t += PACER_KILL_REPROBE_MS;
    const ownBefore = h.client.stats.ownSends;
    await h.client.acquire("s2"); // probe → 200: the global slot
    expect(h.client.modeOf("s2")).toBe("global");
    expect(h.client.stats.ownSends).toBe(ownBefore);
    expect(h.client.stats.sends).toBe(1);
    expect(h.warnings.at(-1)).toMatch(/s2: the Pacer answers again; back on the global Pacer/);
  });

  it("200 → 404 mid-run: the first own send waits until the last global send is one interval old", async () => {
    const withInterval = answer(200, {
      ok: true,
      reservationId: "s2_a",
      notBefore: 1,
      waitMs: 0,
      intervalMs: 1600,
    });
    const h = harness("quick", [withInterval, notFound()]);
    await h.client.acquire("s2");
    const lastGlobal = h.clock.t;
    h.clock.t += 200;
    // 404 → own. #769 (b2): it counts from the latest point the granted
    // slot could have been sent at (notBefore + the 300 ms allowance), so
    // it waits until lastGlobal + 300 + 1600.
    await h.client.acquire("s2");
    expect(h.clock.t).toBe(lastGlobal + 300 + 1600);
    expect(h.client.stats.switchWaitMs).toBe(1700);
    await h.client.acquire("s2"); // the next own send: the run's own pacer only
    expect(h.clock.t).toBe(lastGlobal + 300 + 1600);
  });

  it("a plain 404 on commit (kill switch mid-acquire) is the kill switch, not a fail-closed", async () => {
    const h = harness("background", [granted("s2_a", 10), notFound()]);
    await h.client.acquire("s2");
    expect(h.client.modeOf("s2")).toBe("own");
    expect(h.client.stats.sends).toBe(0);
    expect(h.client.stats.ownSends).toBe(1);
  });

  it("a probe during the kill switch that gets no Pacer answer stays on the own pacer", async () => {
    const h = harness("quick", [notFound(), answer(503, {})]);
    await h.client.acquire("s2");
    h.clock.t += PACER_KILL_REPROBE_MS;
    await h.client.acquire("s2");
    expect(ops(h)).toEqual(["reserve", "reserve"]); // one request, no retries
    expect(h.client.modeOf("s2")).toBe("own");
    expect(h.client.stats.ownSends).toBe(2);
  });

  it("a probe whose reserve answers and whose commit then breaks fails closed (the Pacer is on)", async () => {
    const h = harness("background", [
      notFound(),
      granted("s2_a", 10),
      // the Pacer answered, so the commit gets the normal retries
      ...Array.from({ length: PACER_TRANSIENT_ATTEMPTS }, () => answer(503, {})),
      granted("s2_b", 0), // the fail-closed probe 45 s later
    ]);
    await h.client.acquire("s2");
    h.clock.t += PACER_KILL_REPROBE_MS;
    await h.client.acquire("s2");
    expect(h.client.modeOf("s2")).toBe("global");
    expect(h.client.stats.ownSends).toBe(1);
    expect(h.client.stats.sends).toBe(1);
    expect(h.warnings.some((w) => /failing closed/.test(w))).toBe(true);
  });
});

describe("#768: 429 handling and the throttle", () => {
  it(`a 429 without the Pacer's JSON error (Cloudflare's page) waits ≥ ${PACER_FOREIGN_429_MS / 1000} s`, async () => {
    const page: PacerHttpResponse = {
      status: 429,
      headers: { get: (k) => (k.toLowerCase() === "retry-after" ? "1" : null) },
      json: async () => {
        throw new SyntaxError("not json");
      },
    };
    const h = harness("background", [page, granted("s2_a", 0)]);
    await h.client.acquire("s2");
    expect(h.sleeps).toEqual([PACER_FOREIGN_429_MS]);
    expect(h.client.stats.foreign429s).toBe(1);
    expect(h.client.fallbackReason).toBeNull();
  });

  it(`after ${PACER_429_FAST_POLLS} Pacer 429s in a row the poll is ≥ ${PACER_429_SLOW_POLL_MS} ms`, async () => {
    const script: Step[] = [];
    for (let i = 0; i < PACER_429_FAST_POLLS + 5; i++) {
      script.push(answer(429, { ok: false, error: "background_busy", retryAfterMs: 200 }));
    }
    script.push(granted("s2_a", 0));
    const h = harness("background", script);
    await h.client.acquire("s2");
    expect(h.sleeps).toEqual([
      ...Array(PACER_429_FAST_POLLS).fill(200),
      ...Array(5).fill(PACER_429_SLOW_POLL_MS),
    ]);
  });

  it("a 429 on commit: the slot is not used; back off and reserve again", async () => {
    const h = harness("background", [
      granted("s2_a", 10),
      answer(429, { ok: false, error: "x", retryAfterMs: 500 }),
      granted("s2_b", 0),
    ]);
    await h.client.acquire("s2");
    expect(ops(h)).toEqual(["reserve", "commit", "reserve"]);
    expect(h.client.stats.sends).toBe(1);
    expect(h.client.fallbackReason).toBeNull();
  });

  it("the throttle after many unusable slots grows 5 → 10 → 20 → 30 s", async () => {
    const n = PACER_MAX_ROUNDS_PER_ACQUIRE + 6;
    const script: Step[] = [];
    for (let i = 0; i < n; i++) {
      script.push(granted(`s2_${i}`, 100), answer(409, { ok: false, error: "preempted" }));
    }
    script.push(granted("s2_last", 100), OK);
    const h = harness("background", script);
    await h.client.acquire("s2");
    expect(h.sleeps.filter((ms) => ms >= PACER_THROTTLE_MS)).toEqual([
      5_000,
      10_000,
      20_000,
      30_000,
      30_000,
      30_000,
      PACER_THROTTLE_MAX_MS,
    ]);
  });
});

describe("#768: the stats line has the per-resource Worker requests and a per-day estimate", () => {
  it("req_s2 / req_arxiv and req_per_day_*", async () => {
    const h = harness("background", [granted("s2_a", 0), granted("arxiv_a", 500), OK]);
    await h.client.acquire("s2");
    await h.client.acquire("arxiv");
    h.clock.t = 1_000 + 86_400_000 / 2; // half a day after the client started
    const s = h.client.summary();
    expect(s).toContain("req_s2=1 req_arxiv=2 req_per_day_s2=2 req_per_day_arxiv=4");
    expect(s).toContain("mode_s2=global mode_arxiv=global");
  });
});

/** A gate that records its wait on a shared event log. */
function recordingGate(log: string[], waitMs: number, clock: { t: number }): PacerGate {
  return {
    acquire: async (resource: PacerResource) => {
      log.push(`gate:${resource}:start`);
      await Promise.resolve();
      clock.t += waitMs;
      log.push(`gate:${resource}:done`);
    },
  };
}

describe("wiring: the gate runs after the local pacer and before the request", () => {
  it("S2: fetchImpl (and its 30 s timeout) starts only after the gate's wait", async () => {
    const log: string[] = [];
    const clock = { t: 0 };
    const inits: FetchInit[] = [];
    const s2 = new S2CitationSource(null, {
      fetchImpl: async (url: string, init: FetchInit): Promise<HttpResponseLike> => {
        log.push(`fetch@${clock.t}`);
        inits.push(init);
        expect(url.startsWith("https://api.semanticscholar.org/")).toBe(true);
        return { status: 200, headers: { get: () => null }, json: async () => ({ data: [] }) };
      },
      sleep: async (ms) => {
        log.push(`local-sleep:${ms}`);
        clock.t += ms;
      },
      monotonicNow: () => clock.t,
      apiKey: "k",
      globalPacer: recordingGate(log, 4_000, clock),
    });
    await s2.referenceList({
      paperId: "openalex:W2",
      title: "A",
      year: 2020,
      externalIds: { ArXiv: "1710.10903" },
    });
    await s2.pace(); // the shared pacer (#560/#562 callers) is gated too
    expect(log.slice(0, 3)).toEqual(["gate:s2:start", "gate:s2:done", "fetch@4000"]);
    expect(inits[0]?.timeoutMs).toBe(30_000);
    // The local spacing still applies first, then the gate.
    const second = log.indexOf("gate:s2:start", 1);
    expect(log[second - 1]).toBe(`local-sleep:${S2_KEYED_INTERVAL_MS}`);
  });

  it("arXiv: the request fn (which starts its own timeout) runs after the gate", async () => {
    const log: string[] = [];
    const clock = { t: 0 };
    const pacer = new ArxivPacer({
      sleep: async (ms) => {
        log.push(`local-sleep:${ms}`);
        clock.t += ms;
      },
      clock: () => clock.t,
      delayMs: 15_000,
      gate: recordingGate(log, 2_000, clock),
    });
    await pacer.run(async () => log.push(`fetch@${clock.t}`));
    await pacer.run(async () => log.push(`fetch@${clock.t}`));
    expect(log).toEqual([
      "gate:arxiv:start",
      "gate:arxiv:done",
      "fetch@2000",
      "local-sleep:15000",
      "gate:arxiv:start",
      "gate:arxiv:done",
      "fetch@19000",
    ]);
  });

  it("arXiv: a ticket cancelled while the gate waits does not send", async () => {
    let release: () => void = () => {};
    const gate: PacerGate = {
      acquire: () =>
        new Promise<void>((r) => {
          release = r;
        }),
    };
    const pacer = new ArxivPacer({ sleep: async () => {}, clock: () => 0, delayMs: 15_000, gate });
    let sent = false;
    const ticket = pacer.schedule(async () => {
      sent = true;
      return 1;
    });
    await Promise.resolve();
    await Promise.resolve();
    ticket.cancel();
    release();
    expect(await ticket.promise).toBeNull();
    expect(sent).toBe(false);
    expect(pacer.started).toBe(0);
  });

  it("S2 + real client: a background run claims each send, quick does not", async () => {
    for (const lane of ["background", "quick"] as const) {
      const script =
        lane === "background"
          ? [granted("s2_a", 10), OK, granted("s2_b", 10), OK]
          : [granted("s2_a", 10), granted("s2_b", 10)];
      const h = harness(lane, script);
      const s2 = new S2CitationSource(null, {
        fetchImpl: async (): Promise<HttpResponseLike> => ({
          status: 200,
          headers: { get: () => null },
          json: async () => ({ data: [] }),
        }),
        sleep: async () => {},
        apiKey: "k",
        globalPacer: h.client,
      });
      await s2.pace();
      await s2.pace();
      expect(ops(h)).toEqual(
        lane === "background" ? ["reserve", "commit", "reserve", "commit"] : ["reserve", "reserve"],
      );
    }
  });
});

describe("PR2b minor: the Pacer's own fetch", () => {
  it("never follows a redirect (redirect: 'error')", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen.push(init);
      return new Response(JSON.stringify({ ok: true, reservationId: "s2_a", waitMs: 0 }), {
        status: 200,
      });
    });
    try {
      const c = new PacerClient({ url: URL_BASE, token: TOKEN, lane: "quick", runId: "1-1" });
      await c.acquire("s2");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.redirect).toBe("error");
      expect(c.fallbackReason).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("arXiv pacer: the lock held during the gate wait (PR2b)", () => {
  it("a demand that arrived during a prefetch's gate wait goes first, on that slot", async () => {
    const log: string[] = [];
    const clock = { t: 0 };
    const releases: Array<() => void> = [];
    const gate: PacerGate = {
      acquire: () =>
        new Promise<void>((r) => {
          log.push("gate");
          releases.push(r);
        }),
    };
    const pacer = new ArxivPacer({
      sleep: async (ms) => {
        clock.t += ms;
      },
      clock: () => clock.t,
      delayMs: 15_000,
      gate,
    });
    const prefetch = pacer.schedule(async () => {
      log.push("prefetch");
      return 1;
    }, PRIORITY_PREFETCH);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(log).toEqual(["gate"]);
    const demand = pacer.run(async () => {
      log.push("demand");
      return 2;
    }, PRIORITY_DEMAND);
    releases.shift()?.(); // the prefetch's slot arrives
    expect(await demand).toBe(2);
    // The demand used that slot (no second gate wait before it).
    expect(log).toEqual(["gate", "demand"]);
    // The prefetch asks the gate again, after the local delay.
    for (let i = 0; i < 20 && releases.length === 0; i++) await Promise.resolve();
    releases.shift()?.();
    expect(await prefetch.promise).toBe(1);
    expect(log).toEqual(["gate", "demand", "gate", "prefetch"]);
    expect(pacer.started).toBe(2);
  });

  it("a handed-over slot is not used once it is older than the handoff window", async () => {
    const clock = { t: 0 };
    let gates = 0;
    const releases: Array<() => void> = [];
    const gate: PacerGate = {
      acquire: () =>
        new Promise<void>((r) => {
          gates += 1;
          releases.push(r);
        }),
    };
    const pacer = new ArxivPacer({ sleep: async () => {}, clock: () => clock.t, delayMs: 0, gate });
    const ticket = pacer.schedule(async () => 1);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    ticket.cancel();
    releases.shift()?.(); // cancelled after the gate: slot handed over
    expect(await ticket.promise).toBeNull();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    clock.t += GATE_HANDOFF_MAX_MS + 1;
    const next = pacer.run(async () => 2);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(gates).toBe(2); // asked the gate again
    releases.shift()?.();
    expect(await next).toBe(2);
  });
});

describe("withPacerGate: S2 requests outside S2CitationSource (PR2b)", () => {
  const fetchImpl = async (): Promise<HttpResponseLike> => ({
    status: 200,
    headers: { get: () => null },
    json: async () => ({}),
  });

  it("no gate (env unset): the very same deps object", () => {
    const deps = { fetchImpl, now: () => 0, cacheDir: "x" };
    expect(withPacerGate(deps, null, "s2")).toBe(deps);
  });

  it("every send takes a slot first; the wait is off the deadline clock", async () => {
    const clock = { t: 0 };
    const log: string[] = [];
    const deps = {
      fetchImpl: async (url: string, _init: FetchInit) => {
        log.push(`fetch ${url}@${clock.t}`);
        return fetchImpl();
      },
      now: () => clock.t,
    };
    const gated = withPacerGate(deps, recordingGate(log, 3_000, clock), "s2");
    expect(gated).not.toBe(deps);
    await gated.fetchImpl("u1", { method: "GET", timeoutMs: 1 });
    await gated.fetchImpl("u2", { method: "GET", timeoutMs: 1 });
    expect(log).toEqual([
      "gate:s2:start",
      "gate:s2:done",
      "fetch u1@3000",
      "gate:s2:start",
      "gate:s2:done",
      "fetch u2@6000",
    ]);
    expect(gated.now?.()).toBe(0);
  });
});

describe("PR2c: lateness after the commit reply (an older Pacer without sendWithinMs)", () => {
  it("a slow commit reply past the grace: not sent, slot stays used (no cancel), reserve again", async () => {
    for (const resource of ["s2", "arxiv"] as const) {
      const g = PACER_GRACE_MS[resource];
      const h = harness(
        "background",
        [granted(`${resource}_a`, 500), OK, granted(`${resource}_b`, 300), OK],
        {},
        { 1: g + 1 }, // the commit's 200 arrives grace + 1 ms after notBefore
      );
      await h.client.acquire(resource);
      expect(ops(h), resource).toEqual(["reserve", "commit", "reserve", "commit"]);
      expect(h.calls[3]?.body).toEqual({ reservationId: `${resource}_b`, v: 2 });
      expect(h.client.stats.lateClaims).toBe(1);
      expect(h.client.stats.graceRetries).toBe(1);
      expect(h.client.stats.cancels).toBe(0);
      expect(h.client.fallbackReason).toBeNull();
    }
  });

  it("commit reply within the grace (sleep overshoot + reply delay add up) sends", async () => {
    const g = PACER_GRACE_MS.s2;
    const ok = harness("background", [granted("s2_a", 500), OK], { 0: g - 20 }, { 1: 20 });
    await ok.client.acquire("s2");
    expect(ops(ok)).toEqual(["reserve", "commit"]);
    expect(ok.client.stats.lateClaims).toBe(0);
    const late = harness(
      "background",
      [granted("s2_a", 500), OK, granted("s2_b", 0)],
      { 0: g - 20 },
      { 1: 21 },
    );
    await late.client.acquire("s2");
    expect(ops(late)).toEqual(["reserve", "commit", "reserve"]);
    expect(late.client.stats.lateClaims).toBe(1);
  });
});

describe("#766: grace misses widen the slot; never a fallback while the Pacer answers", () => {
  /** n quick-lane grace misses: each slot is overshot by grace + 1 ms. */
  const misses = (n: number, tag: string): { script: Step[]; overshoot: number[] } => {
    const script: Step[] = [];
    for (let i = 0; i < n; i++) script.push(granted(`s2_${tag}${i}`, 1000), OK);
    return { script, overshoot: Array(n).fill(PACER_GRACE_MS.s2 + 1) };
  };
  const wide = (id: string, waitMs: number, span: number) =>
    answer(200, { ok: true, reservationId: id, notBefore: 1, waitMs, intervalMs: 1600, span });

  it(`the limit is ${PACER_GRACE_MISS_LIMIT} (review: 10–20)`, () => {
    expect(PACER_GRACE_MISS_LIMIT).toBe(15);
    expect(PACER_MAX_SPAN).toBe(4);
  });

  it("sustained misses ask for span 2 (logged once, never the token); the wide slot allows one more interval", async () => {
    const { script, overshoot } = misses(PACER_GRACE_MISS_LIMIT, "m");
    // The wide slot: 1000 ms late, within 300 + (2 − 1) × 1600.
    script.push(wide("s2_w", 1000, 2));
    const h = harness("quick", script, { ...overshoot, [PACER_GRACE_MISS_LIMIT]: 1000 });
    await h.client.acquire("s2");
    expect(h.client.stats.graceRetries).toBe(PACER_GRACE_MISS_LIMIT);
    expect(h.client.fallbackReason).toBeNull();
    expect(h.client.slotSpan).toBe(2);
    expect(h.calls.at(-1)?.body).toEqual({
      resource: "s2",
      lane: "quick",
      runId: "123-1",
      span: 2,
      v: 2,
    });
    expect(h.client.stats.sends).toBe(1);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toMatch(/asking for wide slots \(span 1 → 2\)/);
    expect(h.warnings[0]).not.toContain(TOKEN);
  });

  it("an older Pacer that does not echo span: the allowance stays one slot wide", async () => {
    const { script, overshoot } = misses(PACER_GRACE_MISS_LIMIT, "m");
    script.push(granted("s2_old", 1000), OK, granted("s2_ok", 0));
    const h = harness("quick", script, { ...overshoot, [PACER_GRACE_MISS_LIMIT]: 1000 });
    await h.client.acquire("s2");
    expect(h.client.slotSpan).toBe(2);
    // the un-echoed wide slot 1000 ms late is a miss, not a send
    expect(h.client.stats.graceRetries).toBe(PACER_GRACE_MISS_LIMIT + 1);
    expect(h.client.fallbackReason).toBeNull();
  });

  it("late commit replies count as misses too", async () => {
    const script: Step[] = [];
    const replyDelayMs: Record<number, number> = {};
    for (let i = 0; i < PACER_GRACE_MISS_LIMIT; i++) {
      script.push(granted(`s2_${i}`, 500), answer(200, { ok: true, sendWithinMs: 300 }));
      replyDelayMs[2 * i + 1] = 301;
    }
    script.push(wide("s2_w", 500, 2), answer(200, { ok: true, sendWithinMs: 1700 }));
    const h = harness("background", script, {}, replyDelayMs);
    await h.client.acquire("s2");
    expect(h.client.stats.lateClaims).toBe(PACER_GRACE_MISS_LIMIT);
    expect(h.client.slotSpan).toBe(2);
    expect(h.client.fallbackReason).toBeNull();
  });

  it("a 429 (e.g. another run's background_busy) neither counts nor resets the streak (#766 livelock)", async () => {
    const n = PACER_GRACE_MISS_LIMIT - 1;
    const a = misses(n, "a");
    const script: Step[] = [
      ...a.script,
      answer(429, { ok: false, error: "background_busy", retryAfterMs: 1000 }),
      granted("s2_x", 1000),
      OK,
      wide("s2_w", 0, 2),
    ];
    const overshoot: Record<number, number> = {};
    for (let i = 0; i < n; i++) overshoot[i] = PACER_GRACE_MS.s2 + 1;
    overshoot[n + 1] = PACER_GRACE_MS.s2 + 1; // after the 429 back-off
    const h = harness("quick", script, overshoot);
    await h.client.acquire("s2");
    expect(h.client.stats.graceRetries).toBe(PACER_GRACE_MISS_LIMIT);
    expect(h.client.slotSpan).toBe(2);
    expect(h.client.fallbackReason).toBeNull();
  });

  it("a used slot resets the count (misses spread over many sends never widen)", async () => {
    const n = PACER_GRACE_MISS_LIMIT - 1;
    const script: Step[] = [];
    const overshoot: Record<number, number> = {};
    let sleep = 0;
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < n; i++) {
        script.push(granted(`s2_${round}_${i}`, 1000), OK);
        overshoot[sleep++] = PACER_GRACE_MS.s2 + 1;
      }
      script.push(granted(`s2_${round}_ok`, 1000));
      sleep++;
    }
    const h2 = harness("quick", script, overshoot);
    for (let round = 0; round < 3; round++) await h2.client.acquire("s2");
    expect(h2.client.fallbackReason).toBeNull();
    expect(h2.client.slotSpan).toBe(1);
    expect(h2.client.stats.graceRetries).toBe(3 * n);
  });

  it("#768 (L2): the streak and the span are per resource; arXiv is never widened (L3)", async () => {
    // 14 S2 misses, then an arXiv send, then one more S2 miss → S2 widens
    // (the arXiv send did not reset the S2 streak).
    const n = PACER_GRACE_MISS_LIMIT - 1;
    const a = misses(n, "a");
    const script: Step[] = [
      ...a.script,
      granted("s2_x", 1000),
      OK,
      wide("s2_w", 0, 2),
      granted("arxiv_ok", 0),
    ];
    const overshoot: Record<number, number> = {};
    for (let i = 0; i <= n; i++) overshoot[i] = PACER_GRACE_MS.s2 + 1;
    const h = harness("quick", script, overshoot);
    const s2 = h.client.acquire("s2");
    await s2;
    expect(h.client.spanOf("s2")).toBe(2);
    await h.client.acquire("arxiv");
    expect(h.client.spanOf("arxiv")).toBe(1);
    // arXiv misses, however many, never ask for a wide slot
    const script2: Step[] = [];
    for (let i = 0; i < 3 * PACER_GRACE_MISS_LIMIT; i++)
      script2.push(granted(`arxiv_${i}`, 1000), OK);
    script2.push(granted("arxiv_ok", 1000));
    const over2: Record<number, number> = {};
    for (let i = 0; i < 3 * PACER_GRACE_MISS_LIMIT; i++) over2[i] = PACER_GRACE_MS.arxiv + 1;
    const h2 = harness("quick", script2, over2);
    await h2.client.acquire("arxiv");
    expect(h2.client.spanOf("arxiv")).toBe(1);
    expect(h2.client.spanOf("s2")).toBe(1);
    expect(h2.calls.every((c) => c.body.span === undefined)).toBe(true);
    expect(h2.client.stats.widenings).toBe(0);
  });

  it("#768 (L2): an arXiv send does not reset the S2 streak", async () => {
    // S2: 14 late slots, then the Pacer breaks (a malformed answer; #769: a
    // 401 now ends the run) → S2 fails closed with
    // its streak at 14. Meanwhile arXiv sends. Then the S2 probe's slot is
    // late too: miss 15 → span 2 (a shared streak would have been reset by
    // the arXiv send and stayed at span 1).
    const clock = { t: 1_000 };
    const late = PACER_GRACE_MS.s2 + 1;
    const queue: Array<[Step, number]> = [];
    for (let i = 0; i < PACER_GRACE_MISS_LIMIT - 1; i++) {
      queue.push([granted(`s2_${i}`, 0), late], [OK, 0]);
    }
    queue.push([answer(200, { ok: true }), 0]);
    const bodies: Array<Record<string, unknown>> = [];
    let release: () => void = () => {};
    const c = new PacerClient({
      url: URL_BASE,
      token: TOKEN,
      lane: "quick",
      runId: "1-1",
      clock: () => clock.t,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(init.body) as Record<string, unknown>);
        const next = queue.shift();
        if (next === undefined) throw new Error("unscripted");
        clock.t += next[1];
        if (next[0] instanceof Error) throw next[0];
        return next[0];
      },
      sleep: (ms) =>
        ms === PACER_CLOSED_REPROBE_MS
          ? new Promise<void>((r) => {
              release = () => {
                clock.t += ms;
                r();
              };
            })
          : Promise.resolve(),
      logger: { warn: () => {} },
    });
    const s2 = c.acquire("s2");
    for (let i = 0; i < 5_000 && c.modeOf("s2") !== "closed"; i++) await Promise.resolve();
    for (let i = 0; i < 50; i++) await Promise.resolve(); // now waiting for the probe
    expect(c.modeOf("s2")).toBe("closed");
    queue.push([granted("arxiv_a", 0), 0]);
    await c.acquire("arxiv");
    expect(c.stats.sends).toBe(1);
    queue.push([granted("s2_p", 0), late], [OK, 0], [granted("s2_w", 0), 0]);
    release();
    await s2;
    expect(c.spanOf("s2")).toBe(2);
    expect(c.spanOf("arxiv")).toBe(1);
    expect(bodies.at(-1)).toEqual({ resource: "s2", lane: "quick", runId: "1-1", span: 2, v: 2 });
  });

  it(`${PACER_MAX_ROUNDS_PER_ACQUIRE} unusable slots in one acquire: warn once, then re-reserve every ${PACER_THROTTLE_MS / 1000} s`, async () => {
    const n = PACER_MAX_ROUNDS_PER_ACQUIRE + 3;
    const script: Step[] = [];
    for (let i = 0; i < n; i++) {
      script.push(granted(`s2_${i}`, 100), answer(409, { ok: false, error: "preempted" }));
    }
    script.push(granted("s2_last", 100), OK);
    const h = harness("background", script);
    await h.client.acquire("s2");
    expect(h.client.fallbackReason).toBeNull();
    expect(h.client.stats.throttledAcquires).toBe(1);
    // #768: 5 s, then doubling up to 30 s
    expect(h.sleeps.filter((ms) => ms >= PACER_THROTTLE_MS)).toEqual([
      5_000, 10_000, 20_000, 30_000,
    ]);
    expect(h.warnings.filter((w) => /unusable s2 slots in one acquire/.test(w))).toHaveLength(1);
  });
});

describe("PR2c minor: arXiv hand-over to a demand cancelled while queued", () => {
  it("the prefetch sends on the slot it handed over; gate.acquire count == sends", async () => {
    const clock = { t: 0 };
    let gates = 0;
    const releases: Array<() => void> = [];
    const gate: PacerGate = {
      acquire: () =>
        new Promise<void>((r) => {
          gates += 1;
          releases.push(r);
        }),
    };
    const pacer = new ArxivPacer({
      sleep: async (ms) => {
        clock.t += ms;
      },
      clock: () => clock.t,
      delayMs: 15_000,
      gate,
    });
    const sent: string[] = [];
    const prefetch = pacer.schedule(async () => {
      sent.push("prefetch");
      return 1;
    }, PRIORITY_PREFETCH);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(gates).toBe(1);
    // A demand queues behind the prefetch's gate wait, then is cancelled.
    const demand = pacer.schedule(async () => {
      sent.push("demand");
      return 2;
    }, PRIORITY_DEMAND);
    releases.shift()?.(); // the slot arrives: handed to the (queued) demand
    demand.cancel();
    expect(await demand.promise).toBeNull();
    expect(await prefetch.promise).toBe(1);
    expect(sent).toEqual(["prefetch"]);
    expect(gates).toBe(1); // no second gate wait: the handed slot was used
    expect(pacer.started).toBe(1);
    expect(gates).toBe(pacer.started);
  });
});

describe("PR2c minor: withPacerGate accounts per call", () => {
  const ok = async (_url: string, _init: FetchInit): Promise<HttpResponseLike> => ({
    status: 200,
    headers: { get: () => null },
    json: async () => ({}),
  });

  it("overlapping waits on one shared deps are counted once; now never runs backwards", async () => {
    const clock = { t: 0 };
    const releases: Array<() => void> = [];
    const gate: PacerGate = {
      acquire: () => new Promise<void>((r) => releases.push(r)),
    };
    const gated = withPacerGate({ fetchImpl: ok, now: () => clock.t }, gate, "s2");
    const seen: number[] = [];
    const look = () => seen.push(gated.now?.() ?? Number.NaN);
    look(); // 0
    const a = gated.fetchImpl("a", { method: "GET", timeoutMs: 1 });
    clock.t = 1_000;
    look(); // a is waiting: frozen at 0
    const b = gated.fetchImpl("b", { method: "GET", timeoutMs: 1 });
    clock.t = 3_000;
    look();
    releases.shift()?.(); // a gets its slot at 3 s
    await a;
    clock.t = 4_000;
    look(); // b still waiting
    releases.shift()?.(); // b at 4 s
    await b;
    look();
    clock.t = 4_500;
    look(); // 500 ms of real (ungated) time since
    expect(seen).toEqual([0, 0, 0, 0, 0, 500]);
    // union of [0, 4 s] — not 3 s (a) + 3 s (b) = 6 s
    expect(pacerGatedMs(gated)).toBe(4_000);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]!);
  });

  it("sequential calls: each adds only its own wait", async () => {
    const clock = { t: 0 };
    const waits = [3_000, 500];
    const gate: PacerGate = {
      acquire: async () => {
        clock.t += waits.shift() ?? 0;
      },
    };
    const gated = withPacerGate({ fetchImpl: ok, now: () => clock.t }, gate, "s2");
    await gated.fetchImpl("u1", { method: "GET", timeoutMs: 1 });
    expect(pacerGatedMs(gated)).toBe(3_000);
    clock.t += 200; // the request itself
    await gated.fetchImpl("u2", { method: "GET", timeoutMs: 1 });
    expect(pacerGatedMs(gated)).toBe(3_500);
    expect(gated.now?.()).toBe(200);
    expect(pacerGatedMs({ fetchImpl: ok })).toBe(0);
  });
});
