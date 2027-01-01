// #1161: the private R2 store of S2 reference lists: filled by the operator's
// token, read only by a rehearsal started with `s2_store`, never by a visitor's run.
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { featureEnv, PIPELINE_SLOTS, parseFeatures } from "../../src/pipeline/container-env.js";
import { parseRoutedRequest, routedSpecs } from "../../src/pipeline/routed-runs.js";
import {
  handleS2StoreAdmin,
  mayReadS2Store,
  S2_STORE_FILL_OPEN,
  S2_STORE_MAX_OBJECT_BYTES,
  S2_STORE_READ_PATH,
  S2_STORE_REFRESH_MS,
  type S2StoreAdminDeps,
  type S2StoreBucket,
  serveS2Ref,
} from "../../src/pipeline/s2-store.js";
import { PROVENANCE_SHADOW_ONLY_FEATURES } from "../../src/publisher/prod-provenance.js";

vi.mock("cloudflare:workers", () => {
  class Base {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  }
  return { DurableObject: Base, WorkerEntrypoint: Base };
});

const NOW = Date.parse("2027-01-10T14:00:00Z");
const SHA = "b".repeat(64);
const TOKEN = "operator-token";

function memoryBucket() {
  const objects = new Map<string, { bytes: ArrayBuffer; meta: Record<string, string> }>();
  const bucket: S2StoreBucket = {
    head: async (k) => {
      const o = objects.get(k);
      return o ? { customMetadata: o.meta } : null;
    },
    get: async (k) => {
      const o = objects.get(k);
      if (!o) return null;
      const body = new Response(o.bytes).body as ReadableStream;
      return { size: o.bytes.byteLength, body, customMetadata: o.meta };
    },
    put: async (k, bytes, opts) => {
      objects.set(k, { bytes, meta: opts.customMetadata });
      return {};
    },
    list: async ({ prefix, limit }) => {
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix));
      return {
        objects: keys.slice(0, limit).map((key) => ({ key })),
        truncated: keys.length > limit,
      };
    },
    delete: async (keys) => {
      for (const k of keys) objects.delete(k);
    },
  };
  return { bucket, objects };
}

function admin(over: Partial<S2StoreAdminDeps> = {}) {
  const mem = memoryBucket();
  const deps: S2StoreAdminDeps = {
    token: TOKEN,
    bucket: mem.bucket,
    busy: async () => false,
    now: () => NOW,
    open: true,
    ...over,
  };
  const call = async (op: string, init: RequestInit = {}, token = TOKEN) => {
    const request = new Request(`https://w.example/api/s2-store/${op}`, {
      method: "POST",
      ...init,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...(init.headers as Record<string, string>),
      },
    });
    return handleS2StoreAdmin(request, new URL(request.url), deps);
  };
  const post = (op: string, body: unknown) => call(op, { body: JSON.stringify(body) });
  const put = (headers: Record<string, string> = {}, body = "gzip") =>
    call("put", {
      method: "PUT",
      body,
      headers: {
        "content-length": String(body.length),
        "x-paperpilot-s2-paper": "W1",
        "x-paperpilot-fetched-at": "2027-01-10T14:00:00Z",
        "x-paperpilot-sha256": SHA,
        ...headers,
      },
    });
  return { ...mem, call, post, put };
}

