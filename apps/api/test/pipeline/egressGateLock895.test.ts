// #895: the egress gate-phase lock of a gated run (gate-phase.ts), and the
// contract #896's gate-command env relies on.
//
// Before: the gated tree's own commands (G8 vitest, …) ran while every
// Egress intercept of the run stayed open, so code in T could still reach
// the global Pacer and the API hosts (gate-ss-202612232207 reserved dozens
// of production Pacer slots in its G8 phase, with 0 S2 calls). Now the
// wrapper POSTs /v1/phase/gate to the run-result host before runGate; the
// Durable Object stores `gatePhaseAt`, and every Egress request of the run
// asks the Durable Object first: locked / unbound / lookup failure → refused.

import { describe, expect, it, vi } from "vitest";
import { RUN_GATE_PHASE_PATH } from "../../../pipeline/src/lineage/theme/containerGateEnv.js";
import {
  buildEgressPolicy,
  EGRESS_SECRET_NAMES,
  type EgressLogEvent,
  egressInterceptHosts,
} from "../../src/egress/index.js";
import {
  PIPELINE_FEATURES,
  PIPELINE_RESULT_HOST,
  type PipelineEnv,
  type PipelineFeatures,
  type PipelineRunSpec,
  pipelineContainerEnv,
  pipelineReplayEnv,
} from "../../src/pipeline/container-env.js";
import {
  type PipelineRunRecord,
  registerEgressIntercepts,
} from "../../src/pipeline/container-run.js";
import { handleEgressRequest } from "../../src/pipeline/egress-entry.js";
import {
  egressPhaseFor,
  egressRunOf,
  PIPELINE_GATE_PHASE_PATH,
  recordGatePhase,
} from "../../src/pipeline/gate-phase.js";
import { handleRunResult } from "../../src/pipeline/run-result.js";

vi.mock("cloudflare:workers", () => {
  class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  class WorkerEntrypoint {}
  return { DurableObject, WorkerEntrypoint };
});

const PACER_ORIGIN = "https://paperpilot-themes.example.workers.dev";
const SECRETS = {
  EGRESS_S2_API_KEY: "s2-secret-value-0001",
  EGRESS_OPENALEX_API_KEY: "oa-secret-value-0002",
  EGRESS_GROQ_API_KEY: "groq-secret-value-0003",
  EGRESS_GITHUB_TOKEN: "gh-secret-value-0004",
  PACER_TOKEN: "pacer-secret-value-0005",
};
const ENV: PipelineEnv = { ...SECRETS, EGRESS_PACER_ORIGIN: PACER_ORIGIN };
const TIP = "a".repeat(40);
const TREE = "b".repeat(40);
const RUN = { doId: "do-1", runId: "r1" };

function record(extra: Partial<PipelineRunRecord> = {}): PipelineRunRecord {
  return {
    runId: "r1",
    lane: "background",
    startedAt: 1,
    slot: "shadow-0",
    gate: { tip: TIP, tree: TREE },
    ...extra,
  };
}

function memStore(initial: PipelineRunRecord | null) {
  let cur = initial;
  return {
    get: async () => cur,
    put: async (r: PipelineRunRecord) => {
      cur = r;
    },
    get current() {
      return cur;
    },
  };
}

