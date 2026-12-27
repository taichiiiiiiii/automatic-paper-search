// #1012 (PR8f-1, D-57-30): the Publisher pointer read for the Pages Function.
// The real Publisher DO (in-memory storage) behind the route handler: on/off,
// no pointer, a pointer, every DO failure, the exact key set of the answer,
// and that no public URL of the production Worker reaches it.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import type { PublisherBackend } from "../../src/durable/publisher-object.js";
import {
  PUBLISHER_INTERNAL_OPS,
  PUBLISHER_OPS,
  pointerRead,
} from "../../src/durable/publisher-object.js";
import { emptyPublisherState, type VersionRow } from "../../src/publisher/rules.js";
import {
  createPublisherPointerHandler,
  POINTER_READ_CHANNELS,
} from "../../src/routes/publisher-pointer.js";
import type { Env } from "../../src/types.js";
import { World } from "./harness.js";

vi.mock("cloudflare:workers", () => {
  class WorkerEntrypoint {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  class DurableObject extends WorkerEntrypoint {}
  return { DurableObject, WorkerEntrypoint };
});

const URL_SHADOW = "https://publisher/pointer?channel=shadow";
const TOKEN = "t".repeat(40);

function envOf(overrides: Partial<Env> = {}): Env {
  return {
    GH_OWNER: "o",
    GH_REPO: "r",
    GH_WORKFLOW_FILE: "theme-on-demand.yml",
    GH_REF: "develop",
    DISPATCH_MODE: "live",
    CONFIG_KV: { get: async () => null },
    PUBLISHER_ENABLED: "1",
    PUBLISHER_TOKEN: TOKEN,
    ...overrides,
  } as Env;
}

function backendOf(w: World): { backend: PublisherBackend; calls: string[] } {
  const calls: string[] = [];
  const backend: PublisherBackend = (op, body) => {
    calls.push(op);
    return w.pub.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
  };
  return { backend, calls };
}

async function flipped(): Promise<World> {
  const w = new World({ channel: "shadow" });
  // As simulation.test.ts (8): the first shadow job is an ingest (D-57-9).
  await w.enqueueIngest();
  expect(await w.runJob()).toBe("ingest:flipped");
  return w;
}

const get = (url: string, init?: RequestInit) => new Request(url, { method: "GET", ...init });

describe("#1012 the pointer read route", () => {
  it("off (PUBLISHER_ENABLED not exactly '1'): the plain 404, the DO is never asked", async () => {
    const w = await flipped();
    const { backend, calls } = backendOf(w);
    const handle = createPublisherPointerHandler({ publisher: () => backend });
    for (const flag of [undefined, "", "0", "true", "1 ", "on"]) {
      const res = await handle(get(URL_SHADOW), envOf({ PUBLISHER_ENABLED: flag }));
      expect(res.status, String(flag)).toBe(404);
      expect(await res.text()).toBe("Not Found");
    }
    expect(calls).toEqual([]);
  });

  it("on, no pointer yet: 404 no_pointer, no-store, and the read creates no pointer row", async () => {
    const w = new World({ channel: "shadow" });
    const before = JSON.stringify([...w.storage.data]);
    const { backend, calls } = backendOf(w);
    const res = await createPublisherPointerHandler({ publisher: () => backend })(
      get(URL_SHADOW),
      envOf(),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: "no_pointer" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(calls).toEqual(["pointer_read"]);
    expect(JSON.stringify([...w.storage.data])).toBe(before);
  });

  it("on, a flipped version: 200 with exactly {version_id, manifest_key} of the pointer", async () => {
    const w = await flipped();
    const s = w.state();
    const vid = s.pointer.shadow!.version_id!;
    const before = JSON.stringify([...w.storage.data]);
    const { backend } = backendOf(w);
    const res = await createPublisherPointerHandler({ publisher: () => backend })(
      get(URL_SHADOW),
      envOf(),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["manifest_key", "version_id"]);
    expect(body).toEqual({ version_id: vid, manifest_key: s.versions[vid]!.manifest_key });
    expect(body.manifest_key).toMatch(/^releases\/shadow\//);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    // Read-only: nothing persisted.
    expect(JSON.stringify([...w.storage.data])).toBe(before);
  });

  it("validates the channel: only `shadow` in stage 3 (prod stays closed), one query key", async () => {
    expect(POINTER_READ_CHANNELS).toEqual(["shadow"]);
    const w = await flipped();
    const { backend, calls } = backendOf(w);
    const handle = createPublisherPointerHandler({ publisher: () => backend });
    for (const q of [
      "",
      "?channel=prod",
      "?channel=Shadow",
      "?channel=shadow%20",
      "?channel=",
      "?channel=shadow&channel=shadow",
      "?channel=shadow&x=1",
      "?chan=shadow",
      "?channel=__proto__",
    ]) {
      const res = await handle(get(`https://publisher/pointer${q}`), envOf());
      expect(res.status, q).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "bad_channel" });
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(calls).toEqual([]);
  });

  it("other paths and methods: 404", async () => {
    const w = await flipped();
    const { backend, calls } = backendOf(w);
    const handle = createPublisherPointerHandler({ publisher: () => backend });
    for (const u of [
      "https://publisher/pointer/?channel=shadow",
      "https://publisher/Pointer?channel=shadow",
      "https://publisher/api/pointer?channel=shadow",
      "https://publisher/state",
      "https://publisher/",
    ]) {
      expect((await handle(get(u), envOf())).status, u).toBe(404);
    }
    for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"]) {
      const res = await handle(new Request(URL_SHADOW, { method }), envOf());
      expect(res.status, method).toBe(404);
    }
    expect(calls).toEqual([]);
  });

  it("fails closed on every DO error: 503 pointer_unavailable, nothing of the DO's body leaks", async () => {
    const vid = "v-20261227T000000Z-abcdef";
    const good = `releases/shadow/20261227T000000Z-${vid}.json`;
    const answers: Array<[string, PublisherBackend | undefined]> = [
      ["no backend", undefined],
      [
        "backend factory throws",
        () => {
          throw new Error("x");
        },
      ],
      ["DO throws", async () => Promise.reject(new Error("down"))],
      ["DO 500", async () => Response.json({ ok: false, error: "storage_error" }, { status: 500 })],
      [
        "DO 503",
        async () => Response.json({ ok: false, error: "storage_poisoned" }, { status: 503 }),
      ],
      ["DO 404 of another kind", async () => new Response("Not Found", { status: 404 })],
      ["not JSON", async () => new Response("<html>", { status: 200 })],
      ["null body", async () => Response.json(null)],
      ["no version", async () => Response.json({ ok: true, manifest_key: good })],
      [
        "bad version id",
        async () => Response.json({ ok: true, version_id: "v-1", manifest_key: good }),
      ],
      [
        "prod manifest key",
        async () =>
          Response.json({
            ok: true,
            version_id: vid,
            manifest_key: good.replace("releases/shadow/", "releases/prod/"),
          }),
      ],
      [
        "key of another version",
        async () =>
          Response.json({
            ok: true,
            version_id: "v-20261227T000000Z-000000",
            manifest_key: good,
          }),
      ],
      [
        "key outside releases/",
        async () =>
          Response.json({ ok: true, version_id: vid, manifest_key: `objects/sha256/${vid}` }),
      ],
    ];
    for (const [label, backend] of answers) {
      const handle = createPublisherPointerHandler(
        backend === undefined
          ? {}
          : label === "backend factory throws"
            ? {
                publisher: () => {
                  throw new Error("no binding");
                },
              }
            : { publisher: () => backend },
      );
      const res = await handle(get(URL_SHADOW), envOf());
      expect(res.status, label).toBe(503);
      expect(await res.json(), label).toEqual({ ok: false, error: "pointer_unavailable" });
      expect(res.headers.get("cache-control"), label).toBe("no-store");
    }
    // A good DO answer with extra keys is narrowed to the two keys.
    const res = await createPublisherPointerHandler({
      publisher: () => async () =>
        Response.json({ ok: true, version_id: vid, manifest_key: good, epoch: 7, cursor: "c" }),
    })(get(URL_SHADOW), envOf());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ version_id: vid, manifest_key: good });
  });

  it("a poisoned DO answers 503 through the route", async () => {
    const w = await flipped();
    (w.pub as unknown as { poisoned: boolean }).poisoned = true;
    const { backend } = backendOf(w);
    const res = await createPublisherPointerHandler({ publisher: () => backend })(
      get(URL_SHADOW),
      envOf(),
    );
    expect(res.status).toBe(503);
  });
});

