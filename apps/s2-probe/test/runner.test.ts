import { describe, expect, it } from "vitest";
import {
  ARXIV_INTERVAL_MS,
  ARXIV_REQUEST_COUNT,
  OPENALEX_REQUEST_COUNT,
  S2_INTERVAL_MS,
  S2_REQUEST_COUNT,
  USER_AGENT,
} from "../shared/constants.mjs";
import { type ProbeMeta, type ProbeRow, ProbeRunner, type ProbeStore } from "../src/runner.js";

class MemStore implements ProbeStore {
  meta: ProbeMeta = {
    state: "idle",
    arm: "",
    kind: null,
    nextIndex: 0,
    total: 0,
    intervalMs: 0,
    nextDueAt: 0,
    startedAt: null,
    finishedAt: null,
    runId: "",
  };
  data: ProbeRow[] = [];
  getMeta() {
    return { ...this.meta };
  }
  setMeta(p: Partial<ProbeMeta>) {
    this.meta = { ...this.meta, ...p };
  }
  reset() {
    this.data = [];
    this.meta = { ...this.meta, state: "idle" };
  }
  insertPending(r: { index: number; id: string; startedAt: number }) {
    this.data.push({ ...r, status: -1, durationMs: null, headers: {}, error: null });
  }
  finishRow(index: number, p: Partial<ProbeRow>) {
    const row = this.data.find((r) => r.index === index);
    if (row) Object.assign(row, p);
  }
  rows() {
    return this.data;
  }
}

interface Sent {
  url: string;
  headers: Record<string, string>;
  at: number;
}

function harness(
  opts: {
    statuses?: (i: number) => number;
    keys?: object;
    throwAt?: number;
    alarmFails?: boolean;
    hold?: boolean;
  } = {},
) {
  let runSeq = 0;
  const held: Array<() => void> = [];
  let t = 1_000_000;
  const store = new MemStore();
  const sent: Sent[] = [];
  let alarmAt: number | null = null;
  const runner = new ProbeRunner({
    store,
    now: () => t,
    setAlarm: async (at) => {
      if (opts.alarmFails) throw new Error("alarm down");
      alarmAt = at;
    },
    deleteAlarm: async () => {
      alarmAt = null;
    },
    newRunId: () => `run-${++runSeq}`,
    fetchImpl: async (url, init) => {
      const i = sent.length;
      sent.push({ url, headers: init.headers as Record<string, string>, at: t });
      if (opts.throwAt === i) throw new Error("boom");
      if (opts.hold) await new Promise<void>((r) => held.push(r));
      t += 40; // request latency
      return new Response("body", {
        status: opts.statuses ? opts.statuses(i) : 200,
        headers: {
          "retry-after": "3",
          "x-ratelimit-remaining": "1",
          "cf-ray": "abc",
          "set-cookie": "x",
        },
      });
    },
    keys: { s2ApiKey: "test-key-not-real", ...opts.keys },
  });
  /** Fire alarms the way the platform would: advance the clock to each scheduled time. */
  const drain = async () => {
    for (let guard = 0; alarmAt !== null && guard < 1000; guard++) {
      const at: number = alarmAt;
      alarmAt = null;
      t = Math.max(t, at);
      runner.touch(); // the orchestrator polls /results (dead-man lease)
      await runner.alarm();
    }
  };
  return {
    held,
    runner,
    store,
    sent,
    drain,
    getAlarm: () => alarmAt,
    setT: (v: number) => (t = v),
  };
}