describe("#895: the lock is held in the run record", () => {
  it("locks the stored, open, gated run once (idempotent, first time kept)", async () => {
    const store = memStore(record());
    expect(egressPhaseFor(store.current, "r1")).toBe("open");
    expect(await recordGatePhase(store, "r1", () => 100)).toEqual({ ok: true, lockedAt: 100 });
    expect(store.current?.gatePhaseAt).toBe(100);
    expect(egressPhaseFor(store.current, "r1")).toBe("locked");
    expect(await recordGatePhase(store, "r1", () => 200)).toEqual({ ok: true, lockedAt: 100 });
    // the summary does not unlock it
    await store.put({ ...(store.current as PipelineRunRecord), summary: {} as never });
    expect(egressPhaseFor(store.current, "r1")).toBe("locked");
  });

  it("refuses to lock another run, an ended run, an ungated run, or after the summary", async () => {
    expect(await recordGatePhase(memStore(null), "r1", () => 1)).toEqual({
      ok: false,
      error: "stale_run",
    });
    expect(await recordGatePhase(memStore(record({ runId: "r0" })), "r1", () => 1)).toEqual({
      ok: false,
      error: "stale_run",
    });
    expect(await recordGatePhase(memStore(record({ endedAt: 5 })), "r1", () => 1)).toEqual({
      ok: false,
      error: "run_ended",
    });
    const plain = record();
    delete plain.gate;
    expect(await recordGatePhase(memStore(plain), "r1", () => 1)).toEqual({
      ok: false,
      error: "no_gate",
    });
    expect(
      await recordGatePhase(memStore(record({ summary: {} as never })), "r1", () => 1),
    ).toEqual({ ok: false, error: "summary_recorded" });
  });

  it("anything but the stored open run is locked (fail closed)", () => {
    expect(egressPhaseFor(null, "r1")).toBe("locked");
    expect(egressPhaseFor(record({ runId: "r0" }), "r1")).toBe("locked");
    expect(egressPhaseFor(record({ endedAt: 9 }), "r1")).toBe("locked");
    // a run without gate is open until it ends (nothing changes for it)
    const plain = record();
    delete plain.gate;
    expect(egressPhaseFor(plain, "r1")).toBe("open");
  });

  it("egressRunOf needs both doId and runId", () => {
    expect(egressRunOf({ registeredHost: "h", ...RUN })).toEqual(RUN);
    for (const p of [undefined, null, {}, { doId: "d" }, { runId: "r" }, { doId: "", runId: "r" }])
      expect(egressRunOf(p)).toBeNull();
  });
});