describe("#1161 write side", () => {
  const ops = ["status", "missing", "put", "purge"];
  it("is open for the filler, and 404 when switched off, also with the right token", async () => {
    expect(S2_STORE_FILL_OPEN).toBe(true);
    expect((await admin({ open: undefined }).post("status", {})).status).toBe(200);
    for (const op of ops) expect((await admin({ open: false }).call(op)).status, op).toBe(404);
  });

  it("the Worker's own fetch asks every slot, needs the token, and not PIPELINE_ENABLED", async () => {
    const worker = (await import("../../src/pipeline/worker.js")).default;
    let busySlot = "";
    const ns = {
      idFromName: (n: string) => n,
      get: (n: string) => ({ status: async () => ({ running: n === busySlot }) }),
    };
    const ask = async (token: string) => {
      const request = new Request("https://w.example/api/s2-store/status", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
      });
      const env = { PIPELINE_TOKEN: TOKEN, PIPELINE: ns, SHADOW_R2: memoryBucket().bucket };
      return worker.fetch(request as never, env as never);
    };
    expect((await ask("wrong")).status).toBe(401);
    expect(await (await ask(TOKEN)).json()).toEqual({ ok: true, busy: false });
    for (const slot of PIPELINE_SLOTS) {
      busySlot = slot;
      expect(await (await ask(TOKEN)).json(), slot).toEqual({ ok: true, busy: true });
    }
  });

  it("needs the operator token", async () => {
    expect((await admin().call("status", { body: "{}" }, "wrong")).status).toBe(401);
    expect((await admin({ token: undefined }).call("status", { body: "{}" })).status).toBe(503);
  });

  it("status: busy, and busy too when it cannot tell", async () => {
    expect(await (await admin().post("status", {})).json()).toEqual({ ok: true, busy: false });
    const broken = admin({
      busy: async () => {
        throw new Error("down");
      },
    });
    expect(await (await broken.post("status", {})).json()).toEqual({ ok: true, busy: true });
  });

  it("put then missing: absent and old lists are due, fresh ones are not", async () => {
    const a = admin();
    expect((await a.put()).status).toBe(201);
    const old = new Date(NOW - S2_STORE_REFRESH_MS).toISOString().replace(".000", "");
    await a.put({ "x-paperpilot-s2-paper": "W2", "x-paperpilot-fetched-at": old });
    expect([...a.objects.keys()]).toEqual(["s2-store/v1/W1.json.gz", "s2-store/v1/W2.json.gz"]);
    expect(await (await a.post("missing", { ids: ["W1", "W2", "W3"] })).json()).toEqual({
      ok: true,
      missing: ["W2", "W3"],
    });
  });

  it.each([
    ["a path in the id", { "x-paperpilot-s2-paper": "../shadow/x" }, 400],
    ["a date in the future", { "x-paperpilot-fetched-at": "2027-02-01T00:00:00Z" }, 400],
    ["no sha256", { "x-paperpilot-sha256": "" }, 400],
    ["too large", { "content-length": String(S2_STORE_MAX_OBJECT_BYTES + 1) }, 413],
  ])("refuses a put with %s", async (_n, headers, status) => {
    const a = admin();
    expect((await a.put(headers)).status).toBe(status);
    expect(a.objects.size).toBe(0);
  });

  it("refuses bad or too many ids", async () => {
    for (const ids of [undefined, [], ["x"], Array.from({ length: 101 }, (_, i) => `W${i + 1}`)])
      expect((await admin().post("missing", { ids })).status).toBe(400);
  });

  it("purge deletes the store only, and only when confirmed", async () => {
    const a = admin();
    await a.put();
    const others = ["shadow/shadow-0/r1/lineage.json", "s2-store/v10/W1.json.gz", "s2-store/x"];
    for (const k of others) a.objects.set(k, { bytes: new ArrayBuffer(1), meta: {} });
    expect((await a.post("purge", {})).status).toBe(400);
    expect(a.objects.size).toBe(4);
    const r = await a.post("purge", { confirm: "delete s2-store" });
    expect(await r.json()).toEqual({ ok: true, deleted: 1, more: false });
    expect([...a.objects.keys()]).toEqual(others);
  });
});

