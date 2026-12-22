// #847 (review of #846, design 56 §4.1 stage 2): the shadow R2 tree is
// create-only and single-use per runId, and the manifest lists only writes
// that completed — after the in-flight ones were awaited.
//  1. every write is ONE conditional put (`If-None-Match: *`), no head first;
//  2. start refuses a runId whose prefix (any slot) already holds an object,
//     or that the slot's record already carries: 409 run_id_used;
//  3. the manifest waits for in-flight writes, lists only stored entries,
//     and no upload is accepted once the summary is recorded.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { PipelineEnv, PipelineRunSpec } from "../../src/pipeline/container-env.js";
import {
  type ContainerControl,
  type PipelineRunRecord,
  recordRunSummary,
  startPipelineRun,
} from "../../src/pipeline/container-run.js";
import { handlePipelineRequest } from "../../src/pipeline/routes.js";
import {
  finalizeShadowManifest,
  InflightOutputs,
  PIPELINE_OUTPUT_FILES,
  recordRunOutput,
  type ShadowBucket,
  type ShadowManifest,
  sha256Hex,
  writeShadowManifest,
} from "../../src/pipeline/run-output.js";
import {
  handleRunResult,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const enc = (s: string) => new TextEncoder().encode(s);
const LINEAGE = enc('{"nodes":[],"edges":[]}\n');
const RESULT = enc('{"status":"ok"}\n');
const SUMMARY: RunSummary = {
  schema: RUN_SUMMARY_SCHEMA,
  exitCode: 0,
  status: "ok",
  nodes: 15,
  edges: 51,
  gate: "blocked",
  duration: 195_000,
};
const RUNNING: PipelineRunRecord = {
  runId: "parity-fa-1",
  lane: "background",
  startedAt: 1,
  slot: "shadow-0",
};

/** An R2 fake WITHOUT head(): a write must be decided by the put itself.
 * It honours `onlyIf: If-None-Match: *` like R2 (null, nothing stored). */
function conditionalBucket(existing: string[] = []) {
  const objects = new Map<string, Uint8Array | string>();
  for (const k of existing) objects.set(k, "old");
  const puts: Array<{ key: string; ifNoneMatch: string | null }> = [];
  const lists: Array<{ prefix: string; limit?: number }> = [];
  let gate: Promise<void> | null = null;
  let failList = false;
  const bucket: ShadowBucket & {
    objects: typeof objects;
    puts: typeof puts;
    lists: typeof lists;
    holdPuts: () => () => void;
    failLists: () => void;
  } = {
    objects,
    puts,
    lists,
    holdPuts: () => {
      let release = () => {};
      gate = new Promise((done) => {
        release = done;
      });
      return () => release();
    },
    failLists: () => {
      failList = true;
    },
    put: async (key, value, options) => {
      const ifNoneMatch = options?.onlyIf?.get("if-none-match") ?? null;
      puts.push({ key, ifNoneMatch });
      // holds only the NEXT put (the in-flight one), never the manifest's
      if (gate !== null) {
        const held = gate;
        gate = null;
        await held;
      }
      if (ifNoneMatch === "*" && objects.has(key)) return null;
      objects.set(key, value instanceof ArrayBuffer ? new Uint8Array(value) : value);
      return { key };
    },
    list: async (options) => {
      lists.push(options);
      if (failList) throw new Error("r2 list down");
      return {
        objects: [...objects.keys()]
          .filter((k) => k.startsWith(options.prefix))
          .slice(0, options.limit ?? 1000),
      };
    },
  };
  return bucket;
}

function memoryStore(initial: PipelineRunRecord | null = null) {
  let rec = initial === null ? null : structuredClone(initial);
  return {
    get: async () => rec,
    put: async (r: PipelineRunRecord) => {
      rec = structuredClone(r);
    },
    clear: async () => {
      rec = null;
    },
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    peek: () => rec,
  };
}

describe("#847 (3) create-only writes: one conditional put, never head-then-put", () => {
  it("an output is written with If-None-Match: * and no head()", async () => {
    const store = memoryStore(RUNNING);
    const bucket = conditionalBucket();
    const sha = await sha256Hex(LINEAGE);
    const r = await recordRunOutput({ store, bucket }, "parity-fa-1", "lineage.json", LINEAGE, sha);
    expect(r.ok).toBe(true);
    expect(bucket.puts).toEqual([
      { key: "shadow/shadow-0/parity-fa-1/lineage.json", ifNoneMatch: "*" },
    ]);
  });

  it("R2 refusing the condition (put → null) is `exists`: old bytes kept, name released", async () => {
    const key = "shadow/shadow-0/parity-fa-1/lineage.json";
    const store = memoryStore(RUNNING);
    const bucket = conditionalBucket([key]);
    const r = await recordRunOutput(
      { store, bucket },
      "parity-fa-1",
      "lineage.json",
      LINEAGE,
      await sha256Hex(LINEAGE),
    );
    expect(r).toEqual({ ok: false, error: "exists" });
    expect(bucket.objects.get(key)).toBe("old");
    expect(store.peek()?.outputs).toEqual([]);
  });

  it("the manifest is create-only too", async () => {
    const bucket = conditionalBucket();
    const m: ShadowManifest = {
      schema: "pipeline-shadow-manifest-v1",
      slot: "shadow-0",
      runId: "parity-fa-1",
      lane: "background",
      startedAt: 1,
      features: {},
      summary: null,
      files: [],
      notStored: [],
    };
    expect(await writeShadowManifest(bucket, m)).toBe("shadow/shadow-0/parity-fa-1/manifest.json");
    expect(await writeShadowManifest(bucket, m)).toBeNull();
    expect(bucket.puts.map((p) => p.ifNoneMatch)).toEqual(["*", "*"]);
  });
});

describe("#847 (2) start refuses a used runId (409 run_id_used)", () => {
  const ENV: PipelineEnv = {
    EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
    PACER_TOKEN: "pacer-secret-EEEE5555",
  };
  const SPEC: PipelineRunSpec = {
    runId: "parity-fa-1",
    lane: "background",
    args: [],
    slot: "shadow-0",
  };
  function harness(
    record: PipelineRunRecord | null,
    bucket?: ReturnType<typeof conditionalBucket>,
  ) {
    let started = 0;
    let intercepts = 0;
    const container: ContainerControl = {
      running: false,
      images: { base: "registry/pipeline:1" },
      start() {
        started += 1;
      },
      monitor: () => new Promise(() => {}),
      destroy: async () => {},
      setInactivityTimeout: async () => {},
      interceptOutboundHttp: async () => {
        intercepts += 1;
      },
      interceptOutboundHttps: async () => {
        intercepts += 1;
      },
      interceptAllOutboundHttp: async () => {
        intercepts += 1;
      },
    };
    const store = memoryStore(record);
    const run = () =>
      startPipelineRun(
        {
          container,
          entrypoints: { egressFor: () => ({}) as Fetcher, deny: {} as Fetcher },
          store,
          env: ENV,
          gate: { starting: false },
          now: () => 5,
          ...(bucket !== undefined ? { bucket } : {}),
        },
        SPEC,
      );
    return { run, store, started: () => started, intercepts: () => intercepts };
  }

  it("an object under this runId on ANY slot's prefix → 409, nothing started or written", async () => {
    for (const key of [
      "shadow/shadow-0/parity-fa-1/result.json",
      "shadow/shadow-1/parity-fa-1/manifest.json",
    ]) {
      const prev: PipelineRunRecord = { ...RUNNING, runId: "older", endedAt: 2, outcome: "exited" };
      const h = harness(prev, conditionalBucket([key]));
      expect(await h.run()).toEqual({ status: 409, body: { ok: false, error: "run_id_used" } });
      expect(h.started()).toBe(0);
      expect(h.intercepts()).toBe(0);
      expect(h.store.peek()).toEqual(prev);
    }
  });

  it("the slot's stored record already carries the runId → 409 (even with an empty prefix)", async () => {
    const h = harness({ ...RUNNING, endedAt: 2, outcome: "failed" }, conditionalBucket());
    expect((await h.run()).body).toEqual({ ok: false, error: "run_id_used" });
    expect(h.started()).toBe(0);
  });

  it("a failing R2 listing fails closed (503 shadow_check_failed)", async () => {
    const bucket = conditionalBucket();
    bucket.failLists();
    const h = harness(null, bucket);
    expect(await h.run()).toEqual({
      status: 503,
      body: { ok: false, error: "shadow_check_failed" },
    });
    expect(h.started()).toBe(0);
  });

  it("a fresh runId starts (both slots' prefixes probed with limit 1)", async () => {
    const bucket = conditionalBucket(["shadow/shadow-0/parity-fa-0/lineage.json"]);
    const h = harness(null, bucket);
    expect((await h.run()).status).toBe(202);
    expect(h.started()).toBe(1);
    expect(bucket.lists).toEqual([
      { prefix: "shadow/shadow-0/parity-fa-1/", limit: 1 },
      { prefix: "shadow/shadow-1/parity-fa-1/", limit: 1 },
    ]);
  });

  it("the route answers the backend's 409 run_id_used as is", async () => {
    const res = await handlePipelineRequest(
      new Request("https://p.example/api/pipeline/start", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer tok-12345678" },
        body: JSON.stringify({ slot: "shadow-0", runId: "parity-fa-1", args: [] }),
      }),
      { PIPELINE_ENABLED: "1", PIPELINE_TOKEN: "tok-12345678" },
      () => ({
        start: async () => ({ status: 409, body: { ok: false, error: "run_id_used" } }),
        status: async () => ({}),
        stop: async () => ({}),
      }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, error: "run_id_used" });
  });
});