describe("#895: every Egress host refuses in the gate phase", () => {
  const hosts = egressInterceptHosts(buildEgressPolicy(PACER_ORIGIN), { gate: true });

  it("covers the Pacer and every API host the pipeline uses", () => {
    for (const h of [
      new URL(PACER_ORIGIN).hostname,
      "api.semanticscholar.org",
      "api.openalex.org",
      "arxiv.org",
      "export.arxiv.org",
      "api.crossref.org",
      "sparql.dblp.org",
      "api.github.com",
      "codeload.github.com",
    ])
      expect(hosts).toContain(h);
  });

  it("locked: 403 gate_phase_locked for each host, nothing sent upstream, one log line", async () => {
    const sent: Request[] = [];
    const upstream = async (r: Request) => {
      sent.push(r);
      return new Response("{}", { status: 200 });
    };
    for (const host of hosts) {
      const logs: EgressLogEvent[] = [];
      const asked: unknown[] = [];
      const res = await handleEgressRequest(
        new Request(`https://${host}/api/pacer/reserve`, { method: "POST", body: "{}" }),
        { ...ENV, EGRESS_PACER_ENABLED: "1" },
        { registeredHost: host, ...RUN },
        upstream,
        (e) => logs.push(e),
        async (run) => {
          asked.push(run);
          return "locked";
        },
      );
      expect(res.status, host).toBe(403);
      expect(res.headers.get("x-paperpilot-egress")).toBe("gate_phase_locked");
      expect(await res.json()).toEqual({ ok: false, error: "egress_gate_phase_locked" });
      expect(asked).toEqual([RUN]);
      expect(logs).toEqual([
        expect.objectContaining({ outcome: "refused", reason: "gate_phase_locked", host }),
      ]);
    }
    expect(sent).toEqual([]);
  });

  it("an unbound intercept (old props) is refused without asking; a failed lookup is 503", async () => {
    const upstream = vi.fn(async () => new Response("{}"));
    const phase = vi.fn(async () => "open" as const);
    const unbound = await handleEgressRequest(
      new Request("https://api.crossref.org/works"),
      ENV,
      { registeredHost: "api.crossref.org" },
      upstream,
      undefined,
      phase,
    );
    expect(unbound.status).toBe(403);
    expect(unbound.headers.get("x-paperpilot-egress")).toBe("gate_phase_unbound");
    expect(phase).not.toHaveBeenCalled();
    const failed = await handleEgressRequest(
      new Request("https://api.crossref.org/works"),
      ENV,
      { registeredHost: "api.crossref.org", ...RUN },
      upstream,
      undefined,
      async () => {
        throw new Error("DO unavailable");
      },
    );
    expect(failed.status).toBe(503);
    expect(failed.headers.get("x-paperpilot-egress")).toBe("gate_phase_unavailable");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("open: the request goes through the normal policy (forwarded)", async () => {
    const sent: Request[] = [];
    const res = await handleEgressRequest(
      new Request("https://api.crossref.org/works?query=x"),
      ENV,
      { registeredHost: "api.crossref.org", ...RUN },
      async (r) => {
        sent.push(r);
        return new Response("{}", { status: 200 });
      },
      undefined,
      async () => "open",
    );
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("registerEgressIntercepts binds each host's intercept to the run", async () => {
    const bound: Array<[string, string | undefined]> = [];
    const noop = async () => {};
    await registerEgressIntercepts(
      { interceptOutboundHttp: noop, interceptOutboundHttps: noop, interceptAllOutboundHttp: noop },
      {
        egressFor: (host, runId) => {
          bound.push([host, runId]);
          return {} as Fetcher;
        },
        deny: {} as Fetcher,
      },
      ["api.crossref.org", "arxiv.org"],
      "r1",
    );
    expect(bound).toEqual([
      ["api.crossref.org", "r1"],
      ["arxiv.org", "r1"],
    ]);
  });
});

describe("#895: the run-result host takes the lock request", () => {
  const url = `http://${PIPELINE_RESULT_HOST}${PIPELINE_GATE_PHASE_PATH}`;
  const noSummary = async () => ({ ok: true }) as const;

  it("the path is the wrapper's", () => {
    expect(PIPELINE_GATE_PHASE_PATH).toBe(RUN_GATE_PHASE_PATH);
  });

  it("POST locks this run (204); a refused lock is 409 with the reason", async () => {
    const asked: unknown[] = [];
    const res = await handleRunResult(
      new Request(url, { method: "POST" }),
      RUN,
      noSummary,
      undefined,
      undefined,
      {
        lock: async (p) => {
          asked.push(p);
          return { ok: true, lockedAt: 1 };
        },
      },
    );
    expect(res.status).toBe(204);
    expect(asked).toEqual([RUN]);
    const refused = await handleRunResult(
      new Request(url, { method: "POST" }),
      RUN,
      noSummary,
      undefined,
      undefined,
      { lock: async () => ({ ok: false, error: "no_gate" }) },
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, error: "no_gate" });
  });

  it("GET is 405, a query is 404, unregistered props are 403 — none locks", async () => {
    const lock = vi.fn(async () => ({ ok: true, lockedAt: 1 }) as const);
    const sink = { lock };
    expect(
      (await handleRunResult(new Request(url), RUN, noSummary, undefined, undefined, sink)).status,
    ).toBe(405);
    expect(
      (
        await handleRunResult(
          new Request(`${url}?x=1`, { method: "POST" }),
          RUN,
          noSummary,
          undefined,
          undefined,
          sink,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await handleRunResult(
          new Request(url, { method: "POST" }),
          {},
          noSummary,
          undefined,
          undefined,
          sink,
        )
      ).status,
    ).toBe(403);
    expect(lock).not.toHaveBeenCalled();
  });
});

describe("#895: the Worker wiring (Durable Object state, fail closed)", () => {
  async function wiring() {
    const { Egress, PipelineContainer, RunResult } = await import("../../src/pipeline/worker.js");
    const storage = new Map<string, unknown>();
    const ctxOf = () => ({
      container: { running: false },
      id: { toString: () => "do-1" },
      storage: {
        get: async (k: string) => storage.get(k),
        put: async (k: string, v: unknown) => {
          storage.set(k, v);
        },
        delete: async (k: string) => storage.delete(k),
        setAlarm: async () => {},
        deleteAlarm: async () => {},
      },
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
      waitUntil: () => {},
      exports: {},
    });
    let instance = new PipelineContainer(ctxOf() as never, {} as never);
    const env: PipelineEnv = {
      ...ENV,
      PIPELINE: {
        idFromString: (id: string) => id,
        get: () => instance,
      } as unknown as DurableObjectNamespace,
    };
    const egress = (host: string, props: Record<string, unknown> = { ...RUN }) => {
      const e = new (Egress as unknown as new () => unknown)() as {
        env: PipelineEnv;
        ctx: { props: unknown };
        fetch(r: Request): Promise<Response>;
      };
      e.env = env;
      e.ctx = { props: { registeredHost: host, ...props } };
      return e;
    };
    const runResult = () => {
      const r = new (RunResult as unknown as new () => unknown)() as {
        env: PipelineEnv;
        ctx: { props: unknown };
        fetch(r: Request): Promise<Response>;
      };
      r.env = env;
      r.ctx = { props: { ...RUN } };
      return r;
    };
    return {
      storage,
      env,
      egress,
      runResult,
      restart: () => {
        instance = new PipelineContainer(ctxOf() as never, {} as never);
      },
      get instance() {
        return instance;
      },
    };
  }

  it("lock via run-result → every Egress request of the run refused, also after an instance restart", async () => {
    const w = await wiring();
    w.storage.set("run", record());
    expect(await w.instance.egressPhase("r1")).toBe("open");
    const lock = await w.runResult().fetch(
      new Request(`http://${PIPELINE_RESULT_HOST}${PIPELINE_GATE_PHASE_PATH}`, {
        method: "POST",
      }),
    );
    expect(lock.status).toBe(204);
    expect((w.storage.get("run") as PipelineRunRecord).gatePhaseAt).toBeTypeOf("number");
    const pacerHost = new URL(PACER_ORIGIN).hostname;
    for (const host of [pacerHost, "api.semanticscholar.org", "api.openalex.org", "arxiv.org"]) {
      const res = await w
        .egress(host)
        .fetch(new Request(`https://${host}/api/pacer/reserve`, { method: "POST", body: "{}" }));
      expect(res.status, host).toBe(403);
      expect(res.headers.get("x-paperpilot-egress")).toBe("gate_phase_locked");
    }
    w.restart();
    const after = await w
      .egress("api.crossref.org")
      .fetch(new Request("https://api.crossref.org/works"));
    expect(after.headers.get("x-paperpilot-egress")).toBe("gate_phase_locked");
    // an Egress of another (stale) run is locked too
    const stale = await w
      .egress("api.crossref.org", { doId: "do-1", runId: "r0" })
      .fetch(new Request("https://api.crossref.org/works"));
    expect(stale.headers.get("x-paperpilot-egress")).toBe("gate_phase_locked");
  });

  it("no PIPELINE binding → 503 (never forwarded)", async () => {
    const w = await wiring();
    w.storage.set("run", record());
    const e = w.egress("api.crossref.org");
    e.env = { ...ENV };
    const res = await e.fetch(new Request("https://api.crossref.org/works"));
    expect(res.status).toBe(503);
    expect(res.headers.get("x-paperpilot-egress")).toBe("gate_phase_unavailable");
  });
});

describe("#895 (#896 contract): every Container env name starts with PAPERPILOT_", () => {
  // #896's gateCommandEnv drops PAPERPILOT_* from the gate commands' env;
  // an env name the Durable Object sets without that prefix would reach
  // the gated tree's commands. Checked over every combination.
  const featureNames = Object.keys(PIPELINE_FEATURES) as Array<keyof typeof PIPELINE_FEATURES>;
  function featureSets(): PipelineFeatures[] {
    const out: PipelineFeatures[] = [];
    for (let mask = 0; mask < 1 << featureNames.length; mask += 1) {
      for (const variant of [0, 1]) {
        const f: PipelineFeatures = {};
        featureNames.forEach((name, i) => {
          if ((mask & (1 << i)) === 0) return;
          const rule = PIPELINE_FEATURES[name];
          f[name] =
            rule.kind === "switch"
              ? variant === 0
                ? "on"
                : "off"
              : String(variant === 0 ? rule.min : rule.max);
        });
        out.push(f);
      }
    }
    return out;
  }
  function secretSets(): PipelineEnv[] {
    const optional = EGRESS_SECRET_NAMES.filter((n) => n !== "PACER_TOKEN");
    const out: PipelineEnv[] = [];
    for (let mask = 0; mask < 1 << optional.length; mask += 1) {
      for (const pacerHeader of [undefined, "1", "0"]) {
        const env: PipelineEnv = {
          PACER_TOKEN: SECRETS.PACER_TOKEN,
          EGRESS_PACER_ORIGIN: PACER_ORIGIN,
        };
        optional.forEach((n, i) => {
          if ((mask & (1 << i)) !== 0) env[n] = SECRETS[n];
        });
        if (pacerHeader !== undefined) env.EGRESS_PACER_ENABLED = pacerHeader;
        out.push(env);
      }
    }
    return out;
  }
  const specs: PipelineRunSpec[] = [];
  for (const lane of ["quick", "background"] as const)
    for (const gate of [
      undefined,
      { tip: TIP, tree: TREE },
      { tip: TIP, tree: TREE, overlap: false as const },
    ])
      for (const features of featureSets()) {
        const spec: PipelineRunSpec = { runId: "r-1", lane, args: ["--theme", "X"] };
        if (Object.keys(features).length > 0) spec.features = features;
        if (gate !== undefined) spec.gate = gate;
        spec.slot = "shadow-1";
        specs.push(spec);
      }

  it("pipelineContainerEnv: all spec × feature × secret combinations", () => {
    const names = new Set<string>();
    let combos = 0;
    for (const env of secretSets())
      for (const spec of specs) {
        // A refused one is missing from `combos` below (an expect per
        // combination took most of this test's time).
        const r = pipelineContainerEnv(env, spec);
        if (!r.ok) continue;
        combos += 1;
        for (const k of Object.keys(r.env)) names.add(k);
      }
    expect(combos).toBe(secretSets().length * specs.length);
    expect([...names].filter((k) => !k.startsWith("PAPERPILOT_"))).toEqual([]);
    // the combinations really reached every optional name
    for (const n of [
      "PAPERPILOT_EGRESS_PACER_HEADER",
      "PAPERPILOT_RUN_GATE_TIP",
      "PAPERPILOT_RUN_GATE_TREE",
      "PAPERPILOT_RUN_GATE_OVERLAP",
      "PAPERPILOT_S2_API_KEY",
      "PAPERPILOT_GITHUB_TOKEN",
      ...featureNames.map((f) => PIPELINE_FEATURES[f].env),
    ])
      expect(names.has(n), n).toBe(true);
  });

  it("pipelineReplayEnv: all spec × feature combinations", () => {
    const names = new Set<string>();
    for (const spec of specs) {
      const replay = { ...spec, snapshot: "snapshots/flash-attention/acc-1/" };
      delete replay.gate;
      for (const k of Object.keys(pipelineReplayEnv(replay, "c".repeat(64)))) names.add(k);
    }
    expect([...names].filter((k) => !k.startsWith("PAPERPILOT_"))).toEqual([]);
    expect(names.has("PAPERPILOT_RUN_SNAPSHOT_SHA256")).toBe(true);
  });
});
