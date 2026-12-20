// #805: hardening from the Opus review of #803 (stage 3 PR7). Every case
// here fails on the pre-#805 `src`.
import { beforeEach, describe, expect, it } from "vitest";
import {
  FUNCTION_LIMITS,
  manifestKeyMatches,
  nonCanonicalServedPath,
  type ThemeDataServer,
} from "../../src/pages-function/serve.js";
import { FakeRelease, ORIGIN } from "./fake-release.js";

const get = (path: string, init: RequestInit = {}) => new Request(`${ORIGIN}${path}`, init);

let w: FakeRelease;
let s: ThemeDataServer;
beforeEach(() => {
  w = new FakeRelease();
  w.publish({ "themes/alpha/lineage.json": '{"a":1}' });
  s = w.server();
});

describe("#805 non-canonical spellings of a P path are 404, never the static copy", () => {
  for (const p of [
    "/themes/%61lpha/lineage.json",
    "/themes/alpha/lineage%2Ejson",
    "/themes/alpha%2Flineage.json",
    "/themes//alpha/lineage.json",
    "//themes/alpha/lineage.json",
    "/%6Cineage-quality-v1.json",
    "/themes/%62eta/lineage.json",
  ]) {
    it(p, async () => {
      expect(nonCanonicalServedPath(p)).not.toBeNull();
      const r = await s.handle(get(p));
      expect(r.status).toBe(404);
      expect(r.headers.get("x-from")).toBeNull();
      expect(w.assetsCalls).toEqual([]);
    });
  }

  it("non-P paths (also encoded ones) still go to the assets; canonical P paths are served", async () => {
    for (const p of ["/themes/", "/themes/a%2Fb/lineage.json", "/themes/%E3%81%82", "/themes/%"]) {
      expect(nonCanonicalServedPath(p), p).toBeNull();
      expect((await s.handle(get(p))).headers.get("x-from"), p).toBe("assets");
    }
    expect(nonCanonicalServedPath("/themes/alpha/lineage.json")).toBeNull();
    expect((await s.handle(get("/themes/alpha/lineage.json"))).status).toBe(200);
  });
});

describe("#805 a stale pointer is used for at most 60 s", () => {
  it("refreshes failing: served while young, 503 once older than maxStaleMs, back after recovery", async () => {
    expect((await s.handle(get("/themes/alpha/lineage.json"))).status).toBe(200);
    w.pointerFails = true;
    w.now += FUNCTION_LIMITS.pointerTtlMs + 1;
    expect((await s.handle(get("/themes/alpha/lineage.json"))).status).toBe(200);
    w.now += FUNCTION_LIMITS.maxStaleMs;
    const r = await s.handle(get("/themes/alpha/lineage.json"));
    expect(r.status).toBe(503);
    expect(r.headers.get("cache-control")).toContain("no-store");
    w.pointerFails = false;
    w.now += FUNCTION_LIMITS.refreshMinIntervalMs;
    expect((await s.handle(get("/themes/alpha/lineage.json"))).status).toBe(200);
  });
});

describe("#805 manifest_key shape", () => {
  const vid = "v-20261221T000001Z-abcdef";
  it("accepts only releases/<channel>/<stamp>-<version id>.json for this channel and version", () => {
    expect(
      manifestKeyMatches(`releases/shadow/20261221T000001Z-${vid}.json`, {
        channel: "shadow",
        version_id: vid,
      }),
    ).toBe(true);
    for (const k of [
      `releases/prod/20261221T000001Z-${vid}.json`,
      `releases/shadow/20261221T000001Z-v-20261221T000002Z-abcdef.json`,
      `objects/sha256/${"a".repeat(64)}`,
      `releases/shadow/../prod/20261221T000001Z-${vid}.json`,
      `releases/shadow/20261221T000001Z-${vid}.json.bak`,
      `xreleases/shadow/20261221T000001Z-${vid}.json`,
      `releases/shadow/20261221T000001Z-${vid}.json\n`,
      null,
    ]) {
      expect(manifestKeyMatches(k, { channel: "shadow", version_id: vid }), String(k)).toBe(false);
    }
  });

  it("a pointer whose manifest_key is not a release key is refused (503 with no version)", async () => {
    const fresh = new FakeRelease();
    const ptr = fresh.publish({ "themes/alpha/lineage.json": "{}" });
    // the same manifest bytes, stored under an object key
    const odd = `objects/sha256/${"b".repeat(64)}`;
    fresh.manifests.set(odd, fresh.manifests.get(ptr.manifest_key)!);
    fresh.pointer = { version_id: ptr.version_id, manifest_key: odd };
    const r = await fresh.server().handle(get("/themes/alpha/lineage.json"));
    expect(r.status).toBe(503);
  });
});