describe("#1161 read side", () => {
  const HOST = "http://run-result.paperpilot.internal";
  const read = (bucket: S2StoreBucket | undefined, url: string, method = "GET") =>
    serveS2Ref(new Request(url, { method }), new URL(url), bucket, async () => true);

  it("serves one list with its sha256, only on the Container's host", async () => {
    const a = admin();
    await a.put();
    const ok = await read(a.bucket, `${HOST}${S2_STORE_READ_PATH}W1`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-paperpilot-sha256")).toBe(SHA);
    expect(await ok.text()).toBe("gzip");
    for (const url of [
      `${HOST}${S2_STORE_READ_PATH}W2`,
      `${HOST}${S2_STORE_READ_PATH}../x`,
      `${HOST}${S2_STORE_READ_PATH}W1?x=1`,
      `https://w.example${S2_STORE_READ_PATH}W1`,
    ])
      expect((await read(a.bucket, url)).status, url).toBe(404);
    expect((await read(a.bucket, `${HOST}${S2_STORE_READ_PATH}W1`, "POST")).status).toBe(405);
    expect((await read(undefined, `${HOST}${S2_STORE_READ_PATH}W1`)).status).toBe(503);
  });

  const rehearsal = { runId: "r", features: { s2_store: "on" } } as const;
  /** The run-result entrypoint, with the run record its Durable Object holds. */
  async function entrypoint(record: Parameters<typeof mayReadS2Store>[0], down = false) {
    const a = admin();
    await a.put();
    const { RunResult } = await import("../../src/pipeline/worker.js");
    const stub = {
      mayReadS2Store: async (runId: string) => {
        if (down) throw new Error("down");
        return mayReadS2Store(record, runId);
      },
    };
    const PIPELINE = { idFromString: (x: string) => x, get: () => stub };
    const entry = new RunResult(
      { props: { doId: "d", runId: "r" } } as never,
      { SHADOW_R2: a.bucket, PIPELINE } as never,
    );
    return entry.fetch(new Request(`${HOST}${S2_STORE_READ_PATH}W1`));
  }

  it("the run-result entrypoint serves a rehearsal started with s2_store", async () => {
    const res = await entrypoint(rehearsal);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("gzip");
  });

  it.each([
    ["a visitor's run, even with the feature", { ...rehearsal, routed: { request_id: "theme-1" } }],
    ["a run without the feature", { runId: "r" }],
    ["a run with the feature off", { runId: "r", features: { s2_store: "off" } } as const],
    ["a run that is over", { ...rehearsal, endedAt: 1 }],
    ["another run", { ...rehearsal, runId: "other" }],
    ["no run", null],
  ])("refuses %s", async (_n, record) => {
    expect((await entrypoint(record)).status).toBe(403);
  });

  it("refuses when the Durable Object does not answer", async () => {
    expect((await entrypoint(rehearsal, true)).status).toBe(403);
  });

  it("a visitor's request cannot switch the store on, and its output could not be published", () => {
    const ok = {
      request_id: "theme-00000000-0000-4000-8000-000000000000",
      theme: "Gate Theme",
      tip: "a".repeat(40),
      tree: "b".repeat(40),
    };
    const req = parseRoutedRequest(ok);
    if (req === null) throw new Error("refused");
    expect(parseRoutedRequest({ ...ok, features: { s2_store: "on" } })).toBeNull();
    for (const spec of Object.values(routedSpecs(req))) {
      expect(spec.routed).toBeDefined();
      expect(spec.features ?? {}).not.toHaveProperty("s2_store");
      expect(featureEnv(spec.features ?? {})).not.toHaveProperty("PAPERPILOT_S2_STORE");
    }
    expect(PROVENANCE_SHADOW_ONLY_FEATURES).toContain("s2_store");
  });

  it("the pipeline's constants are the Worker's", async () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
    const theirs = (await import(
      /* @vite-ignore */ pathToFileURL(
        resolve(root, "apps/pipeline/src/lineage/theme/s2RefStore.ts"),
      ).href
    )) as Record<string, unknown>;
    expect(theirs.S2_STORE_URL).toBe(`${HOST}${S2_STORE_READ_PATH}`);
    expect(theirs.S2_STORE_MAX_BYTES).toBe(S2_STORE_MAX_OBJECT_BYTES);
    expect(featureEnv(parseFeatures({ s2_store: "on" }) ?? {})).toEqual({
      [theirs.S2_STORE_ENV as string]: "on",
    });
  });
});
