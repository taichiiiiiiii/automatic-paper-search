/**
 * #755 (stage 1 PR3 measurements, #742): the global Pacer client logs one
 * `global pacer send:` line per granted slot and a `global pacer stats:`
 * summary, so the acceptance criteria (cross-run spacing, quick waits,
 * Worker requests/day) can be computed from the Actions logs. Fake HTTP and
 * a virtual clock only.
 */
import { describe, expect, it } from "vitest";
import {
  PacerClient,
  type PacerFetch,
  type PacerHttpResponse,
  type PacerLane,
  pacerClientFromEnv,
} from "../../../src/lineage/shared/pacerClient.js";

const URL_BASE = "https://pacer.example.workers.dev";
const TOKEN = "test-pacer-token-755";

function answer(status: number, body: unknown): PacerHttpResponse {
  return { status, headers: { get: () => null }, json: async () => body };
}
const granted = (id: string, waitMs: number, notBefore: number) =>
  answer(200, { ok: true, reservationId: id, notBefore, waitMs, expiresAt: notBefore + 5000 });

function client(
  lane: PacerLane,
  script: PacerHttpResponse[],
  replyDelayMs = 40,
  trace?: string[],
): { c: PacerClient; clock: { t: number } } {
  const clock = { t: 10_000 };
  const queue = [...script];
  const fetchImpl: PacerFetch = async () => {
    clock.t += replyDelayMs;
    const next = queue.shift();
    if (next === undefined) throw new Error("unscripted call");
    return next;
  };
  const c = new PacerClient({
    url: URL_BASE,
    token: TOKEN,
    lane,
    runId: "555-1",
    fetchImpl,
    clock: () => clock.t,
    wallClock: () => Date.UTC(2026, 11, 20, 1, 2, 3, 456),
    sleep: async (ms) => {
      clock.t += ms;
    },
    logger: { warn: () => {} },
    ...(trace === undefined ? {} : { trace: (l: string) => trace.push(l) }),
  });
  return { c, clock };
}

describe("#755: per-send trace", () => {
  it("quick: one line with wall time, DO notBefore, wait, acquire wait, round trip, lateness", async () => {
    const lines: string[] = [];
    const { c } = client("quick", [granted("s2_a", 700, 1_766_000_000_000)], 40, lines);
    await c.acquire("s2");
    expect(lines).toEqual([
      "global pacer send: t=2026-12-20T01:02:03.456Z res=s2 lane=quick run=555-1 " +
        "nb=1766000000000 wait=700 acq=740 rtt=40 late=40 commit=0 allow=300 clate=- span=1",
    ]);
    expect(c.stats.sends).toBe(1);
    expect(c.stats.reserveRttMs).toEqual([40]);
  });

  it("background: the committed slot is traced once (commit=1), the lost claim is not", async () => {
    const lines: string[] = [];
    const { c } = client(
      "background",
      [
        granted("arxiv_a", 16_500, 1_766_000_016_500),
        answer(409, { ok: false, error: "preempted" }),
        granted("arxiv_b", 16_500, 1_766_000_033_000),
        answer(200, { ok: true }),
      ],
      10,
      lines,
    );
    await c.acquire("arxiv");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("res=arxiv lane=background run=555-1 nb=1766000033000 wait=16500");
    expect(lines[0]).toContain("commit=1");
    // late counts the commit reply too (10 ms reserve + 10 ms commit).
    expect(lines[0]).toContain("late=20");
    expect(c.stats.sends).toBe(1);
    expect(c.stats.claimRetries).toBe(1);
  });

  it("no trace sink (the default for a bare PacerClient): no lines, counters still kept", async () => {
    const { c } = client("quick", [granted("s2_a", 0, 1)]);
    await c.acquire("s2");
    expect(c.stats.sends).toBe(1);
  });

  it("after a fallback nothing is traced and the summary names the reason", async () => {
    const lines: string[] = [];
    const { c } = client("quick", [answer(404, { ok: false })], 5, lines);
    await c.acquire("s2");
    await c.acquire("s2");
    expect(lines).toEqual([]);
    expect(c.stats.sends).toBe(0);
    expect(c.summary()).toContain('fallback="disabled (404, PACER_ENABLED off)"');
  });

  it("the trace and the summary never carry the token or the URL", async () => {
    const lines: string[] = [];
    const { c } = client("quick", [granted("s2_a", 100, 5)], 40, lines);
    await c.acquire("s2");
    for (const l of [...lines, c.summary()]) {
      expect(l).not.toContain(TOKEN);
      expect(l).not.toContain("workers.dev");
    }
  });
});

describe("#755: stats summary", () => {
  it("counts, round-trip percentiles and the S2-grace overruns", async () => {
    const script: PacerHttpResponse[] = [];
    for (let i = 0; i < 4; i += 1) script.push(granted(`s2_${i}`, 0, i));
    const { c } = client("quick", script, 50);
    for (let i = 0; i < 4; i += 1) await c.acquire("s2");
    const s = c.summary();
    expect(s).toMatch(
      /^global pacer stats: lane=quick run=555-1 sends=4 reserves=4 commits=0 cancels=0 /,
    );
    expect(s).toContain("graceRetries=0 lateClaims=0 claimRetries=0 backoffs=0");
    expect(s).toContain("rtt_ms_p50=50 rtt_ms_p99=50 rtt_ms_max=50 rtt_over_s2_grace=0");
    expect(s).toContain("fallback=none");
  });

  it("empty client: dashes, not NaN", () => {
    const { c } = client("background", []);
    expect(c.summary()).toContain("rtt_ms_p50=- rtt_ms_p99=- rtt_ms_max=-");
    expect(c.summary()).not.toContain("NaN");
  });
});

describe("#755: the env-built client traces to stderr", () => {
  it("pacerClientFromEnv wires a trace sink; extra.trace overrides it", async () => {
    const lines: string[] = [];
    const c = pacerClientFromEnv(
      { PAPERPILOT_PACER_URL: URL_BASE, PAPERPILOT_PACER_TOKEN: TOKEN },
      {
        trace: (l) => lines.push(l),
        fetchImpl: async () => granted("s2_a", 0, 42),
        sleep: async () => {},
        logger: { warn: () => {} },
      },
    );
    expect(c).not.toBeNull();
    await c?.acquire("s2");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("nb=42 wait=0");
  });
});