describe("ProbeRunner scheduling", () => {
  it("sends 96 S2 requests, one per alarm, >= 1.25 s start-to-start, then stops", async () => {
    const h = harness();
    const r = await h.runner.start("s2", "C");
    expect(r).toEqual({ ok: true, total: 96, intervalMs: 1250 });
    await h.drain();
    expect(S2_REQUEST_COUNT).toBe(96);
    expect(h.sent).toHaveLength(96);
    for (let i = 1; i < h.sent.length; i++) {
      expect(h.sent[i]!.at - h.sent[i - 1]!.at).toBeGreaterThanOrEqual(S2_INTERVAL_MS);
    }
    expect(h.store.getMeta().state).toBe("done");
    expect(h.getAlarm()).toBeNull();
    // a stray extra alarm after done sends nothing
    await h.runner.alarm();
    expect(h.sent).toHaveLength(96);
  });

  it("does not retry: 429 and network errors are recorded and the run moves on", async () => {
    const h = harness({ statuses: (i) => (i % 2 === 0 ? 429 : 200), throwAt: 3 });
    await h.runner.start("s2", "C");
    await h.drain();
    expect(h.sent).toHaveLength(96); // exactly one send per index
    expect(new Set(h.sent.map((s) => s.url)).size).toBe(96);
    const rows = h.store.rows();
    expect(rows[0]!.status).toBe(429);
    expect(rows[0]!.headers).toEqual({
      "retry-after": "3",
      "x-ratelimit-remaining": "1",
      "cf-ray": "abc",
    });
    expect(rows[3]!.status).toBe(0);
    expect(rows[3]!.error).toBe("Error");
  });

  it("an alarm that fires early sends nothing and re-arms for the due time", async () => {
    const h = harness();
    await h.runner.start("s2", "C");
    await h.runner.alarm(); // first request
    expect(h.sent).toHaveLength(1);
    const due = h.store.getMeta().nextDueAt;
    h.setT(due - 500);
    await h.runner.alarm(); // early
    expect(h.sent).toHaveLength(1);
    expect(h.getAlarm()).toBe(due);
  });

  it("at-most-once: a re-delivered alarm after a crash does not resend the same index", async () => {
    const h = harness();
    await h.runner.start("s2", "C");
    await h.runner.alarm();
    const first = h.sent[0]!.url;
    // simulate platform re-delivery right away (clock not advanced): not due yet
    await h.runner.alarm();
    expect(h.sent).toHaveLength(1);
    expect(h.store.getMeta().nextIndex).toBe(1);
    await h.drain();
    expect(h.sent.filter((s) => s.url === first)).toHaveLength(1);
  });

  it("refuses to start while a run is active (no overlap), also across kinds", async () => {
    const h = harness();
    expect((await h.runner.start("s2", "C")).ok).toBe(true);
    const second = await h.runner.start("openalex", "C");
    expect(second).toEqual({ ok: false, status: 409, error: expect.stringContaining("overlap") });
    await h.runner.alarm();
    expect(await h.runner.start("s2", "C")).toMatchObject({ ok: false, status: 409 });
    await h.drain();
    expect((await h.runner.start("openalex", "C")).ok).toBe(true); // fine once done
  });

  it("stop cancels the alarm and further alarms send nothing", async () => {
    const h = harness();
    await h.runner.start("s2", "C");
    await h.runner.alarm();
    await h.runner.stop();
    expect(h.getAlarm()).toBeNull();
    h.setT(h.store.getMeta().nextDueAt + 10);
    await h.runner.alarm();
    expect(h.sent).toHaveLength(1);
    expect(h.store.getMeta().state).toBe("stopped");
  });

  it("validates kind/arm and requires the S2 key only for s2", async () => {
    const h = harness({ keys: { s2ApiKey: undefined } });
    expect(await h.runner.start("nope", "C")).toMatchObject({ ok: false, status: 400 });
    expect(await h.runner.start("s2", "C!")).toMatchObject({ ok: false, status: 400 });
    expect(await h.runner.start("s2", "C")).toMatchObject({ ok: false, status: 400 });
    expect((await h.runner.start("arxiv", "C")).ok).toBe(true);
  });
});

describe("alarm hygiene", () => {
  it("start fails closed (500, state stopped) when the alarm cannot be scheduled", async () => {
    const h = harness({ alarmFails: true });
    expect(await h.runner.start("s2", "C")).toMatchObject({ ok: false, status: 500 });
    expect(h.store.getMeta().state).toBe("stopped");
    expect(h.sent).toHaveLength(0);
  });
  it("refuses to start while a fresh pending row exists (in-flight request after stop)", async () => {
    const h = harness({ hold: true });
    await h.runner.start("s2", "C");
    const inflight = h.runner.alarm(); // blocks inside fetch
    await Promise.resolve();
    await h.runner.stop();
    expect(await h.runner.start("s2", "C")).toMatchObject({ ok: false, status: 409 });
    for (const r of h.held) r();
    await inflight;
    expect((await h.runner.start("s2", "C")).ok).toBe(true);
  });
  it("a stale handler (old runId) cannot touch the new run", async () => {
    const h = harness({ hold: true });
    await h.runner.start("s2", "C");
    const stale = h.runner.alarm();
    await Promise.resolve();
    await h.runner.stop();
    h.setT(2_000_000); // pending row is now old enough to be ignored by start()
    expect((await h.runner.start("s2", "C")).ok).toBe(true);
    const meta = h.store.getMeta();
    for (const r of h.held) r();
    await stale;
    expect(h.store.getMeta()).toEqual(meta);
    expect(h.store.rows()).toHaveLength(0);
  });
});

