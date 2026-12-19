/**
 * #771 (follow-ups of the #770 review, before the Pacer is re-enabled):
 *  - CX2: an own send (kill switch) that waited for the run's in-flight
 *    global acquires re-checks the mode: when another caller's answer
 *    brought the resource back to the global Pacer meanwhile, it goes back
 *    to the acquire loop (a global slot) instead of sending on its own
 *    pacer — before #771 it sent unspaced while global (and a stream of
 *    global acquires could keep it waiting for ever);
 *  - a 401/403 whose body is not a JSON object is "blocked in front of the
 *    Worker", not a token mismatch (still exit 8);
 *  - reserves answered but commits failing (closed → answered → closed)
 *    end the run after PACER_UNANSWERED_MAX_MS, while Pacer pressure and
 *    two separate commit outages do not.
 */
import { setImmediate } from "node:timers";
import { describe, expect, it } from "vitest";
import {
  PACER_COMMIT_FAILS_MIN,
  PACER_TRANSIENT_ATTEMPTS,
  PACER_UNANSWERED_MAX_MS,
  PacerClient,
  PacerFatalError,
  type PacerFetch,
  type PacerHttpResponse,
  type PacerLane,
} from "../../../src/lineage/shared/pacerClient.js";

const URL_BASE = "https://pacer.example.workers.dev";
const TOKEN = "test-pacer-token-771";
const INTERVAL = 1600;

const json = (status: number, body: unknown): PacerHttpResponse => ({
  status,
  headers: { get: () => null },
  json: async () => body,
});
const plain = (status: number): PacerHttpResponse => ({
  status,
  headers: { get: () => null },
  json: async () => {
    throw new SyntaxError("not json");
  },
});
const granted = (id: string, waitMs: number) =>
  json(200, { ok: true, reservationId: id, notBefore: 1, waitMs, intervalMs: INTERVAL, span: 1 });
const claimed = () => json(200, { ok: true, firstClaim: true, sendWithinMs: 300 });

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

/** Scripted answers on a virtual clock (sleeps advance it at once). */
function scripted(lane: PacerLane, script: PacerHttpResponse[]) {
  const clock = { t: 1_000 };
  const calls: string[] = [];
  const fatal: string[] = [];
  const client = new PacerClient({
    url: URL_BASE,
    token: TOKEN,
    lane,
    runId: "771-1",
    clock: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    fetchImpl: async (url) => {
      calls.push(url.slice(url.lastIndexOf("/") + 1));
      const next = script.shift();
      if (next === undefined) throw new Error("unscripted call");
      return next;
    },
    logger: { warn: () => {} },
    onFatal: (reason) => fatal.push(reason),
  });
  return { client, calls, fatal, clock };
}

describe("#771 (CX2): an own send re-checks the mode after waiting for in-flight global acquires", () => {
  it("B (404 → own) waits for A; A's retry brings s2 back to global → B takes a global slot, no own send", async () => {
    const sim = new Sim();
    let disabled = false;
    let reserves = 0;
    let commits = 0;
    let aSlotAt = 0;
    const ops: string[] = [];
    const fetchImpl: PacerFetch = async (url) => {
      const op = url.slice(url.lastIndexOf("/") + 1);
      ops.push(`${op}@${sim.now}`);
      if (disabled) return plain(404);
      if (op === "commit") {
        commits += 1;
        // A's claim of its first slot is lost; B's claim succeeds.
        return commits === 1 ? json(409, { ok: false, error: "preempted" }) : claimed();
      }
      reserves += 1;
      if (reserves === 1) return granted("s2_a", 3_000 - sim.now); // A: due at 3000
      if (reserves === 2) {
        aSlotAt = sim.now;
        return granted("s2_a2", 0); // A's retry: due at once (sent now)
      }
      // B, back on the global Pacer: one interval after A's slot
      return granted("s2_b", Math.max(0, aSlotAt + INTERVAL - sim.now));
    };
    const client = new PacerClient({
      url: URL_BASE,
      token: TOKEN,
      lane: "background",
      runId: "771-1",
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
      const b = client.acquire("s2");
      void sim.sleep(1_000).then(() => {
        disabled = false; // … and set again before A's slot is due
      });
      await b;
      sentAt.B = sim.now;
      done += 1;
    });
    await sim.run(() => done === 2, 60_000);
    expect(sentAt.A).toBe(3_000);
    expect(client.modeOf("s2")).toBe("global");
    expect(client.stats.inFlightWaits).toBe(1);
    // Before #771: B sent on its own pacer (ownSends 1) although s2 was
    // global again — a send no other run's Pacer slot accounts for.
    expect(client.stats.ownSends).toBe(0);
    expect(client.stats.sends).toBe(2);
    expect(ops.filter((o) => o.startsWith("reserve")).length).toBe(4); // A, B (404), A retry, B
    expect(sentAt.B).toBe(sentAt.A! + INTERVAL);
  });
});

