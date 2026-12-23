// #849 (design 56 §4.1 stage 2): two things the first Container-vs-GitHub
// parity pair (#758) left open.
//  1. The run record must reach a final state from monitor() OR the summary
//     OR /status OR the alarm. Before: only the in-memory monitor() callback
//     closed it, so a run whose Durable Object instance lost that promise
//     stayed `running: false` with no endedAt/outcome (the pair's record
//     showed exactly that, with summary exitCode 0).
//  2. The offline snapshot path: upload (PUT /api/pipeline/snapshot) →
//     start with `snapshot` (no egress host, no Pacer, sha256 in env) →
//     GET /v1/snapshot on the run-result host → summary `restore`.

import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PIPELINE_FEATURES,
  PIPELINE_MAX_RUN_MS,
  PIPELINE_RESULT_HOST,
  PIPELINE_RESULT_URL_ENV,
  PIPELINE_SNAPSHOT_MAX_BYTES,
  PIPELINE_SNAPSHOT_PATH,
  PIPELINE_SNAPSHOT_SHA_ENV,
  type PipelineEnv,
  type PipelineRunSpec,
  parseRunSpec,
} from "../../src/pipeline/container-env.js";
import {
  type ContainerControl,
  PIPELINE_SETTLE_MS,
  type PipelineRunRecord,
  pipelineAlarm,
  pipelineStatus,
  type RunStore,
  reconcileEndedRun,
  recordRunSummary,
  settleAfterSummary,
  startPipelineRun,
} from "../../src/pipeline/container-run.js";
import { handlePipelineRequest } from "../../src/pipeline/routes.js";
import {
  parseRunSummary,
  RUN_SUMMARY_SCHEMA,
  type RunSummary,
} from "../../src/pipeline/run-result.js";
import {
  handleSnapshotUpload,
  resolveSnapshot,
  SNAPSHOT_FILE_HEADER,
  SNAPSHOT_PREFIX_HEADER,
  SNAPSHOT_SHA_HEADER,
  type SnapshotBucket,
  serveSnapshot,
  snapshotForRun,
} from "../../src/pipeline/run-snapshot.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PACER_ORIGIN = "https://paperpilot-themes.example.workers.dev";
const FULL_ENV: PipelineEnv = {
  EGRESS_S2_API_KEY: "s2-secret-AAAA1111",
  EGRESS_OPENALEX_API_KEY: "oa-secret-BBBB2222",
  PACER_TOKEN: "pacer-secret-EEEE5555",
  EGRESS_PACER_ORIGIN: PACER_ORIGIN,
};
const SHA = "a".repeat(64);
const PREFIX = "snapshots/flash-attention/acc-20261224/";
const SUMMARY: RunSummary = {
  schema: RUN_SUMMARY_SCHEMA,
  exitCode: 0,
  status: "ok",
  nodes: 15,
  edges: 51,
  gate: "blocked",
  duration: 195_000,
};

type Call = [string, ...unknown[]];

/** A Container whose monitor() promise is never settled (the instance that
 * held it is gone) and whose `running` the test flips. */
function lostMonitorContainer() {
  const calls: Call[] = [];
  let running = false;
  const c: ContainerControl & { calls: Call[]; setRunning: (v: boolean) => void } = {
    calls,
    get running() {
      return running;
    },
    images: { base: "registry.cloudflare.com/x@sha256:1" },
    start(options) {
      calls.push(["start", options]);
      running = true;
    },
    monitor: () => new Promise<void>(() => {}),
    destroy: async () => {
      calls.push(["destroy"]);
      running = false;
    },
    setInactivityTimeout: async (ms) => {
      calls.push(["inactivity", ms]);
    },
    interceptOutboundHttp: async (addr, b) => {
      calls.push(["http", addr, b]);
    },
    interceptOutboundHttps: async (addr, b) => {
      calls.push(["https", addr, b]);
    },
    interceptAllOutboundHttp: async (b) => {
      calls.push(["all-http", b]);
    },
    setRunning: (v) => {
      running = v;
    },
  };
  return c;
}

