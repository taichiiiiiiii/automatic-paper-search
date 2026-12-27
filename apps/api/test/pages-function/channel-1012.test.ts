// #1012 (PR8f-1): the Pages Function takes its channel from the setting
// `PP_THEME_FUNCTION` (`functionChannel`), `prod` stays pass-through until
// stage 4, and any throw in the entry falls back to the static files. Plus
// where a preview Pages config may live (never where production deploys run).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FunctionEnv, PagesContextLike } from "../../src/pages-function/entry.js";
import { FakeRelease, ORIGIN } from "./fake-release.js";

type Entry = typeof import("../../src/pages-function/entry.js");

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const LINEAGE = "themes/alpha/lineage.json";

/** A fresh module per test: the entry caches one server per channel per isolate. */
async function freshEntry(): Promise<Entry> {
  vi.resetModules();
  return import("../../src/pages-function/entry.js");
}

interface Probe {
  env: FunctionEnv;
  pointerUrls: string[];
  r2Keys: string[];
  nexts: number;
  ctx(path: string): PagesContextLike;
}

function probe(rel: FakeRelease, flag: unknown): Probe {
  const p: Probe = {
    pointerUrls: [],
    r2Keys: [],
    nexts: 0,
    env: {
      PP_THEME_FUNCTION: flag as string | undefined,
      RELEASES: {
        get: async (key: string) => {
          p.r2Keys.push(key);
          const text = key.startsWith("objects/sha256/")
            ? rel.objects.get(key.slice("objects/sha256/".length))
            : rel.manifests.get(key);
          if (text === undefined) return null;
          return { text: async () => text, body: new Response(text).body as ReadableStream };
        },
      },
      PUBLISHER_POINTER: {
        fetch: async (input: Request | string) => {
          p.pointerUrls.push(String(input));
          return rel.pointer === null
            ? new Response(JSON.stringify({ ok: false, error: "no_pointer" }), { status: 404 })
            : Response.json(rel.pointer);
        },
      },
      ASSETS: { fetch: async () => new Response("assets") },
    },
    ctx: (path: string) => ({
      request: new Request(`${ORIGIN}/${path}`),
      env: p.env,
      next: async () => {
        p.nexts += 1;
        return new Response("static");
      },
    }),
  };
  return p;
}

let rel: FakeRelease;
beforeEach(() => {
  rel = new FakeRelease();
  rel.publish({ [LINEAGE]: '{"r2":"alpha"}' });
});

describe("#1012 the channel comes from PP_THEME_FUNCTION", () => {
  it("functionChannel: only an open channel's exact name selects it (stage 3: shadow)", async () => {
    const { functionChannel, SERVING_CHANNELS } = await freshEntry();
    expect(SERVING_CHANNELS).toEqual(["shadow"]);
    expect(functionChannel("shadow")).toBe("shadow");
    for (const v of [
      "prod",
      "PROD",
      "Shadow",
      "SHADOW",
      " shadow",
      "shadow ",
      "",
      "on",
      "1",
      "off",
      "true",
      undefined,
      null,
      1,
      ["shadow"],
      { toString: () => "shadow" },
    ]) {
      expect(functionChannel(v), JSON.stringify(v) ?? String(v)).toBeNull();
    }
  });

  it("table: shadow serves the R2 bytes; prod, empty and every other value pass through untouched", async () => {
    const rows: Array<[unknown, "r2" | "static"]> = [
      ["shadow", "r2"],
      ["prod", "static"],
      ["", "static"],
      [undefined, "static"],
      ["off", "static"],
      ["SHADOW", "static"],
      ["shadow\n", "static"],
      ["1", "static"],
    ];
    for (const [flag, want] of rows) {
      const { onRequest } = await freshEntry();
      const p = probe(rel, flag);
      const res = await onRequest(p.ctx(LINEAGE));
      const label = JSON.stringify(flag) ?? "undefined";
      if (want === "r2") {
        expect(res.status, label).toBe(200);
        expect(await res.text(), label).toBe('{"r2":"alpha"}');
        expect(p.nexts, label).toBe(0);
        expect(p.pointerUrls, label).toEqual(["https://publisher/pointer?channel=shadow"]);
      } else {
        expect(await res.text(), label).toBe("static");
        expect(p.nexts, label).toBe(1);
        // A pass-through never reads the pointer or R2.
        expect(p.pointerUrls, label).toEqual([]);
        expect(p.r2Keys, label).toEqual([]);
      }
    }
  });

  it("shadow without either binding passes through (no pointer read)", async () => {
    for (const drop of ["RELEASES", "PUBLISHER_POINTER"] as const) {
      const { onRequest } = await freshEntry();
      const p = probe(rel, "shadow");
      p.env[drop] = undefined;
      const res = await onRequest(p.ctx(LINEAGE));
      expect(await res.text(), drop).toBe("static");
      expect(p.pointerUrls).toEqual([]);
    }
  });

  it("shadow keeps the server's fail-closed answers: no pointer → 503 for P (not the static copy)", async () => {
    const { onRequest } = await freshEntry();
    rel.pointer = null;
    const p = probe(rel, "shadow");
    const res = await onRequest(p.ctx(LINEAGE));
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(p.nexts).toBe(0);
  });
});

