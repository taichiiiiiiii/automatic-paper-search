// design 57 §5.6・§12 PR7 (#800): production has NO Function routing until
// PR8. Pages takes Functions only from `functions/` in the deploy's working
// directory (or `_worker.js` / `_routes.json` in the uploaded directory), so:
// no such directory where production deploys run, nothing in the web build
// that writes them, and the Function code itself lives under src/. Plus the
// `_routes.json` built from P for the preview (PR8) and its `off` shape.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isServedRepoPath, servedUrlPath } from "@paperpilot/core/served-paths";
import { describe, expect, it } from "vitest";
import { onRequest } from "../../src/pages-function/entry.js";
import { buildRoutesJson, ROUTES_LIMITS, routeMatches } from "../../src/pages-function/routes.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
/** #1025: the only workflow that deploys something other than production. */
const PREVIEW_WORKFLOW = "cf-shadow-preview.yml";
const workflow = (name: string) => readFileSync(join(ROOT, ".github/workflows", name), "utf-8");

describe("production builds and deploys carry no Function (until PR8)", () => {
  it("every Pages deploy in the workflows runs from apps/api, which has no functions/", () => {
    const deploys: string[] = [];
    for (const f of readdirSync(join(ROOT, ".github/workflows"))) {
      if (!/\.ya?ml$/.test(f)) continue;
      // #1025: the cf-shadow preview is the one deploy that is not production
      // (pinned on its own in preview-1025.test.ts: preview branch only, from
      // a directory outside the repo).
      if (f === PREVIEW_WORKFLOW) continue;
      for (const line of workflow(f).split("\n")) {
        if (/wrangler["']?\s+pages\s+deploy/.test(line) && !line.trim().startsWith("#"))
          deploys.push(`${f}: ${line.trim()}`);
      }
    }
    expect(deploys.length).toBeGreaterThan(0);
    for (const d of deploys) {
      // `pnpm --filter @paperpilot/api exec` runs wrangler with cwd apps/api.
      expect(d, d).toMatch(/pnpm --filter @paperpilot\/api exec wrangler pages deploy/);
      expect(d, d).not.toMatch(/--functions|_worker/);
    }
    for (const dir of ["apps/api", "apps/web", ".", "apps/web/out", "apps/web/public"]) {
      expect(existsSync(join(ROOT, dir, "functions")), `${dir}/functions`).toBe(false);
    }
  });

  it("no tracked functions/ directory, _worker.js or _routes.json anywhere", () => {
    const tracked = execFileSync("git", ["ls-files"], {
      cwd: ROOT,
      encoding: "utf-8",
      maxBuffer: 256 << 20,
    })
      .split("\n")
      .filter(Boolean);
    const offenders = tracked.filter(
      (p) =>
        /(^|\/)functions\//.test(p) ||
        /(^|\/)_worker\.js$/.test(p) ||
        /(^|\/)_routes\.json$/.test(p),
    );
    expect(offenders).toEqual([]);
    // The Function source is not under a directory Pages would pick up.
    expect(existsSync(join(ROOT, "apps/api/src/pages-function/entry.ts"))).toBe(true);
  });

  it("the web build scripts never write _routes.json, _worker.js or functions/", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "apps/web/package.json"), "utf-8")) as {
      scripts: Record<string, string>;
    };
    const scripts = [pkg.scripts.prebuild, pkg.scripts.build, pkg.scripts.postbuild].join(" && ");
    const files = [...scripts.matchAll(/scripts\/([\w-]+\.ts)/g)].map((m) => m[1]!);
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const f of files) {
      const src = readFileSync(join(ROOT, "apps/web/scripts", f), "utf-8");
      expect(src, f).not.toMatch(/_routes\.json|_worker\.js|["'`]functions\//);
    }
  });

  it("a built apps/web/out (when present) has no _routes.json / _worker.js", () => {
    const out = join(ROOT, "apps/web/out");
    if (!existsSync(out)) return; // CI builds before this suite only in some jobs
    expect(existsSync(join(out, "_routes.json"))).toBe(false);
    expect(existsSync(join(out, "_worker.js"))).toBe(false);
  });

  it("even if deployed, the Function passes everything through unless the flag is exactly 'shadow'", async () => {
    for (const flag of [undefined, "", "on", "1", "prod", "SHADOW"]) {
      let nexts = 0;
      const res = await onRequest({
        request: new Request("https://paperpilot.pages.dev/themes/flash-attention/lineage.json"),
        env: {
          PP_THEME_FUNCTION: flag,
          ASSETS: { fetch: async () => new Response("assets") },
        },
        next: async () => {
          nexts += 1;
          return new Response("static");
        },
      });
      expect(await res.text(), String(flag)).toBe("static");
      expect(nexts).toBe(1);
    }
    // 'shadow' without the bindings (R2, pointer) also passes through.
    const res = await onRequest({
      request: new Request("https://x/themes/a/lineage.json"),
      env: { PP_THEME_FUNCTION: "shadow", ASSETS: { fetch: async () => new Response("a") } },
      next: async () => new Response("static"),
    });
    expect(await res.text()).toBe("static");
  });
});

describe("_routes.json from P (§3.1)", () => {
  it("off: include is empty (no request reaches a Function)", () => {
    expect(buildRoutesJson("off")).toEqual({ version: 1, include: [], exclude: [] });
  });

  it("shadow: include covers every served URL, within Cloudflare's limits", () => {
    const r = buildRoutesJson("shadow");
    expect(r.include).toEqual(["/themes/*", "/lineage-quality-v1.json"]);
    expect(r.include.length).toBeLessThanOrEqual(ROUTES_LIMITS.maxRules);
    for (const rule of r.include)
      expect(rule.length).toBeLessThanOrEqual(ROUTES_LIMITS.maxRuleChars);
    const tracked = execFileSync("git", ["ls-files", "data/published"], {
      cwd: ROOT,
      encoding: "utf-8",
      maxBuffer: 256 << 20,
    })
      .split("\n")
      .filter(Boolean);
    let served = 0;
    for (const p of tracked) {
      const url = `/${servedUrlPath(p) ?? p.slice("data/published/".length)}`;
      const routed = r.include.some((rule) => routeMatches(rule, url));
      if (isServedRepoPath(p)) {
        served += 1;
        expect(routed, url).toBe(true);
      }
    }
    expect(served).toBeGreaterThan(10);
    // Conference data and indexes stay static (not routed to the Function).
    for (const url of [
      "/conferences.json",
      "/cvpr-2026/papers.json",
      "/search-index-v2.json",
      "/",
    ]) {
      expect(
        r.include.some((rule) => routeMatches(rule, url)),
        url,
      ).toBe(false);
    }
  });

  it("route globs: * spans slashes, everything else is literal", () => {
    expect(routeMatches("/themes/*", "/themes/a/b.json")).toBe(true);
    expect(routeMatches("/themes/*", "/themesx")).toBe(false);
    expect(routeMatches("/lineage-quality-v1.json", "/lineage-quality-v1xjson")).toBe(false);
  });
});