describe("#1012 the DO op pointer_read", () => {
  it("is internal only (never a public op) and read-only", () => {
    expect(PUBLISHER_INTERNAL_OPS as readonly string[]).toContain("pointer_read");
    expect(PUBLISHER_OPS as readonly string[]).not.toContain("pointer_read");
  });

  it("#1025: reads never move the DO alarm (no setAlarm, same alarm time) nor its storage", async () => {
    for (const w of [new World({ channel: "shadow" }), await flipped()]) {
      await w.pub.fetch(new Request("https://publisher.internal/state"));
      const storage = w.storage.state.storage as unknown as {
        setAlarm: (at: number) => Promise<void>;
      };
      const alarmBefore = w.storage.alarmAt();
      expect(alarmBefore).not.toBeNull();
      const setAlarm = vi.spyOn(storage, "setAlarm");
      const before = JSON.stringify([...w.storage.data]);
      const { backend } = backendOf(w);
      const handle = createPublisherPointerHandler({ publisher: () => backend });
      for (let i = 0; i < 5; i += 1) {
        w.clock.advance(60_000);
        const res = await handle(get(URL_SHADOW), envOf());
        expect([200, 404]).toContain(res.status);
        const direct = await w.call("pointer_read", { channel: "shadow" });
        expect([200, 404]).toContain(direct.status);
      }
      expect(setAlarm).not.toHaveBeenCalled();
      expect(w.storage.alarmAt()).toBe(alarmBefore);
      expect(JSON.stringify([...w.storage.data])).toBe(before);
    }
  });

  it("refuses a body with any other key or a channel the DO does not run", async () => {
    const w = await flipped();
    for (const body of [
      {},
      { channel: "prod" },
      { channel: "shadow", extra: 1 },
      { channel: ["shadow"] },
      { channel: "constructor" },
    ]) {
      const r = await w.call("pointer_read", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body).toEqual({ ok: false, error: "bad_channel" });
    }
  });

  it("a pointer whose version row is gone or has no valid manifest key: 503 pointer_incomplete", () => {
    const s = emptyPublisherState();
    s.pointer.shadow = { version_id: "v-20261227T000000Z-abcdef", epoch: 1 };
    expect(pointerRead(s, ["shadow"], { channel: "shadow" })).toEqual({
      status: 503,
      body: { ok: false, error: "pointer_incomplete" },
    });
    const row = {
      version_id: "v-20261227T000000Z-abcdef",
      channel: "shadow",
      manifest_key: null,
    } as unknown as VersionRow;
    s.versions[row.version_id] = row;
    expect(pointerRead(s, ["shadow"], { channel: "shadow" }).status).toBe(503);
    row.manifest_key = "releases/shadow/20261227T000000Z-v-20261227T000000Z-000000.json";
    expect(pointerRead(s, ["shadow"], { channel: "shadow" }).status).toBe(503);
    row.manifest_key = "releases/shadow/20261227T000000Z-v-20261227T000000Z-abcdef.json";
    expect(pointerRead(s, ["shadow"], { channel: "shadow" })).toEqual({
      status: 200,
      body: {
        ok: true,
        version_id: "v-20261227T000000Z-abcdef",
        manifest_key: "releases/shadow/20261227T000000Z-v-20261227T000000Z-abcdef.json",
      },
    });
    // A version of another channel under this channel's pointer is refused.
    row.channel = "prod";
    expect(pointerRead(s, ["shadow"], { channel: "shadow" }).status).toBe(503);
    // No row is created for a channel without a pointer.
    const empty = emptyPublisherState();
    expect(pointerRead(empty, ["shadow"], { channel: "shadow" }).status).toBe(404);
    expect(empty.pointer).toEqual({});
  });
});