describe("#771: a 401/403 that is not the Worker's JSON", () => {
  for (const status of [401, 403]) {
    it(`reserve ${status} with an HTML page: 'blocked in front of the Worker', still fatal`, async () => {
      const h = scripted("quick", [plain(status)]);
      await expect(h.client.acquire("s2")).rejects.toBeInstanceOf(PacerFatalError);
      expect(h.fatal).toEqual([
        `s2: reserve answered ${status} — blocked in front of the Worker (not a Pacer answer)`,
      ]);
      expect(h.calls).toEqual(["reserve"]);
      expect(h.client.stats.sends + h.client.stats.ownSends).toBe(0);
    });
  }

  it("403 with the Worker's JSON: still the token mismatch", async () => {
    const h = scripted("quick", [json(403, { ok: false, error: "unauthorized" })]);
    await expect(h.client.acquire("s2")).rejects.toBeInstanceOf(PacerFatalError);
    expect(h.fatal[0]).toMatch(/PAPERPILOT_PACER_TOKEN does not match/);
  });

  it("commit 403 with a non-JSON body (background): blocked in front, slot not used", async () => {
    const h = scripted("background", [granted("arxiv_a", 10), plain(403)]);
    await expect(h.client.acquire("arxiv")).rejects.toBeInstanceOf(PacerFatalError);
    expect(h.fatal[0]).toBe(
      "arxiv: commit answered 403 — blocked in front of the Worker (not a Pacer answer)",
    );
    expect(h.client.stats.sends).toBe(0);
  });
});

/** One failed commit: the reserve is granted, the commit answers 503 on
 * every transient retry. */
const failedCommitCycle = (id: string): PacerHttpResponse[] => [
  granted(id, 10),
  ...Array.from({ length: PACER_TRANSIENT_ATTEMPTS }, () => plain(503)),
];

describe("#771: reserves answered, commits failing (closed → answered → closed)", () => {
  it(`ends the run once commits have failed for ${PACER_UNANSWERED_MAX_MS / 60_000} min`, async () => {
    const script = Array.from({ length: 60 }, (_, i) => failedCommitCycle(`s2_${i}`)).flat();
    const h = scripted("background", script);
    const t0 = h.clock.t;
    await expect(h.client.acquire("s2")).rejects.toBeInstanceOf(PacerFatalError);
    // Before #771 every answered reserve restarted the unanswered cap: the
    // script ran out without a fatal.
    const elapsed = h.clock.t - t0;
    expect(elapsed).toBeGreaterThanOrEqual(PACER_UNANSWERED_MAX_MS);
    expect(elapsed).toBeLessThan(PACER_UNANSWERED_MAX_MS + 90_000); // ≤ one cycle more
    expect(h.fatal).toHaveLength(1);
    expect(h.fatal[0]).toMatch(
      /^s2: the Pacer answers reserves but no commit succeeded for 1\d min \(\d+ failed commits; last: commit answered 503\)$/,
    );
    expect(h.client.stats.sends + h.client.stats.ownSends).toBe(0);
    expect(h.fatal[0]).not.toContain(TOKEN);
  });

  it("an answer outside the protocol (commit 400) counts as a failed commit too", async () => {
    const cycle = (i: number) => [granted(`s2_${i}`, 10), json(400, { ok: false, error: "bad" })];
    const h = scripted("background", Array.from({ length: 60 }, (_, i) => cycle(i)).flat());
    await expect(h.client.acquire("s2")).rejects.toBeInstanceOf(PacerFatalError);
    expect(h.fatal[0]).toMatch(/no commit succeeded .*last: commit answered 400\)$/);
  });

  it(`two commit outages ${PACER_UNANSWERED_MAX_MS / 60_000}+ min apart with Pacer pressure between: no fatal (< ${PACER_COMMIT_FAILS_MIN} failures)`, async () => {
    const pressure = Array.from({ length: 900 }, () =>
      json(429, { ok: false, error: "background_busy", retryAfterMs: 1_000 }),
    );
    const h = scripted("background", [
      ...failedCommitCycle("s2_a"), // outage 1 → closed
      ...pressure, // the probe: 15 min of Pacer 429s (answered → global)
      ...failedCommitCycle("s2_b"), // outage 2, 16 min after the first → closed
      granted("s2_c", 10),
      claimed(),
    ]);
    await h.client.acquire("s2");
    expect(h.fatal).toEqual([]);
    expect(h.client.stats.sends).toBe(1);
  });

  it("a commit answered by the ledger (409 preempted) restarts the count", async () => {
    const h = scripted("background", [
      ...failedCommitCycle("s2_a"),
      ...failedCommitCycle("s2_b"),
      granted("s2_c", 10),
      json(409, { ok: false, error: "preempted" }),
      ...Array.from({ length: 30 }, () =>
        json(429, { ok: false, error: "background_busy", retryAfterMs: 30_000 }),
      ), // 15 min of pressure
      ...failedCommitCycle("s2_d"), // 3rd failure in total, but the 1st since the 409
      granted("s2_e", 10),
      claimed(),
    ]);
    await h.client.acquire("s2");
    expect(h.fatal).toEqual([]);
    expect(h.client.stats.sends).toBe(1);
  });

  it("quick lane: never commits, so reserves alone cannot start the commit cap", async () => {
    const h = scripted("quick", [granted("s2_a", 10)]);
    await h.client.acquire("s2");
    expect(h.calls).toEqual(["reserve"]);
    expect(h.fatal).toEqual([]);
  });
});
