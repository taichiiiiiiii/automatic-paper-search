// design 57 §3.3・§3.5, design 56 §2.3 (#800): the Function's handler —
// only P, the version manifest as the only truth, the 10 s pointer cache,
// the missing-path guard, ETag/304, fail closed.
import { SERVED_EXACT_PATHS } from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import {
  FUNCTION_LIMITS,
  parseManifestFiles,
  type ThemeDataServer,
} from "../../src/pages-function/serve.js";
import { FakeRelease, ORIGIN, sha } from "./fake-release.js";

const get = (path: string, init: RequestInit = {}) => new Request(`${ORIGIN}${path}`, init);

let w: FakeRelease;
let s: ThemeDataServer;
beforeEach(() => {
  w = new FakeRelease();
  w.publish({ "themes/alpha/lineage.json": '{"a":1}', "themes/alpha/feed.xml": "<feed/>" });
  s = w.server();
});

describe("answers P from the version manifest only", () => {
  it("serves a theme file and a feed with the version's bytes", async () => {
    const r = await s.handle(get("/themes/alpha/lineage.json"));
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('{"a":1}');
    expect(r.headers.get("etag")).toBe(`"${sha('{"a":1}')}"`);
    const f = await s.handle(get("/themes/alpha/feed.xml"));
    expect(f.headers.get("content-type")).toBe("application/xml");
    expect(await f.text()).toBe("<feed/>");
    for (const p of SERVED_EXACT_PATHS) {
      const a = await s.handle(get(`/${p.slice("data/published/".length)}`));
      expect(a.status, p).toBe(200);
    }
  });

  it("hands everything outside P to the static assets, untouched", async () => {
    for (const p of [
      "/themes/",
      "/themes/index.html",
      "/themes/alpha/notes.md",
      "/themes/alpha/sub/x.json",
      "/themes/Bad_Slug/lineage.json",
      "/cvpr-2026/papers.json",
      "/themes/a%2Fb/lineage.json",
    ]) {
      const r = await s.handle(get(p));
      expect(r.headers.get("x-from"), p).toBe("assets");
    }
    expect(w.assetsCalls.length).toBe(7);
    // A non-GET on P is not ours either.
    expect(
      (await s.handle(get("/themes/alpha/lineage.json", { method: "POST" }))).headers.get("x-from"),
    ).toBe("assets");
  });

  it("a P path absent from the version is a 404, never the static copy", async () => {
    const r = await s.handle(get("/themes/beta/lineage.json"));
    expect(r.status).toBe(404);
    expect(w.assetsCalls).toEqual([]);
  });

  it("If-None-Match → 304 without reading R2; HEAD has no body", async () => {
    const etag = `"${sha('{"a":1}')}"`;
    for (const inm of [etag, `W/${etag}`, `"x", ${etag}`, "*"]) {
      const r = await s.handle(
        get("/themes/alpha/lineage.json", { headers: { "if-none-match": inm } }),
      );
      expect(r.status, inm).toBe(304);
    }
    expect(s.stats.objectReads).toBe(0);
    const h = await s.handle(get("/themes/alpha/lineage.json", { method: "HEAD" }));
    expect(h.status).toBe(200);
    expect(await h.text()).toBe("");
    expect(s.stats.objectReads).toBe(0);
  });
});