function memoryStore(initial: PipelineRunRecord | null = null) {
  let record: PipelineRunRecord | null = initial;
  const alarms: Array<number | null> = [];
  const store: RunStore & { alarms: typeof alarms; peek: () => PipelineRunRecord | null } = {
    get: async () => record,
    put: async (r) => {
      record = { ...r };
    },
    clear: async () => {
      record = null;
    },
    setAlarm: async (at) => {
      alarms.push(at);
    },
    deleteAlarm: async () => {
      alarms.push(null);
    },
    alarms,
    peek: () => record,
  };
  return store;
}

const entrypoints = {
  egressFor: (host: string) => ({ registeredHost: host }) as unknown as Fetcher,
  deny: { deny: true } as unknown as Fetcher,
  runResult: (runId: string) => ({ runResult: runId }) as unknown as Fetcher,
};

const SPEC: PipelineRunSpec = {
  runId: "parity-fa-202612230336",
  lane: "background",
  args: ["--theme", "Flash Attention"],
  slot: "shadow-0",
};

describe("#849 (1): the run record is finalised without monitor()", () => {
  it("the #758 parity record: monitor lost, summary exitCode 0 → /status closes it as exited", async () => {
    const c = lostMonitorContainer();
    const store = memoryStore();
    const gate = { starting: false };
    let t = 1_000;
    const now = () => t;
    await startPipelineRun({ container: c, entrypoints, store, env: FULL_ENV, gate, now }, SPEC);
    t += 300_000;
    expect((await recordRunSummary(store, SPEC.runId, SUMMARY)).ok).toBe(true);
    // The Container exits after posting; the monitor() callback never runs.
    c.setRunning(false);
    // Before #849 the record stayed { endedAt: undefined, outcome: undefined }.
    expect(store.peek()?.endedAt).toBeUndefined();
    expect(await reconcileEndedRun({ container: c, store, gate, now })).toBe(true);
    const status = await pipelineStatus({ container: c, store });
    expect(status.running).toBe(false);
    expect(status.run).toMatchObject({ outcome: "exited", exitCode: 0, endedAt: t });
    expect(status.exitCode).toBe(0);
    // The ceiling alarm is left alone (never deleted by a reconcile).
    expect(store.alarms).toEqual([1_000 + PIPELINE_MAX_RUN_MS]);
  });

  it("a summary with a non-zero exit closes it as failed with that code", async () => {
    const c = lostMonitorContainer();
    const store = memoryStore();
    const gate = { starting: false };
    const now = () => 5_000;
    await startPipelineRun({ container: c, entrypoints, store, env: FULL_ENV, gate, now }, SPEC);
    await recordRunSummary(store, SPEC.runId, { ...SUMMARY, exitCode: 7, status: "error" });
    c.setRunning(false);
    await reconcileEndedRun({ container: c, store, gate, now });
    expect(store.peek()).toMatchObject({ outcome: "failed", exitCode: 7, endedAt: 5_000 });
  });

  it("#851: no summary — closed as unknown only with evidence (running seen, or the ceiling)", async () => {
    const c = lostMonitorContainer();
    const store = memoryStore();
    const gate = { starting: false };
    let t = 10_000;
    const now = () => t;
    await startPipelineRun({ container: c, entrypoints, store, env: FULL_ENV, gate, now }, SPEC);
    // The runtime does not report the new Container as running yet (slow
    // image pull): #849 closed it as unknown after a fixed 60 s grace.
    c.setRunning(false);
    t += 61_000;
    expect(await reconcileEndedRun({ container: c, store, gate, now })).toBe(false);
    t += 10 * 60_000;
    expect(await reconcileEndedRun({ container: c, store, gate, now })).toBe(false);
    expect(store.peek()?.endedAt).toBeUndefined();
    // It comes up: /status remembers that it saw it running.
    c.setRunning(true);
    t += 1_000;
    expect(await reconcileEndedRun({ container: c, store, gate, now })).toBe(false);
    const seenAt = t;
    expect(store.peek()?.runningSeenAt).toBe(seenAt);
    t += 5_000;
    await reconcileEndedRun({ container: c, store, gate, now });
    expect(store.peek()?.runningSeenAt).toBe(seenAt);
    // Now `running: false` is an end.
    c.setRunning(false);
    expect(await reconcileEndedRun({ container: c, store, gate, now })).toBe(true);
    expect(store.peek()).toMatchObject({ outcome: "unknown", exitCode: null, endedAt: t });
  });

  it("#851: never seen running and no summary — closed only once the ceiling has passed", async () => {
    const c = lostMonitorContainer();
    const store = memoryStore();
    const gate = { starting: false };
    let t = 10_000;
    const now = () => t;
    await startPipelineRun({ container: c, entrypoints, store, env: FULL_ENV, gate, now }, SPEC);
    c.setRunning(false);
    t = 10_000 + PIPELINE_MAX_RUN_MS - 1;
    expect(await reconcileEndedRun({ container: c, store, gate, now })).toBe(false);
    t += 1;
    expect(await reconcileEndedRun({ container: c, store, gate, now })).toBe(true);
    expect(store.peek()).toMatchObject({ outcome: "unknown", exitCode: null });
  });

  it("#851: the alarm re-arms (does not close) a not-yet-running record without evidence", async () => {
    const c = lostMonitorContainer();
    const store = memoryStore();
    const gate = { starting: false };
    let t = 1_000;
    const now = () => t;
    await startPipelineRun({ container: c, entrypoints, store, env: FULL_ENV, gate, now }, SPEC);
    c.setRunning(false);
    t = 120_000;
    expect(await pipelineAlarm({ container: c, store, gate, now })).toEqual({
      ok: true,
      rescheduled: true,
    });
    expect(store.peek()?.endedAt).toBeUndefined();
    expect(store.alarms.at(-1)).toBe(120_000 + PIPELINE_SETTLE_MS);
    // Running at the next alarm: remembered; ended at the one after: closed.
    c.setRunning(true);
    t = 150_000;
    await pipelineAlarm({ container: c, store, gate, now });
    expect(store.peek()?.runningSeenAt).toBe(150_000);
    c.setRunning(false);
    t = 180_000;
    expect(await pipelineAlarm({ container: c, store, gate, now })).toEqual({
      ok: true,
      rescheduled: false,
    });
    expect(store.peek()).toMatchObject({ outcome: "unknown", endedAt: 180_000 });
    expect(c.calls.some(([k]) => k === "destroy")).toBe(false);
  });

  it("never touches a running Container, a start in progress or an ended record", async () => {
    const c = lostMonitorContainer();
    const store = memoryStore();
    const now = () => 10 * PIPELINE_MAX_RUN_MS;
    await startPipelineRun(
      { container: c, entrypoints, store, env: FULL_ENV, gate: { starting: false }, now: () => 1 },
      SPEC,
    );
    await recordRunSummary(store, SPEC.runId, SUMMARY);
    expect(await reconcileEndedRun({ container: c, store, gate: { starting: false }, now })).toBe(
      false,
    );
    c.setRunning(false);
    expect(await reconcileEndedRun({ container: c, store, gate: { starting: true }, now })).toBe(
      false,
    );
    const ended = memoryStore({
      runId: SPEC.runId,
      lane: SPEC.lane,
      startedAt: 1,
      endedAt: 2,
      outcome: "stopped",
    });
    expect(
      await reconcileEndedRun({ container: c, store: ended, gate: { starting: false }, now }),
    ).toBe(false);
    expect(ended.peek()?.outcome).toBe("stopped");
  });

  it("after the summary: closes at once when ended, else brings the alarm forward (≤ ceiling)", async () => {
    const c = lostMonitorContainer();
    const store = memoryStore();
    const gate = { starting: false };
    let t = 1_000;
    const now = () => t;
    await startPipelineRun({ container: c, entrypoints, store, env: FULL_ENV, gate, now }, SPEC);
    t = 200_000;
    await recordRunSummary(store, SPEC.runId, SUMMARY);
    await settleAfterSummary({ container: c, store, gate, now }, SPEC.runId);
    expect(store.alarms.at(-1)).toBe(200_000 + PIPELINE_SETTLE_MS);
    expect(store.peek()?.endedAt).toBeUndefined();
    // Near the ceiling the alarm is never moved past it.
    t = 1_000 + PIPELINE_MAX_RUN_MS - 5;
    await settleAfterSummary({ container: c, store, gate, now }, SPEC.runId);
    expect(store.alarms.at(-1)).toBe(1_000 + PIPELINE_MAX_RUN_MS);
    c.setRunning(false);
    await settleAfterSummary({ container: c, store, gate, now }, SPEC.runId);
    expect(store.peek()).toMatchObject({ outcome: "exited", exitCode: 0 });
  });

  it("alarm: re-arms while running before the ceiling, closes an ended run, times out at the ceiling", async () => {
    const c = lostMonitorContainer();
    const store = memoryStore();
    const gate = { starting: false };
    let t = 1_000;
    const now = () => t;
    await startPipelineRun({ container: c, entrypoints, store, env: FULL_ENV, gate, now }, SPEC);
    await recordRunSummary(store, SPEC.runId, SUMMARY);
    t = 200_000;
    expect(await pipelineAlarm({ container: c, store, gate, now })).toEqual({
      ok: true,
      rescheduled: true,
    });
    expect(store.alarms.at(-1)).toBe(200_000 + PIPELINE_SETTLE_MS);
    expect(c.calls.some(([k]) => k === "destroy")).toBe(false);
    c.setRunning(false);
    t = 230_000;
    expect(await pipelineAlarm({ container: c, store, gate, now })).toEqual({
      ok: true,
      rescheduled: false,
    });
    expect(store.peek()).toMatchObject({ outcome: "exited", exitCode: 0, endedAt: 230_000 });
    expect(store.alarms.at(-1)).toBeNull();

    // A Container still running at the ceiling: timed_out + destroy, as before.
    const c2 = lostMonitorContainer();
    const s2 = memoryStore();
    t = 1_000;
    await startPipelineRun(
      { container: c2, entrypoints, store: s2, env: FULL_ENV, gate, now },
      { ...SPEC, runId: "other-run" },
    );
    t = 1_000 + PIPELINE_MAX_RUN_MS;
    await pipelineAlarm({ container: c2, store: s2, gate, now });
    expect(s2.peek()?.outcome).toBe("timed_out");
    expect(c2.calls.some(([k]) => k === "destroy")).toBe(true);
  });

  it("alarm during a start re-arms after the settle interval (#904 review: no throw)", async () => {
    const c = lostMonitorContainer();
    const store = memoryStore();
    expect(
      await pipelineAlarm({
        container: c,
        store,
        gate: { starting: true },
        now: () => 1,
      }),
    ).toEqual({ ok: true, rescheduled: true });
    expect(c.calls.some(([k]) => k === "destroy")).toBe(false);
  });
});