describe("#1012 a throw before serving is on falls back to the static files", () => {
  it("a throwing setting getter", async () => {
    const { onRequest } = await freshEntry();
    const p = probe(rel, "shadow");
    Object.defineProperty(p.env, "PP_THEME_FUNCTION", {
      get() {
        throw new Error("boom");
      },
    });
    const res = await onRequest(p.ctx(LINEAGE));
    expect(await res.text()).toBe("static");
    expect(p.nexts).toBe(1);
  });

  it("a throwing ASSETS binding (a non-P path handed to the assets)", async () => {
    const { onRequest } = await freshEntry();
    const p = probe(rel, "shadow");
    p.env.ASSETS = {
      fetch: async () => {
        throw new Error("assets down");
      },
    };
    const res = await onRequest(p.ctx("themes/index.txt"));
    expect(await res.text()).toBe("static");
    expect(p.nexts).toBe(1);
  });

  it("a binding whose getter throws: 503 for P (#1025), the static files outside P", async () => {
    for (const [path, want] of [
      [LINEAGE, 503],
      ["themes/index.txt", 200],
    ] as const) {
      const { onRequest } = await freshEntry();
      const p = probe(rel, "shadow");
      Object.defineProperty(p.env, "RELEASES", {
        get() {
          throw new Error("no binding");
        },
      });
      const res = await onRequest(p.ctx(path));
      expect(res.status, path).toBe(want);
      if (want === 503) {
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(p.nexts).toBe(0);
      } else {
        expect(await res.text()).toBe("static");
        expect(p.nexts).toBe(1);
      }
    }
  });
});

describe("#1012 a preview Pages config never sits where production deploys run", () => {
  // Every production `wrangler pages deploy` runs with cwd apps/api
  // (prod-off.test.ts); wrangler reads a Pages config (one with
  // `pages_build_output_dir`) from that directory. PR8f-2's preview config
  // must live elsewhere.
  const CONFIG_RE = /^wrangler(\.[\w-]+)?\.(toml|json|jsonc)$/;

  it("apps/api has no wrangler.toml and no wrangler config that is a Pages config or names the Function's bindings", () => {
    const configs = readdirSync(join(ROOT, "apps/api")).filter((f) => CONFIG_RE.test(f));
    expect(configs.length).toBeGreaterThan(0);
    expect(configs).not.toContain("wrangler.toml");
    for (const f of configs) {
      const text = readFileSync(join(ROOT, "apps/api", f), "utf-8");
      expect(text, f).not.toMatch(/pages_build_output_dir/);
      expect(text, f).not.toMatch(/PP_THEME_FUNCTION|PUBLISHER_POINTER/);
      expect(text, f).not.toMatch(/"binding"\s*:\s*"RELEASES"/);
      expect(text, f).not.toMatch(/"entrypoint"\s*:\s*"PublisherPointer"/);
    }
  });

  it("no Pages config at the repo root or in apps/web either", () => {
    for (const dir of [".", "apps/web"]) {
      const abs = join(ROOT, dir);
      if (!existsSync(abs)) continue;
      for (const f of readdirSync(abs).filter((x) => CONFIG_RE.test(x))) {
        const text = readFileSync(join(abs, f), "utf-8");
        expect(text, `${dir}/${f}`).not.toMatch(/pages_build_output_dir/);
        expect(text, `${dir}/${f}`).not.toMatch(/PP_THEME_FUNCTION|PUBLISHER_POINTER/);
      }
    }
  });
});