describe("request plans", () => {
  it("s2: x-api-key + pipeline User-Agent, references endpoint, key never in the url", async () => {
    const h = harness();
    await h.runner.start("s2", "C");
    await h.runner.alarm();
    const s = h.sent[0]!;
    expect(s.headers["x-api-key"]).toBe("test-key-not-real");
    expect(s.headers["User-Agent"]).toBe(USER_AGENT);
    expect(s.headers.accept).toBe("application/json");
    expect(s.url).toMatch(
      /^https:\/\/api\.semanticscholar\.org\/graph\/v1\/paper\/arXiv:\d{4}\.\d{4,5}\/references\?fields=contexts,intents,isInfluential,externalIds,title,year&limit=100$/,
    );
    expect(s.url).not.toContain("test-key");
  });

  it("arxiv: 6 pages at >= 15 s, no api key header", async () => {
    const h = harness();
    await h.runner.start("arxiv", "C");
    await h.drain();
    expect(ARXIV_REQUEST_COUNT).toBe(6);
    expect(h.sent).toHaveLength(6);
    expect(ARXIV_INTERVAL_MS).toBeGreaterThanOrEqual(15_000);
    for (let i = 1; i < 6; i++) {
      expect(h.sent[i]!.at - h.sent[i - 1]!.at).toBeGreaterThanOrEqual(15_000);
    }
    expect(h.sent[0]!.url).toMatch(/^https:\/\/arxiv\.org\/html\/\d{4}\.\d+$/);
    expect(h.sent[0]!.headers["x-api-key"]).toBeUndefined();
  });

  it("openalex: Bearer only when the optional key exists; keyless otherwise", async () => {
    const keyed = harness({ keys: { openalexApiKey: "oa-test" } });
    await keyed.runner.start("openalex", "C");
    await keyed.runner.alarm();
    expect(keyed.sent[0]!.headers.Authorization).toBe("Bearer oa-test");
    expect(keyed.sent[0]!.url).not.toContain("oa-test");
    const keyless = harness();
    await keyless.runner.start("openalex", "C");
    await keyless.drain();
    expect(keyless.sent).toHaveLength(OPENALEX_REQUEST_COUNT);
    expect(keyless.sent[0]!.headers.Authorization).toBeUndefined();
  });
});

describe("dead-man lease", () => {
  it("stops the run (no request sent) when the lease is older than 30 s", async () => {
    const h = harness();
    await h.runner.start("s2", "C");
    await h.runner.alarm(); // first request, lease fresh
    expect(h.sent).toHaveLength(1);
    h.setT(h.store.getMeta().nextDueAt + 31_000); // orchestrator died; nobody polled
    await h.runner.alarm();
    expect(h.sent).toHaveLength(1);
    expect(h.store.getMeta().state).toBe("stopped");
    expect(h.getAlarm()).toBeNull();
  });
  it("each touch() (authenticated /results poll) extends the lease", async () => {
    const h = harness();
    await h.runner.start("s2", "C");
    for (let i = 0; i < 40; i++) {
      await h.runner.alarm();
      h.runner.touch();
      h.setT(h.store.getMeta().nextDueAt);
    }
    expect(h.sent).toHaveLength(40);
    expect(h.store.getMeta().state).toBe("running");
  });
  it("lease only 30 s: a poll every 5 s is far inside it, 29 s old still sends", async () => {
    const h = harness();
    await h.runner.start("s2", "C");
    await h.runner.alarm();
    h.setT(h.store.getMeta().nextDueAt + 0);
    h.runner.touch();
    h.setT(h.store.getMeta().nextDueAt + 29_000);
    await h.runner.alarm();
    expect(h.sent).toHaveLength(2);
  });
  it("touch() on an idle/finished run does nothing harmful", async () => {
    const h = harness();
    h.runner.touch();
    expect(h.store.getMeta().state).toBe("idle");
  });
  it("lease expiry applies to the first request too (start extends it)", async () => {
    const h = harness();
    await h.runner.start("s2", "C");
    h.setT(1_000_000 + 31_000);
    await h.runner.alarm();
    expect(h.sent).toHaveLength(0);
    expect(h.store.getMeta().state).toBe("stopped");
  });
});