describe("#849 (2): start body `snapshot`", () => {
  it("accepts only snapshots/<slug>/<id>/", () => {
    const base = { runId: "r1", args: [] };
    const ok = parseRunSpec({ ...base, snapshot: PREFIX });
    expect(ok.ok && ok.spec.snapshot).toBe(PREFIX);
    for (const bad of [
      "snapshots/flash-attention/acc-1",
      "snapshots/../shadow/x/",
      "snapshots/Flash/acc/",
      "shadow/shadow-0/acc/",
      "snapshots/flash-attention/acc/../",
      "snapshots/flash-attention/acc/snapshot.tar.gz",
      "/snapshots/flash-attention/acc/",
      `snapshots/${"a".repeat(65)}/acc/`,
      "snapshots//acc/",
      42,
      null,
    ])
      expect(parseRunSpec({ ...base, snapshot: bad })).toEqual({
        ok: false,
        error: "invalid_snapshot",
      });
    expect((parseRunSpec(base) as { spec: PipelineRunSpec }).spec.snapshot).toBeUndefined();
  });

  function headBucket(meta: { size: number; customMetadata?: Record<string, string> } | null) {
    const heads: string[] = [];
    return {
      heads,
      list: async () => ({ objects: [] }),
      head: async (key: string) => {
        heads.push(key);
        return meta;
      },
    };
  }

  it("a replay start registers NO egress host, sets no Pacer/key env, records the snapshot", async () => {
    const c = lostMonitorContainer();
    const store = memoryStore();
    const bucket = headBucket({ size: 1234, customMetadata: { sha256: SHA } });
    // No EGRESS_PACER_ORIGIN / PACER_TOKEN: a replay sends nothing, so it
    // does not need them (a networked start still fails closed without).
    const r = await startPipelineRun(
      {
        container: c,
        entrypoints,
        store,
        env: {},
        gate: { starting: false },
        now: () => 7,
        bucket,
      },
      { ...SPEC, snapshot: PREFIX, features: { arxiv_html: "on", arxiv_html_max_fetches: "40" } },
    );
    expect(r.status).toBe(202);
    expect(bucket.heads).toEqual([`${PREFIX}snapshot.tar.gz`]);
    const registered = c.calls.filter(([k]) => k !== "start" && k !== "inactivity");
    expect(registered).toEqual([
      ["http", PIPELINE_RESULT_HOST, { runResult: SPEC.runId }],
      ["https", "*", entrypoints.deny],
      ["all-http", entrypoints.deny],
    ]);
    const started = c.calls.find(([k]) => k === "start")?.[1] as {
      env: Record<string, string>;
      enableInternet: boolean;
    };
    expect(started.enableInternet).toBe(false);
    expect(started.env).toEqual({
      PAPERPILOT_ARXIV_HTML: "on",
      PAPERPILOT_ARXIV_HTML_MAX_FETCHES: "40",
      [PIPELINE_RESULT_URL_ENV]: `http://${PIPELINE_RESULT_HOST}/v1/summary`,
      [PIPELINE_SNAPSHOT_SHA_ENV]: SHA,
    });
    expect(store.peek()?.snapshot).toEqual({
      key: `${PREFIX}snapshot.tar.gz`,
      sha256: SHA,
      bytes: 1234,
    });
    expect(Object.keys(PIPELINE_FEATURES)).toContain("arxiv_html");
  });

  it("refuses a missing / unverifiable snapshot before anything is registered", async () => {
    for (const [meta, status, error] of [
      [null, 409, "snapshot_missing"],
      [{ size: 10 }, 422, "snapshot_invalid"],
      [{ size: 10, customMetadata: { sha256: "xyz" } }, 422, "snapshot_invalid"],
      [
        { size: PIPELINE_SNAPSHOT_MAX_BYTES + 1, customMetadata: { sha256: SHA } },
        422,
        "snapshot_invalid",
      ],
    ] as const) {
      const c = lostMonitorContainer();
      const store = memoryStore();
      const r = await startPipelineRun(
        {
          container: c,
          entrypoints,
          store,
          env: FULL_ENV,
          gate: { starting: false },
          now: () => 1,
          bucket: headBucket(meta),
        },
        { ...SPEC, snapshot: PREFIX },
      );
      expect(r).toEqual({ status, body: { ok: false, error } });
      expect(c.calls).toEqual([]);
      expect(store.peek()).toBeNull();
    }
    // No bucket binding at all: 503.
    expect(await resolveSnapshot(undefined, PREFIX)).toEqual({
      ok: false,
      error: "snapshot_check_failed",
    });
  });
});

