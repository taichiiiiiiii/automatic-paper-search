import { describe, expect, it } from "vitest";
import { makeGhOps } from "../shared/gh-ops.mjs";

const WF = "stage0-s2-probe.yml";
type R = { id: number; path: string; status: string; conclusion?: string | null };

/** Fake GitHub: `gh` args in, JSON/text out. */
function fakeGh(
  init: R[] = [],
  opts: { cancelWorks?: (id: number, attempt: number) => boolean } = {},
) {
  const runs: R[] = [...init];
  const calls: string[][] = [];
  const cancelAttempts = new Map<number, number>();
  const dispatchHooks: Array<() => void> = [];
  const gh = async (...args: string[]) => {
    calls.push(args);
    if (args[0] === "api") {
      return JSON.stringify({ r: runs.map(({ id, path, status }) => ({ id, path, status })) });
    }
    if (args[0] === "workflow" && args[1] === "run") {
      for (const h of dispatchHooks) h();
      return "";
    }
    if (args[0] === "run" && args[1] === "cancel") {
      const id = Number(args[2]);
      const n = (cancelAttempts.get(id) ?? 0) + 1;
      cancelAttempts.set(id, n);
      const run = runs.find((r) => r.id === id);
      if (run && (opts.cancelWorks ? opts.cancelWorks(id, n) : true)) {
        run.status = "completed";
        run.conclusion = "cancelled";
      }
      return "";
    }
    if (args[0] === "run" && args[1] === "view") {
      const run = runs.find((r) => r.id === Number(args[2]));
      return JSON.stringify({ status: run?.status, conclusion: run?.conclusion ?? null });
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { gh, runs, calls, cancelAttempts, onDispatch: (h: () => void) => dispatchHooks.push(h) };
}
const stage0 = (id: number, status: string): R => ({
  id,
  path: `.github/workflows/${WF}`,
  status,
});
const mk = (g: ReturnType<typeof fakeGh>, extra: object = {}) => {
  const logs: string[] = [];
  const ops = makeGhOps({
    gh: g.gh,
    repo: "o/r",
    workflow: WF,
    ref: "develop",
    sleep: async () => {},
    log: (m: string) => logs.push(m),
    ...extra,
  });
  return { ops, logs };
};

describe("listRuns", () => {
  it("makes ONE unfiltered per_page=100 call and returns every run", async () => {
    const g = fakeGh([stage0(1, "completed"), stage0(2, "queued")]);
    const { ops } = mk(g);
    const runs = await ops.listRuns();
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0]![1]).toBe("repos/o/r/actions/runs?per_page=100");
    expect(runs.map((r: R) => r.id)).toEqual([1, 2]);
  });

  it("asks gh to project only id/path/status (full run objects overflow the 1 MiB spawn buffer, #740)", async () => {
    const g = fakeGh([stage0(1, "completed")]);
    const { ops } = mk(g);
    await ops.listRuns();
    const jq = g.calls[0]![g.calls[0]!.indexOf("--jq") + 1];
    expect(jq).toBe("{r: [.workflow_runs[] | {id, path, status}]}");
  });
});

describe("run id detection by snapshot", () => {
  it("picks the new stage0 run id that was not in the pre-dispatch snapshot", async () => {
    const g = fakeGh([
      stage0(5, "completed"),
      stage0(6, "completed"),
      {
        id: 7,
        path: ".github/workflows/tests.yml",
        status: "queued",
      },
    ]);
    g.onDispatch(() =>
      g.runs.push(stage0(99, "queued"), {
        id: 100,
        path: ".github/workflows/tests.yml",
        status: "queued",
      }),
    );
    const { ops } = mk(g);
    const id = await ops.dispatchAndFindId();
    expect(id).toBe(99);
    expect(ops.state.id).toBe(99);
  });
  it("waits (polling) until the new run appears, no clock involved", async () => {
    const g = fakeGh([stage0(5, "completed")]);
    let lists = 0;
    const orig = g.gh;
    const gh = async (...a: string[]) => {
      if (a[0] === "api" && ++lists === 4) g.runs.push(stage0(50, "queued"));
      return orig(...a);
    };
    const { ops } = mk({ ...g, gh });
    expect(await ops.dispatchAndFindId()).toBe(50);
  });
});

