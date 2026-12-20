// #808: pre-PR8 hardening from the Opus review of #806. Every 404 case
// here reached the static assets on the pre-#808 `src`.
import { readdirSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isServedRepoPath, SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import { nonCanonicalServedPath, type ThemeDataServer } from "../../src/pages-function/serve.js";
import { FakeRelease, ORIGIN } from "./fake-release.js";

const get = (path: string) => new Request(`${ORIGIN}${path}`);

let w: FakeRelease;
let s: ThemeDataServer;
beforeEach(() => {
  w = new FakeRelease();
  w.publish({ "themes/alpha/lineage.json": '{"a":1}', "themes/alpha/feed.xml": "<feed/>" });
  s = w.server();
});

describe("#808 a routed path that normalises to P without being P is 404", () => {
  for (const p of [
    // case variants
    "/themes/Alpha/lineage.json",
    "/themes/Alpha/Lineage.json",
    "/themes/ALPHA/FEED.XML",
    "/themes/Themes-Manifest.json",
    "/themes/_QUALITY.json",
    // dot segments the URL parser does not see (behind encoded slashes)
    "/themes/x%2F..%2Falpha/lineage.json",
    "/themes/alpha%2F.%2Flineage.json",
    "/themes/x/%2E%2E%2Falpha/lineage.json",
    // backslashes (encoded; a raw `\` is already `/` in a parsed URL)
    "/themes/alpha%5Clineage.json",
    "/themes%5Calpha%5Clineage.json",
    "/themes/x%5C..%5Calpha/lineage.json",
    // trailing slash
    "/themes/alpha/lineage.json/",
    "/themes/alpha/lineage.json//",
    "/themes/alpha/lineage.json%2F",
    "/themes/themes-manifest.json/",
    // query/fragment encoded into the path
    "/themes/alpha/lineage.json%3Fx=1",
    "/themes/alpha/lineage.json%23x",
  ]) {
    it(p, async () => {
      expect(nonCanonicalServedPath(p)).not.toBeNull();
      const r = await s.handle(get(p));
      expect(r.status).toBe(404);
      expect(r.headers.get("x-from")).toBeNull();
      expect(w.assetsCalls).toEqual([]);
    });
  }

  it("dot segments and backslashes the URL parser already resolves to P are served from R2", async () => {
    for (const p of [
      "/themes/alpha/./lineage.json",
      "/themes/x/../alpha/lineage.json",
      "/themes/x/%2e%2e/alpha/lineage.json",
      "/themes\\alpha\\lineage.json",
    ]) {
      const r = await s.handle(get(p));
      expect(r.status, p).toBe(200);
      expect(await r.text(), p).toBe('{"a":1}');
    }
    expect(w.assetsCalls).toEqual([]);
  });

  it("a P-shaped name not in the release (another case of a file name) is 404 from the manifest", async () => {
    // `LINEAGE.json` is itself P-shaped (file names may contain capitals):
    // the release, not the static copy, answers it.
    expect(nonCanonicalServedPath("/themes/alpha/LINEAGE.json")).toBeNull();
    expect((await s.handle(get("/themes/alpha/LINEAGE.json"))).status).toBe(404);
    expect(w.assetsCalls).toEqual([]);
  });

  it("non-P paths still go to the assets", async () => {
    for (const p of [
      "/themes/",
      "/themes/index.html",
      "/themes/a%2Fb/lineage.json",
      "/themes/%E3%81%82",
      "/themes/%",
      "/themes/alpha/",
      "/themes/alpha/lineage.txt",
      "/themes/alpha/sub/lineage.json",
      "/themes/-bad/lineage.json",
    ]) {
      expect(nonCanonicalServedPath(p), p).toBeNull();
      expect((await s.handle(get(p))).headers.get("x-from"), p).toBe("assets");
    }
  });
});

describe("#808 every file served today is still 200", () => {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const dir = fileURLToPath(new URL(`../../../../${SERVED_REPO_PREFIX}`, import.meta.url));
  const served = (readdirSync(dir, { recursive: true }) as string[])
    .map((f) => relative(root, `${dir}${f}`).split("\\").join("/"))
    .filter(isServedRepoPath)
    .sort();

  it("the repository has served files to check", () => {
    expect(served.length).toBeGreaterThan(10);
    expect(served).toContain("data/published/themes/themes-manifest.json");
  });

  it("each served URL is canonical and answered 200 from the release", async () => {
    const rel = new FakeRelease();
    const files: Record<string, string> = {};
    for (const p of served) files[p.slice(SERVED_REPO_PREFIX.length)] = `body:${p}`;
    rel.publish(files);
    const server = rel.server();
    for (const p of served) {
      const url = `/${p.slice(SERVED_REPO_PREFIX.length)}`;
      expect(nonCanonicalServedPath(url), url).toBeNull();
      const r = await server.handle(get(url));
      expect(r.status, url).toBe(200);
      expect(await r.text(), url).toBe(`body:${p}`);
    }
    expect(rel.assetsCalls).toEqual([]);
  });
});