describe("#849 (2): GET /v1/snapshot on the run-result host", () => {
  const url = new URL(`http://${PIPELINE_RESULT_HOST}${PIPELINE_SNAPSHOT_PATH}`);
  const bytes = new TextEncoder().encode("archive-bytes");
  const getBucket = (size = bytes.byteLength) => ({
    get: async () => ({ size, body: new Response(bytes).body as ReadableStream }),
  });
  const REF = { key: `${PREFIX}snapshot.tar.gz`, sha256: SHA, bytes: bytes.byteLength };

  it("streams the run's archive with its sha256", async () => {
    const res = await serveSnapshot(
      new Request(url, { method: "GET" }),
      url,
      async () => ({ ok: true, snapshot: REF }),
      getBucket(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-paperpilot-sha256")).toBe(SHA);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });

  it("only for the stored, running run with a snapshot; GET only; size must match", async () => {
    const rec = { runId: "r1", startedAt: 1, lane: "background", snapshot: REF };
    expect(snapshotForRun(rec, "r1")).toEqual({ ok: true, snapshot: REF });
    expect(snapshotForRun(rec, "r2")).toEqual({ ok: false, error: "stale_run" });
    expect(snapshotForRun({ ...rec, endedAt: 2 }, "r1")).toEqual({ ok: false, error: "run_ended" });
    expect(snapshotForRun({ runId: "r1" }, "r1")).toEqual({ ok: false, error: "no_snapshot" });
    expect(snapshotForRun(null, "r1")).toEqual({ ok: false, error: "stale_run" });
    const stale = await serveSnapshot(
      new Request(url),
      url,
      async () => ({ ok: false, error: "stale_run" }),
      getBucket(),
    );
    expect(stale.status).toBe(409);
    const post = await serveSnapshot(
      new Request(url, { method: "POST", body: "x" }),
      url,
      async () => ({ ok: true, snapshot: REF }),
      getBucket(),
    );
    expect(post.status).toBe(405);
    const changed = await serveSnapshot(
      new Request(url),
      url,
      async () => ({ ok: true, snapshot: REF }),
      getBucket(99),
    );
    expect(changed.status).toBe(409);
    const query = new URL(`${url.href}?k=1`);
    expect(
      (
        await serveSnapshot(
          new Request(query),
          query,
          async () => ({ ok: true, snapshot: REF }),
          getBucket(),
        )
      ).status,
    ).toBe(404);
  });
});

describe("#849 (2): PUT /api/pipeline/snapshot", () => {
  const TOKEN = "pipeline-token-123456";
  const env: PipelineEnv = { PIPELINE_ENABLED: "1", PIPELINE_TOKEN: TOKEN };
  const body = new TextEncoder().encode("tar-gz-bytes");

  function r2(opts: { exists?: boolean; throws?: boolean } = {}) {
    const puts: Array<{
      key: string;
      options: Record<string, unknown> | undefined;
      ifNoneMatch: string | null;
    }> = [];
    const bucket: SnapshotBucket & { puts: typeof puts } = {
      puts,
      put: async (key, _value, options) => {
        puts.push({
          key,
          options: options as Record<string, unknown> | undefined,
          ifNoneMatch: options?.onlyIf?.get("if-none-match") ?? null,
        });
        if (opts.throws) throw new Error("checksum mismatch");
        return opts.exists ? null : {};
      },
      head: async () => null,
      get: async () => null,
    };
    return bucket;
  }

  function put(headers: Record<string, string>, data: Uint8Array | null = body) {
    return new Request("https://pipeline.example/api/pipeline/snapshot", {
      method: "PUT",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/octet-stream",
        [SNAPSHOT_PREFIX_HEADER]: PREFIX,
        [SNAPSHOT_FILE_HEADER]: "snapshot.tar.gz",
        [SNAPSHOT_SHA_HEADER]: SHA,
        ...(data !== null ? { "content-length": String(data.byteLength) } : {}),
        ...headers,
      },
      ...(data !== null ? { body: data as unknown as BodyInit } : {}),
    });
  }
  const noBackend = () => {
    throw new Error("no slot is touched by an upload");
  };

  it("stores create-only with R2's own sha256 check", async () => {
    const bucket = r2();
    const res = await handlePipelineRequest(put({}), env, noBackend, bucket);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      ok: true,
      key: `${PREFIX}snapshot.tar.gz`,
      sha256: SHA,
      bytes: body.byteLength,
    });
    expect(bucket.puts).toHaveLength(1);
    expect(bucket.puts[0]?.options?.sha256).toBe(SHA);
    expect(bucket.puts[0]?.ifNoneMatch).toBe("*");
    expect(bucket.puts[0]?.options?.customMetadata).toEqual({
      sha256: SHA,
      bytes: String(body.byteLength),
    });
  });

  it("same kill switch and bearer as the other operations", async () => {
    const bucket = r2();
    expect(
      (await handlePipelineRequest(put({}), { ...env, PIPELINE_ENABLED: "0" }, noBackend, bucket))
        .status,
    ).toBe(404);
    expect(
      (
        await handlePipelineRequest(
          put({ authorization: "Bearer wrong-token" }),
          env,
          noBackend,
          bucket,
        )
      ).status,
    ).toBe(401);
    expect(bucket.puts).toEqual([]);
  });

  it("refuses bad headers, sizes and an existing key; a rejected write is 422", async () => {
    const cases: Array<[Request, number]> = [
      [put({ [SNAPSHOT_PREFIX_HEADER]: "shadow/shadow-0/x/" }), 400],
      [put({ [SNAPSHOT_PREFIX_HEADER]: "snapshots/../x/" }), 400],
      [put({ [SNAPSHOT_FILE_HEADER]: "manifest.json" }), 400],
      [put({ [SNAPSHOT_FILE_HEADER]: "../snapshot.tar.gz" }), 400],
      [put({ [SNAPSHOT_SHA_HEADER]: "ABC" }), 400],
      [put({ "content-type": "application/json" }), 415],
      [put({ "content-length": String(PIPELINE_SNAPSHOT_MAX_BYTES + 1) }), 413],
      [put({ [SNAPSHOT_FILE_HEADER]: "run.json", "content-length": String(64 * 1024 + 1) }), 413],
    ];
    for (const [req, status] of cases) {
      const bucket = r2();
      const res = await handleSnapshotUpload(req, bucket);
      expect(res.status, await res.clone().text()).toBe(status);
      expect(bucket.puts).toEqual([]);
    }
    const get = new Request("https://pipeline.example/api/pipeline/snapshot", { method: "GET" });
    expect((await handleSnapshotUpload(get, r2())).status).toBe(405);
    expect((await handleSnapshotUpload(put({}), r2({ exists: true }))).status).toBe(409);
    expect((await handleSnapshotUpload(put({}), r2({ throws: true }))).status).toBe(422);
    expect((await handleSnapshotUpload(put({}), undefined)).status).toBe(503);
  });
});

describe("#849: summary `restore`", () => {
  it("accepts an optional restore time (ms or null), nothing else new", () => {
    expect(parseRunSummary(SUMMARY)).toEqual(SUMMARY);
    expect(parseRunSummary({ ...SUMMARY, restore: 812 })).toEqual({ ...SUMMARY, restore: 812 });
    expect(parseRunSummary({ ...SUMMARY, restore: null })).toEqual({ ...SUMMARY, restore: null });
    for (const bad of [-1, 1.5, "812", 31 * 60_000])
      expect(parseRunSummary({ ...SUMMARY, restore: bad })).toBeNull();
    expect(parseRunSummary({ ...SUMMARY, message: "x" })).toBeNull();
  });

  it("/status shows it", async () => {
    const store = memoryStore({
      runId: "r1",
      lane: "background",
      startedAt: 1,
      summary: { ...SUMMARY, restore: 640 },
    });
    const s = await pipelineStatus({ container: { running: true }, store });
    expect(s.summary).toMatchObject({ restore: 640 });
  });
});

describe("#849: the wrapper and the Worker agree on the snapshot channel", () => {
  it("same env name and path", async () => {
    const wrapper = (await import(
      /* @vite-ignore */ pathToFileURL(
        join(repoRoot, "apps/pipeline/src/lineage/theme/containerRunCli.ts"),
      ).href
    )) as { RUN_SNAPSHOT_SHA_ENV: string; RUN_SNAPSHOT_PATH: string; RUN_ENV_PREFIX: string };
    expect(wrapper.RUN_SNAPSHOT_SHA_ENV).toBe(PIPELINE_SNAPSHOT_SHA_ENV);
    expect(wrapper.RUN_SNAPSHOT_PATH).toBe(PIPELINE_SNAPSHOT_PATH);
    // Both wrapper-only env names are stripped from the CLI's env.
    expect(PIPELINE_SNAPSHOT_SHA_ENV.startsWith(wrapper.RUN_ENV_PREFIX)).toBe(true);
    expect(PIPELINE_RESULT_URL_ENV.startsWith(wrapper.RUN_ENV_PREFIX)).toBe(true);
  });
});
