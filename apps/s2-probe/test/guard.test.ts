import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  makeCleanup,
  makePreflight,
  productionBusy,
  runCArm,
  withCleanup,
} from "../shared/guard.mjs";
import { runSequence } from "../shared/orchestrate.mjs";
import { makeProbe } from "../shared/probe-client.mjs";

const run = (path: string, status: string, id = 1) => ({
  id,
  path: `.github/workflows/${path}`,
  status,
});
const rows = (n = 2) =>
  Array.from({ length: n }, (_, index) => ({ index, status: 200, durationMs: 5 }));

describe("productionBusy", () => {
  it.each(["in_progress", "queued", "waiting", "pending", "requested"])("%s counts", (s) => {
    expect(productionBusy([run("theme-on-demand.yml", s, 7)])).toEqual(["theme-on-demand.yml#7"]);
  });
  it("ignores completed runs and unrelated workflows", () => {
    expect(
      productionBusy([run("theme-on-demand.yml", "completed"), run("tests.yml", "queued")]),
    ).toEqual([]);
  });
});

describe("preflight (no overlap after a crash)", () => {
  const mk = (runs: object[], meta: object) =>
    makePreflight({ listRuns: async () => runs, getMeta: async () => meta });
  it("clean", async () => {
    expect(await mk([], { state: "done" })()).toEqual([]);
  });
  it("C still running on the Worker", async () => {
    expect((await mk([], { state: "running" })()).join()).toMatch(/Worker.*running/);
  });
  it("an in-progress / queued stage0 G run", async () => {
    expect(
      (await mk([run("stage0-s2-probe.yml", "in_progress", 9)], { state: "done" })()).join(),
    ).toMatch(/stage0-s2-probe.yml#9/);
    expect(
      (await mk([run("stage0-s2-probe.yml", "queued", 10)], { state: "idle" })()).join(),
    ).toMatch(/#10/);
  });
  it("a production run", async () => {
    expect((await mk([run("regen-themes.yml", "waiting", 3)], { state: "done" })()).join()).toMatch(
      /regen-themes/,
    );
  });
});

describe("runSequence guard", () => {
  const base = () => {
    const started: string[] = [];
    const aborted: string[] = [];
    return { started, aborted };
  };
  it("runs preflight before EVERY block and stops the sequence when it fails", async () => {
    const { started, aborted } = base();
    let calls = 0;
    const out = await runSequence({
      preflight: async () => (++calls === 3 ? ["theme-on-demand.yml#1"] : []),
      poll: async () => [],
      abort: async (a: string) => void aborted.push(a),
      runG: async () => (started.push("G"), { rows: rows() }),
      runC: async () => (started.push("C"), { rows: rows() }),
      sleep: async () => {},
      pollSleep: async () => new Promise(() => {}),
    });
    expect(calls).toBe(3);
    expect(started).toEqual(["G", "C"]);
    expect(out.aborted).toMatchObject({ index: 2, arm: "G" });
    expect(out.aborted?.reason).toContain("theme-on-demand");
    expect(out.blocks).toHaveLength(3);
    expect(out.blocks[2]).toMatchObject({ arm: "G", aborted: true });
    expect(out.judgement.verdict).toBe("aborted");
  });

  it("polls during a block every 5 s and aborts + stops everything when production starts", async () => {
    const { started, aborted } = base();
    const pollDelays: number[] = [];
    let cur = "";
    let polls = 0;
    const slow = (arm: string) => async () => {
      cur = arm;
      started.push(arm);
      await new Promise((r) => setTimeout(r, 30));
      return { rows: rows() };
    };
    const out = await runSequence({
      preflight: async () => [],
      poll: async () => (cur === "C" && ++polls >= 2 ? ["collect-weekly.yml#5"] : []),
      abort: async (a: string) => void aborted.push(a),
      runG: slow("G"),
      runC: async () => {
        cur = "C";
        started.push("C");
        await new Promise((r) => setTimeout(r, 1000)); // would run long: must be cut
        return { rows: rows() };
      },
      sleep: async () => {},
      pollSleep: async (ms: number) => {
        pollDelays.push(ms);
        await new Promise((r) => setTimeout(r, 5));
      },
    });
    expect(aborted).toEqual(["C"]);
    expect(started).toEqual(["G", "C"]); // nothing after the abort
    expect(out.aborted).toMatchObject({ index: 1, arm: "C" });
    expect(out.blocks[1]).toMatchObject({ aborted: true });
    expect(pollDelays.every((d) => d === 5_000)).toBe(true);
  });

  it("a failing guard check fails closed", async () => {
    const { aborted } = base();
    const out = await runSequence({
      preflight: async () => [],
      poll: async () => {
        throw new Error("gh down");
      },
      abort: async (a: string) => void aborted.push(a),
      runG: async () => {
        await new Promise((r) => setTimeout(r, 50));
        return { rows: rows() };
      },
      runC: async () => ({ rows: rows() }),
      sleep: async () => {},
      pollSleep: async () => {},
    });
    expect(aborted).toEqual(["G"]);
    expect(out.aborted?.reason).toContain("gh down");
  });
});

describe("crash-safe cleanup", () => {
  it("stops C and cancels the G run this process started; idempotent; one failure does not skip the other", async () => {
    const calls: string[] = [];
    const cleanup = makeCleanup({
      stopC: async () => {
        calls.push("stop");
        throw new Error("net");
      },
      cancelAllG: async () => void calls.push("cancel all"),
      hasG: () => true,
    });
    await cleanup();
    await cleanup();
    expect(calls).toEqual(["stop", "cancel all"]);
  });
  it("no G run started -> no cancel", async () => {
    const calls: string[] = [];
    await makeCleanup({
      stopC: async () => void calls.push("stop"),
      cancelAllG: async () => void calls.push("cancel"),
      hasG: () => false,
    })();
    expect(calls).toEqual(["stop"]);
  });
  it("withCleanup: SIGINT/SIGTERM run cleanup then exit; finally runs it on throw", async () => {
    const proc = new EventEmitter() as EventEmitter & { exit: (c: number) => void };
    const exits: number[] = [];
    proc.exit = (c) => void exits.push(c);
    let n = 0;
    const cleanup = async () => void n++;
    await expect(
      withCleanup(
        async () => {
          proc.emit("SIGINT");
          await new Promise((r) => setTimeout(r, 5));
          throw new Error("x");
        },
        cleanup,
        proc,
      ),
    ).rejects.toThrow("x");
    expect(n).toBeGreaterThanOrEqual(2);
    expect(exits).toEqual([130]);
    expect(proc.listenerCount("SIGINT")).toBe(0);
  });
});

describe("runCArm deadline", () => {
  const mkClock = () => {
    let t = 0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    };
  };
  it("past total*interval + 60 s it POSTs /stop and throws", async () => {
    const c = mkClock();
    const calls: string[] = [];
    const probe = async (path: string, method = "GET") => {
      calls.push(`${method} ${path}`);
      if (path.startsWith("/start")) return { status: 202, body: { total: 96, intervalMs: 1250 } };
      if (path === "/stop") return { status: 200, body: {} };
      return { status: 200, body: { meta: { state: "running" } } };
    };
    await expect(runCArm({ probe, kind: "s2", ...c })).rejects.toThrow(/deadline/);
    expect(calls).toContain("POST /stop");
    expect(c.now()).toBeGreaterThanOrEqual(96 * 1250 + 60_000);
    expect(c.now()).toBeLessThanOrEqual(96 * 1250 + 60_000 + 20_000);
  });
  it("returns the body once done", async () => {
    const c = mkClock();
    let n = 0;
    const probe = async (path: string) =>
      path.startsWith("/start")
        ? { status: 202, body: { total: 96, intervalMs: 1250 } }
        : { status: 200, body: { meta: { state: ++n > 2 ? "done" : "running" }, rows: [] } };
    const body = await runCArm({ probe, kind: "s2", ...c });
    expect(body.meta.state).toBe("done");
  });
});

describe("probe client", () => {
  it("sends a bearer token and an AbortSignal timeout", async () => {
    let init: RequestInit | undefined;
    const probe = makeProbe({
      baseUrl: "https://x.example",
      token: "t".repeat(20),
      fetchImpl: (async (_u: unknown, i: RequestInit) => {
        init = i;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });
    await probe("/results");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(((init as RequestInit).headers as Record<string, string>).authorization).toMatch(
      /^Bearer /,
    );
  });
  it("a hung fetch is cut by the timeout", async () => {
    const probe = makeProbe({
      baseUrl: "https://x.example",
      token: "t".repeat(20),
      timeoutMs: 20,
      fetchImpl: ((_u: unknown, i: RequestInit) =>
        new Promise((_, rej) =>
          i.signal?.addEventListener("abort", () => rej(new Error("aborted"))),
        )) as unknown as typeof fetch,
    });
    await expect(probe("/results")).rejects.toThrow();
  });
});

describe("fail-closed preflight / verified stop", () => {
  it("getMeta throwing (non-200 /results) is a busy reason", async () => {
    const reasons = await makePreflight({
      listRuns: async () => [],
      getMeta: async () => {
        throw new Error("results HTTP 503");
      },
    })();
    expect(reasons.join()).toMatch(/503/);
  });
  it("missing/unknown meta state is busy", async () => {
    for (const meta of [undefined, null, {}, { state: "weird" }]) {
      const r = await makePreflight({ listRuns: async () => [], getMeta: async () => meta })();
      expect(r.length).toBeGreaterThan(0);
    }
  });
  it("stopCVerified: failed POST /stop is verified via /results and retried, loudly", async () => {
    const { stopCVerified } = await import("../shared/guard.mjs");
    const logs: string[] = [];
    let stops = 0;
    const probe = async (path: string, method = "GET") => {
      if (method === "POST") {
        stops++;
        if (stops < 3) throw new Error("net");
        return { status: 200, body: {} };
      }
      return { status: 200, body: { meta: { state: stops < 3 ? "running" : "stopped" } } };
    };
    const ok = await stopCVerified({
      probe,
      sleep: async () => {},
      log: (m: string) => logs.push(m),
    });
    expect(ok).toBe(true);
    expect(stops).toBe(3);
    expect(logs.join("\n")).toMatch(/POST \/stop failed/);
  });
  it("stopCVerified: still running after 3 tries -> false + UNCONFIRMED", async () => {
    const { stopCVerified } = await import("../shared/guard.mjs");
    const logs: string[] = [];
    const probe = async (path: string, method = "GET") =>
      method === "POST"
        ? { status: 500, body: null }
        : { status: 200, body: { meta: { state: "running" } } };
    expect(
      await stopCVerified({ probe, sleep: async () => {}, log: (m: string) => logs.push(m) }),
    ).toBe(false);
    expect(logs.join("\n")).toMatch(/UNCONFIRMED/);
  });
  it("stopCVerified: a successful POST that /results confirms needs one stop", async () => {
    const { stopCVerified } = await import("../shared/guard.mjs");
    let stops = 0;
    const probe = async (_p: string, method = "GET") => {
      if (method === "POST") {
        stops++;
        return { status: 200, body: {} };
      }
      return { status: 200, body: { meta: { state: "stopped" } } };
    };
    expect(await stopCVerified({ probe, sleep: async () => {}, log: () => {} })).toBe(true);
    expect(stops).toBe(1);
  });
});

describe("runCArm truncated blocks", () => {
  const mkClock = () => {
    let t = 0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    };
  };
  const probeWith =
    (state: string, n: number, total = 4) =>
    async (path: string) =>
      path.startsWith("/start")
        ? { status: 202, body: { total, intervalMs: 1250 } }
        : { status: 200, body: { meta: { state }, rows: rows(n) } };
  it("an unrequested 'stopped' (lease stop) is marked truncated", async () => {
    const body = await runCArm({ probe: probeWith("stopped", 4), kind: "s2", ...mkClock() });
    expect(body.truncated).toBe(true);
  });
  it("done with fewer finished rows than total is truncated; pending rows do not count", async () => {
    const body = await runCArm({ probe: probeWith("done", 3), kind: "s2", ...mkClock() });
    expect(body.truncated).toBe(true);
    const pending = async (path: string) =>
      path.startsWith("/start")
        ? { status: 202, body: { total: 2, intervalMs: 1250 } }
        : {
            status: 200,
            body: { meta: { state: "done" }, rows: [...rows(1), { index: 1, status: -1 }] },
          };
    expect((await runCArm({ probe: pending, kind: "s2", ...mkClock() })).truncated).toBe(true);
  });
  it("a complete done block is not truncated", async () => {
    const body = await runCArm({ probe: probeWith("done", 4), kind: "s2", ...mkClock() });
    expect(body.truncated).toBeUndefined();
  });
  it("runSequence excludes truncated blocks; all 3 pairs required else 'incomplete'", async () => {
    let c = 0;
    const out = await runSequence({
      preflight: async () => [],
      poll: async () => [],
      abort: async () => {},
      runG: async () => ({ rows: rows(2) }),
      runC: async () => ({ rows: rows(2), ...(++c === 2 ? { truncated: true } : {}) }),
      sleep: async () => {},
      pollSleep: async () => new Promise(() => {}),
    });
    expect(out.blocks[3]).toMatchObject({ arm: "C", truncated: true });
    expect(out.pairs).toHaveLength(2);
    expect(out.judgement.verdict).toBe("incomplete");
  });
  it("all 3 complete pairs are judged", async () => {
    const out = await runSequence({
      preflight: async () => [],
      poll: async () => [],
      abort: async () => {},
      runG: async () => ({ rows: rows(2) }),
      runC: async () => ({ rows: rows(2) }),
      sleep: async () => {},
      pollSleep: async () => new Promise(() => {}),
    });
    expect(out.pairs).toHaveLength(3);
    expect(out.judgement.verdict).not.toBe("incomplete");
  });
});

describe("second SIGINT during cancel", () => {
  it("prints 'cancel in progress' and ignores it until cancel finishes", async () => {
    const proc = new EventEmitter() as EventEmitter & { exit: (c: number) => void };
    const exits: number[] = [];
    proc.exit = (c) => void exits.push(c);
    const msgs: string[] = [];
    const orig = console.error;
    console.error = (m: string) => void msgs.push(String(m));
    let release!: () => void;
    let cleanups = 0;
    const cleanup = () => {
      cleanups++;
      return new Promise<void>((r) => {
        release = r;
      });
    };
    try {
      const p = withCleanup(async () => new Promise<void>(() => {}), cleanup, proc);
      void p;
      proc.emit("SIGINT");
      proc.emit("SIGINT");
      proc.emit("SIGTERM");
      expect(cleanups).toBe(1);
      expect(exits).toEqual([]);
      expect(msgs.filter((m) => m === "cancel in progress, do not interrupt")).toHaveLength(2);
      release();
      await new Promise((r) => setTimeout(r, 5));
      expect(exits).toEqual([130]);
    } finally {
      console.error = orig;
    }
  });
});