describe("pointer cache (10 s) and the missing-path guard (design 56 §2.3)", () => {
  it("reads the pointer once per 10 s; a new version shows within 10 s", async () => {
    await s.handle(get("/themes/alpha/lineage.json"));
    w.publish({ "themes/alpha/lineage.json": '{"a":2}' });
    w.now += FUNCTION_LIMITS.pointerTtlMs - 1;
    expect(await (await s.handle(get("/themes/alpha/lineage.json"))).text()).toBe('{"a":1}');
    w.now += 1;
    expect(await (await s.handle(get("/themes/alpha/lineage.json"))).text()).toBe('{"a":2}');
    expect(s.stats.pointerReads).toBe(2);
  });

  it("a new theme is not hidden by the cached pointer: a miss refreshes (no 10 s wait)", async () => {
    await s.handle(get("/themes/alpha/lineage.json"));
    w.now += 3_000;
    w.publish({ "themes/alpha/lineage.json": '{"a":1}', "themes/gamma/lineage.json": '{"g":1}' });
    const r = await s.handle(get("/themes/gamma/lineage.json"));
    expect(r.status).toBe(200);
    expect(s.stats.refreshOnMiss).toBe(1);
  });

  it("random paths refresh at most once per 2 s and are remembered as 404 for 5 s", async () => {
    await s.handle(get("/themes/alpha/lineage.json"));
    const reads0 = s.stats.pointerReads;
    w.now += 2_000;
    for (let i = 0; i < 200; i += 1) {
      const r = await s.handle(get(`/themes/random-${i}/lineage.json`));
      expect(r.status).toBe(404);
    }
    expect(s.stats.pointerReads - reads0).toBe(1);
    // The refreshed miss is remembered: within 5 s even after the refresh window, no refresh.
    w.now += FUNCTION_LIMITS.refreshMinIntervalMs;
    await s.handle(get("/themes/random-0/lineage.json"));
    expect(s.stats.pointerReads - reads0).toBe(1);
    // A path published meanwhile shows at the latest after the 5 s negative TTL.
    w.publish({ "themes/random-0/lineage.json": "{}" });
    w.now += FUNCTION_LIMITS.negativeTtlMs;
    expect((await s.handle(get("/themes/random-0/lineage.json"))).status).toBe(200);
  });

  it("the negative cache is bounded", async () => {
    await s.handle(get("/themes/alpha/lineage.json"));
    for (let i = 0; i < FUNCTION_LIMITS.maxNegativeEntries + 50; i += 1) {
      w.now += FUNCTION_LIMITS.refreshMinIntervalMs; // every miss refreshes and is remembered
      await s.handle(get(`/themes/r-${i}/lineage.json`));
    }
    const neg = (s as unknown as { negative: Map<string, number> }).negative;
    expect(neg.size).toBeLessThanOrEqual(FUNCTION_LIMITS.maxNegativeEntries);
  });
});

describe("fail closed", () => {
  it("no pointer yet → 503 no-store", async () => {
    w.pointer = null;
    const r = await w.server().handle(get("/themes/alpha/lineage.json"));
    expect(r.status).toBe(503);
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("a pointer read failure keeps the stale version; with none it is 503", async () => {
    await s.handle(get("/themes/alpha/lineage.json"));
    w.pointerFails = true;
    w.now += 60_000;
    expect((await s.handle(get("/themes/alpha/lineage.json"))).status).toBe(200);
    expect((await w.server().handle(get("/themes/alpha/lineage.json"))).status).toBe(503);
  });

  it("a manifest that is missing or does not validate is never used", async () => {
    const p = w.pointer!;
    w.manifests.delete(p.manifest_key);
    expect((await w.server().handle(get("/themes/alpha/lineage.json"))).status).toBe(503);
    w.manifests.set(
      p.manifest_key,
      JSON.stringify({ schema: "paperpilot-release-v1", channel: "prod" }),
    );
    expect((await w.server().handle(get("/themes/alpha/lineage.json"))).status).toBe(503);
  });

  it("an object missing from R2 is a 503, not a 404", async () => {
    w.objects.clear();
    expect((await s.handle(get("/themes/alpha/lineage.json"))).status).toBe(503);
  });

  it("parseManifestFiles rejects other channels/versions, paths outside P, bad hashes, missing aggregates", () => {
    const ok = {
      schema: "paperpilot-release-v1",
      channel: "shadow",
      version_id: "v-20261221T000001Z-abcdef",
    };
    const agg = Object.fromEntries(SERVED_EXACT_PATHS.map((p) => [p, { sha256: "a".repeat(64) }]));
    const exp = { channel: "shadow" as const, version_id: ok.version_id };
    expect(parseManifestFiles(JSON.stringify({ ...ok, files: agg }), exp)?.size).toBe(3);
    expect(
      parseManifestFiles(JSON.stringify({ ...ok, files: agg }), { ...exp, channel: "prod" }),
    ).toBeNull();
    expect(
      parseManifestFiles(JSON.stringify({ ...ok, files: agg }), { ...exp, version_id: "v-x" }),
    ).toBeNull();
    expect(
      parseManifestFiles(
        JSON.stringify({
          ...ok,
          files: { ...agg, "data/state/x.json": { sha256: "a".repeat(64) } },
        }),
        exp,
      ),
    ).toBeNull();
    expect(
      parseManifestFiles(
        JSON.stringify({
          ...ok,
          files: { ...agg, "data/published/themes/a/l.json": { sha256: "x" } },
        }),
        exp,
      ),
    ).toBeNull();
    expect(parseManifestFiles(JSON.stringify({ ...ok, files: {} }), exp)).toBeNull();
    expect(parseManifestFiles("{", exp)).toBeNull();
  });
});