describe("#1012 no public URL of the production Worker reaches the pointer read", () => {
  const app = (w: World) =>
    createApp({
      fetch: async () => {
        throw new Error("no upstream fetch");
      },
      quota: () => {
        throw new Error("quota unused");
      },
      publisher: () => backendOf(w).backend,
    });

  it("GET /pointer, /api/pointer and /api/publisher/pointer_read are 404 even when enabled", async () => {
    const w = await flipped();
    const a = app(w);
    const auth = { authorization: `Bearer ${TOKEN}` };
    for (const [method, path] of [
      ["GET", "/pointer?channel=shadow"],
      ["GET", "/api/pointer?channel=shadow"],
      ["GET", "/api/publisher/pointer?channel=shadow"],
      ["GET", "/api/publisher/pointer_read?channel=shadow"],
      ["POST", "/api/publisher/pointer_read"],
    ] as const) {
      const res = await a.fetch(
        new Request(`https://paperpilot-themes.example${path}`, {
          method,
          headers: { ...auth, "content-type": "application/json" },
          ...(method === "POST" ? { body: JSON.stringify({ channel: "shadow" }) } : {}),
        }),
        envOf(),
      );
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  it("the production entry exports the PublisherPointer entrypoint, which serves the same handler", async () => {
    const entry = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
    expect(entry).toMatch(/export \{ PublisherPointer \} from "\.\/pointer-entrypoint\.js";/);
    const { PublisherPointer } = await import("../../src/pointer-entrypoint.js");
    // Off: 404 without touching any binding.
    const off = new PublisherPointer({} as never, envOf({ PUBLISHER_ENABLED: undefined }));
    expect((await off.fetch(get(URL_SHADOW))).status).toBe(404);
    // On without the DO binding: fail closed.
    const noDo = new PublisherPointer({} as never, envOf());
    const res = await noDo.fetch(get(URL_SHADOW));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, error: "pointer_unavailable" });
  });
});