describe("orphaned G run: cancel before the id is known", () => {
  it("dispatched flag is set BEFORE `gh workflow run`", async () => {
    const g = fakeGh();
    const { ops } = mk(g);
    let flagAtDispatch: boolean | null = null;
    g.onDispatch(() => {
      flagAtDispatch = ops.state.dispatched;
    });
    await ops.dispatchAndFindId().catch(() => {}); // not found -> throws
    expect(flagAtDispatch).toBe(true);
  });

  it("abort('G') while the id is still unknown cancels the (listed) dispatched run", async () => {
    const g = fakeGh([stage0(5, "completed")]);
    g.onDispatch(() => g.runs.push(stage0(60, "queued")));
    const { ops } = mk(g);
    // dispatch happens, then we abort before any id lookup ran
    ops.state.dispatched = true;
    g.runs.push(stage0(60, "queued"));
    const res = await ops.cancelAllStage0();
    expect(res).toEqual({ ok: true, ids: [60] });
    expect(g.runs.find((r) => r.id === 60)!.status).toBe("completed");
    expect(g.runs.find((r) => r.id === 5)!.status).toBe("completed");
    expect(g.cancelAttempts.has(5)).toBe(false); // finished runs are not touched
  });

  it("run appears late after the abort: keeps looking while dispatched", async () => {
    const g = fakeGh();
    let lists = 0;
    const orig = g.gh;
    const gh = async (...a: string[]) => {
      if (a[0] === "api" && ++lists === 3) g.runs.push(stage0(70, "queued"));
      return orig(...a);
    };
    const { ops } = mk({ ...g, gh });
    ops.state.dispatched = true;
    const res = await ops.cancelAllStage0();
    expect(res).toEqual({ ok: true, ids: [70] });
  });

  it("dispatched, no id, nothing ever found -> UNCONFIRMED failure (exit 4), not a silent ok", async () => {
    const g = fakeGh();
    const { ops, logs } = mk(g);
    ops.state.dispatched = true;
    const res = await ops.cancelAllStage0();
    expect(res.ok).toBe(false);
    expect(ops.failures).toHaveLength(1);
    expect(ops.failures[0]).toContain("dispatched run never observed");
    expect(ops.failures[0]).toContain("gh run list -w stage0-s2-probe.yml");
    expect(logs.join()).toContain("UNCONFIRMED");
    expect(ops.state.dispatched).toBe(true);
  });

  it("nothing dispatched -> cancelAll is a no-op (does not touch foreign runs)", async () => {
    const g = fakeGh([stage0(8, "in_progress")]);
    const { ops } = mk(g);
    expect(await ops.cancelAllStage0()).toEqual({ ok: true, ids: [] });
    expect(g.calls).toHaveLength(0);
  });

  it("cancels EVERY active stage0 run (queued/in_progress/waiting/pending/requested)", async () => {
    const g = fakeGh([
      stage0(1, "queued"),
      stage0(2, "in_progress"),
      stage0(3, "waiting"),
      stage0(4, "pending"),
      stage0(5, "requested"),
      stage0(6, "completed"),
      { id: 9, path: ".github/workflows/theme-on-demand.yml", status: "in_progress" },
    ]);
    const { ops } = mk(g);
    ops.state.dispatched = true;
    const res = await ops.cancelAllStage0();
    expect(res).toEqual({ ok: true, ids: [1, 2, 3, 4, 5] });
    expect(g.runs.find((r) => r.id === 9)!.status).toBe("in_progress");
  });

  it("a throw while finding the id leaves dispatched=true so cleanup can cancel", async () => {
    const g = fakeGh([]);
    g.onDispatch(() => g.runs.push(stage0(80, "queued")));
    const orig = g.gh;
    let lists = 0;
    const gh = async (...a: string[]) => {
      if (a[0] === "api" && ++lists === 2) throw new Error("gh api down");
      return orig(...a);
    };
    const { ops } = mk({ ...g, gh });
    await expect(ops.dispatchAndFindId()).rejects.toThrow("gh api down");
    expect(ops.state.dispatched).toBe(true);
    expect(await ops.cancelAllStage0()).toEqual({ ok: true, ids: [80] });
  });
});

describe("cancel confirmation", () => {
  it("retries the cancel until `gh run view` says completed (max 3)", async () => {
    const g = fakeGh([stage0(11, "in_progress")], { cancelWorks: (_id, n) => n >= 3 });
    const { ops, logs } = mk(g);
    ops.state.dispatched = true;
    const res = await ops.cancelAllStage0();
    expect(res).toEqual({ ok: true, ids: [11] });
    expect(g.cancelAttempts.get(11)).toBe(3);
    expect(logs.join("\n")).not.toMatch(/UNCONFIRMED/);
  });
  it("unconfirmed after 3 attempts -> ok:false and a loud log", async () => {
    const g = fakeGh([stage0(12, "in_progress")], { cancelWorks: () => false });
    const { ops, logs } = mk(g);
    ops.state.dispatched = true;
    const res = await ops.cancelAllStage0();
    expect(res).toEqual({ ok: false, ids: [12] });
    expect(g.cancelAttempts.get(12)).toBe(3);
    expect(logs.join("\n")).toMatch(/UNCONFIRMED.*12/);
    expect(ops.failures.length).toBeGreaterThan(0);
  });
  it("a cancel command that throws is retried and then reported, never thrown", async () => {
    const g = fakeGh([stage0(13, "queued")]);
    const orig = g.gh;
    const gh = async (...a: string[]) => {
      if (a[1] === "cancel") throw new Error("HTTP 502");
      return orig(...a);
    };
    const { ops } = mk({ ...g, gh });
    ops.state.dispatched = true;
    expect(await ops.cancelAllStage0()).toEqual({ ok: false, ids: [13] });
  });
});

describe("runG", () => {
  it("returns the run id on success and clears dispatched", async () => {
    const g = fakeGh();
    g.onDispatch(() => g.runs.push(stage0(90, "queued")));
    const orig = g.gh;
    let views = 0;
    const gh = async (...a: string[]) => {
      if (a[0] === "run" && a[1] === "view" && ++views === 2) {
        g.runs[0]!.status = "completed";
        g.runs[0]!.conclusion = "success";
      }
      return orig(...a);
    };
    const { ops } = mk({ ...g, gh });
    expect(await ops.runG()).toBe(90);
    expect(ops.state.dispatched).toBe(false);
  });
  it("a failed conclusion throws and clears dispatched (nothing live)", async () => {
    const g = fakeGh();
    g.onDispatch(() => g.runs.push({ ...stage0(91, "completed"), conclusion: "failure" }));
    const { ops } = mk(g);
    await expect(ops.runG()).rejects.toThrow(/failure/);
    expect(ops.state.dispatched).toBe(false);
  });
  it("deadline exceeded cancels all and throws", async () => {
    const g = fakeGh();
    g.onDispatch(() => g.runs.push(stage0(92, "in_progress")));
    let t = 0;
    const { ops } = mk(g, {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
      deadlineMs: 60_000,
    });
    await expect(ops.runG()).rejects.toThrow(/deadline/);
    expect(g.runs[0]!.status).toBe("completed");
  });
});