describe("#847 (4) the manifest lists only completed writes, after awaiting in-flight ones", () => {
  async function scenario(opts: { releaseBeforeDrain: boolean; drainMs: number }) {
    const store = memoryStore(RUNNING);
    const bucket = conditionalBucket();
    const inflight = new InflightOutputs();
    // result.json lands first; lineage.json's R2 write is still in flight
    // (the wrapper's client-side timeout gave up on it) when the summary
    // arrives.
    expect(
      (
        await inflight.track(
          recordRunOutput(
            { store, bucket },
            "parity-fa-1",
            "result.json",
            RESULT,
            await sha256Hex(RESULT),
          ),
        )
      ).ok,
    ).toBe(true);
    const release = bucket.holdPuts();
    const pending = inflight.track(
      recordRunOutput(
        { store, bucket },
        "parity-fa-1",
        "lineage.json",
        LINEAGE,
        await sha256Hex(LINEAGE),
      ),
    );
    await new Promise((done) => setTimeout(done, 0));
    expect(inflight.size).toBe(1);
    expect(await recordRunSummary(store, "parity-fa-1", SUMMARY)).toEqual({ ok: true });
    if (opts.releaseBeforeDrain) setTimeout(release, 20);
    const m = await finalizeShadowManifest(
      { store, bucket, inflight, drainMs: opts.drainMs },
      "parity-fa-1",
    );
    release();
    await pending;
    const manifest = JSON.parse(
      String(bucket.objects.get("shadow/shadow-0/parity-fa-1/manifest.json")),
    ) as ShadowManifest;
    return { m, manifest, store };
  }

  it("waits for the in-flight write: both files listed, nothing left unstored", async () => {
    const { m, manifest, store } = await scenario({ releaseBeforeDrain: true, drainMs: 5_000 });
    expect(m).toEqual({ key: "shadow/shadow-0/parity-fa-1/manifest.json", drained: true });
    expect(manifest.files.map((f) => f.name).sort()).toEqual(["lineage.json", "result.json"]);
    expect(manifest.notStored).toEqual([]);
    expect(store.peek()?.manifestKey).toBe("shadow/shadow-0/parity-fa-1/manifest.json");
  });

  it("a write that outlives the wait is NOT listed as a file (only as notStored)", async () => {
    const { m, manifest } = await scenario({ releaseBeforeDrain: false, drainMs: 30 });
    expect(m.drained).toBe(false);
    expect(manifest.files.map((f) => f.name)).toEqual(["result.json"]);
    expect(manifest.notStored).toEqual(["lineage.json"]);
  });

  it("no upload is accepted once the summary is recorded (409 summary_recorded)", async () => {
    const store = memoryStore({ ...RUNNING, summary: SUMMARY });
    const r = await recordRunOutput(
      { store, bucket: conditionalBucket() },
      "parity-fa-1",
      "feed.xml",
      enc("<rss/>"),
      await sha256Hex(enc("<rss/>")),
    );
    expect(r).toEqual({ ok: false, error: "summary_recorded" });
    const res = await handleRunResult(
      new Request("http://run-result.paperpilot.internal/v1/output/feed.xml", {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "x-paperpilot-sha256": await sha256Hex(enc("<rss/>")),
        },
        body: enc("<rss/>") as unknown as BodyInit,
      }),
      { doId: "d", runId: "parity-fa-1" },
      async () => ({ ok: true }),
      { secrets: [], deliver: async () => r },
    );
    expect(res.status).toBe(409);
  });

  it("InflightOutputs.drain: true at once when idle; a rejected write counts as settled", async () => {
    const inflight = new InflightOutputs();
    expect(await inflight.drain(10)).toBe(true);
    const failing = inflight.track(Promise.reject(new Error("r2 down")));
    await expect(failing).rejects.toThrow("r2 down");
    expect(await inflight.drain(1_000)).toBe(true);
    expect(inflight.size).toBe(0);
  });
});

describe("#847 the comparator's allow-list equals the Worker's", () => {
  it("SHADOW_OUTPUT_FILES = PIPELINE_OUTPUT_FILES", async () => {
    const m = (await import(
      /* @vite-ignore */ pathToFileURL(join(repoRoot, "apps/pipeline/src/parity/shadowParity.ts"))
        .href
    )) as { SHADOW_OUTPUT_FILES: readonly string[] };
    expect([...m.SHADOW_OUTPUT_FILES].sort()).toEqual([...PIPELINE_OUTPUT_FILES].sort());
  });
});
