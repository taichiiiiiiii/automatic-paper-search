/**
 * #742 stage 1 PR2: the global Pacer client (design 56 §1.5) and its wiring
 * into the S2 pacer (s2Citations.ts, #555) and the arXiv pacer
 * (arxivPacer.ts, #605). Fake HTTP and a virtual clock only.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { FetchInit, HttpResponseLike } from "../../../src/collect/http/requestWithRetry.js";
import {
  PACER_GRACE_MS,
  PacerClient,
  type PacerFetch,
  type PacerGate,
  type PacerHttpResponse,
  type PacerLane,
  type PacerResource,
  pacerClientFromEnv,
  pacerLaneFromEnv,
  pacerRunIdFromEnv,
  processPacerGate,
  resetProcessPacerGateForTests,
} from "../../../src/lineage/shared/pacerClient.js";
import { ArxivPacer, processArxivPacer } from "../../../src/lineage/theme/arxivPacer.js";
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
 * the n-th sleep (a blocked event loop). */
function harness(lane: PacerLane, script: Step[], overshoot: Record<number, number> = {}): Harness {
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
      clock.t += ms + (overshoot[sleeps.length - 1] ?? 0);
    },
    logger: { warn: (m) => warnings.push(m) },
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
    expect(h.calls[0]?.body).toEqual({ resource: "s2", lane: "quick", runId: "123-1" });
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
    expect(h.calls[1]?.body).toEqual({ reservationId: "s2_a" });
    expect(h.sleeps).toEqual([1000, 1250]);
    expect(h.client.stats.graceRetries).toBe(1);
    expect(h.client.fallbackReason).toBeNull();
  });

  it("S2: overshoot within the grace sends", async () => {
    const h = harness("quick", [granted("s2_a", 1000)], { 0: PACER_GRACE_MS.s2 });
    await h.client.acquire("s2");
    expect(ops(h)).toEqual(["reserve"]);
  });

  it("arXiv: 2 s grace", async () => {
    const ok = harness("quick", [granted("arxiv_a", 15_000)], { 0: 1_500 });
    await ok.client.acquire("arxiv");
    expect(ops(ok)).toEqual(["reserve"]);
    const late = harness("quick", [granted("arxiv_a", 15_000), OK, granted("arxiv_b", 0)], {
      0: PACER_GRACE_MS.arxiv + 1,
    });
    await late.client.acquire("arxiv");
    expect(ops(late)).toEqual(["reserve", "cancel", "reserve"]);
  });

  it("a background slot overshot past the grace is not claimed", async () => {
    const h = harness("background", [granted("s2_a", 500), OK, granted("s2_b", 0), OK], {
      0: 400,
    });
    await h.client.acquire("s2");
    expect(ops(h)).toEqual(["reserve", "cancel", "reserve", "commit"]);
    expect(h.calls[3]?.body).toEqual({ reservationId: "s2_b" });
  });
});

describe("background lane: claim with commit, send only on 200", () => {
  it("commits at notBefore (after waitMs) and resolves on 200", async () => {
    const h = harness("background", [granted("arxiv_a", 15_000), OK]);
    await h.client.acquire("arxiv");
    expect(ops(h)).toEqual(["reserve", "commit"]);
    expect(h.calls[1]!.at - h.calls[0]!.at).toBe(15_000);
    expect(h.calls[1]?.body).toEqual({ reservationId: "arxiv_a" });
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
    expect(h.calls[3]?.body).toEqual({ reservationId: "arxiv_b" });
    expect(h.client.stats.claimRetries).toBe(1);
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
      OK,
    ]);
    await h.client.acquire("arxiv");
    expect(h.sleeps).toEqual([3000]);
  });
});

describe("fallback: the run's own pacer for the rest of the run", () => {
  const cases: Array<[string, Step]> = [
    ["unreachable", new TypeError("fetch failed")],
    ["timeout", Object.assign(new Error("timed out"), { name: "TimeoutError" })],
    ["disabled (404)", answer(404, "Not Found")],
    ["5xx", answer(503, { ok: false, error: "pacer_unavailable" })],
    ["401", answer(401, { ok: false, error: "unauthorized" })],
    ["malformed", answer(200, { ok: true })],
  ];
  for (const [name, step] of cases) {
    it(`${name}: logs once, then no more Pacer calls`, async () => {
      const h = harness("quick", [step]);
      await h.client.acquire("s2");
      await h.client.acquire("arxiv");
      await h.client.acquire("s2");
      expect(ops(h)).toEqual(["reserve"]);
      expect(h.client.fallbackReason).not.toBeNull();
      expect(h.warnings).toHaveLength(1);
      expect(h.warnings[0]).toMatch(/^global pacer: .*own pacer for the rest of the run$/);
      expect(h.warnings[0]).not.toContain(TOKEN);
    });
  }

  it("a commit 5xx falls back too", async () => {
    const h = harness("background", [granted("s2_a", 0), answer(500, {})]);
    await h.client.acquire("s2");
    expect(h.client.fallbackReason).toMatch(/commit answered 500/);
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
          ? [granted("s2_a", 0), OK, granted("s2_b", 0), OK]
          : [granted("s2_a", 0), granted("s2_b", 0)];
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
