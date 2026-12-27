// #1025 (PR8f-2, design 57 D-57-33): the cf-shadow Pages preview.
// (1) the #1017 review leftovers in the Function entry: a throw for P is a
//     503, a pointer 404 is "none" only with `no_pointer`, the preview marks;
// (2) the preview bundle and its Pages config (bindings under env.preview only);
// (3) the production fingerprint the workflow compares before/after;
// (4) the workflow's shape, and that no production workflow, config or
//     artifact can pick up the Function or its bindings.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PAGES_PRODUCTION_BRANCH, PAGES_PROJECT_NAME, PUBLIC_ORIGIN } from "@paperpilot/core/site";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import type { FunctionEnv, PagesContextLike } from "../../src/pages-function/entry.js";
import {
  bindingNames,
  droppedFromPreview,
  manifestUrls,
  type PagesProjectLike,
  PREVIEW_ROBOTS_TXT,
  previewDeployProblems,
  previewHeadersFile,
  previewWranglerConfig,
  productionFingerprint,
  productionView,
  SHADOW_PREVIEW,
  shadowPreviewDeployments,
} from "../../src/pages-function/preview.js";
import { buildPreviewDir } from "../../src/pages-function/preview-cli.js";
import { buildRoutesJson } from "../../src/pages-function/routes.js";
import { FUNCTION_LIMITS } from "../../src/pages-function/serve.js";
import { parseJsonc } from "../helpers/jsonc.js";
import { FakeRelease, ORIGIN } from "./fake-release.js";

type Entry = typeof import("../../src/pages-function/entry.js");
type Serve = typeof import("../../src/pages-function/serve.js");

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const WORKFLOWS = join(ROOT, ".github/workflows");
const PREVIEW_WORKFLOW = "cf-shadow-preview.yml";
const LINEAGE = "themes/alpha/lineage.json";
const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");

async function fresh(): Promise<{ entry: Entry; serve: Serve }> {
  vi.resetModules();
  const entry = await import("../../src/pages-function/entry.js");
  const serve = await import("../../src/pages-function/serve.js");
  return { entry, serve };
}

interface Probe {
  env: FunctionEnv;
  nexts: number;
  pointerAnswer: () => Response;
  ctx(path: string): PagesContextLike;
}

function probe(rel: FakeRelease, env: Partial<FunctionEnv> = {}): Probe {
  const p: Probe = {
    nexts: 0,
    pointerAnswer: () =>
      rel.pointer === null
        ? new Response(JSON.stringify({ ok: false, error: "no_pointer" }), { status: 404 })
        : Response.json(rel.pointer),
    env: {
      PP_THEME_FUNCTION: "shadow",
      RELEASES: {
        get: async (key: string) => {
          const text = key.startsWith("objects/sha256/")
            ? rel.objects.get(key.slice("objects/sha256/".length))
            : rel.manifests.get(key);
          if (text === undefined) return null;
          return { text: async () => text, body: new Response(text).body as ReadableStream };
        },
      },
      PUBLISHER_POINTER: { fetch: async () => p.pointerAnswer() },
      ASSETS: { fetch: async () => new Response("assets") },
      ...env,
    },
    ctx: (path: string) => ({
      request: new Request(`${ORIGIN}/${path}`),
      env: p.env,
      next: async () => {
        p.nexts += 1;
        return new Response("static", { headers: { "x-from": "static" } });
      },
    }),
  };
  return p;
}

function headerList(h: Headers): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  h.forEach((v, k) => {
    out.push([k, v]);
  });
  return out;
}

let rel: FakeRelease;
beforeEach(() => {
  rel = new FakeRelease();
  rel.publish({ [LINEAGE]: '{"r2":"alpha"}' });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ------------------------------------------------- (1) entry leftovers

describe("#1025 an unexpected throw while serving: 503 for P, next() outside P", () => {
  it("handle() throws: P and a disguised P are 503 no-store; other paths go to the static files", async () => {
    for (const [path, want] of [
      [LINEAGE, 503],
      ["themes/themes-manifest.json", 503],
      ["lineage-quality-v1.json", 503],
      ["themes/Alpha/lineage.json", 503],
      ["themes/alpha/lineage.json/", 503],
      ["themes/index.txt", "static"],
      ["themes/", "static"],
    ] as const) {
      const { entry, serve } = await fresh();
      vi.spyOn(serve.ThemeDataServer.prototype, "handle").mockRejectedValue(new Error("bug"));
      const p = probe(rel);
      const res = await entry.onRequest(p.ctx(path));
      if (want === 503) {
        expect(res.status, path).toBe(503);
        expect(res.headers.get("cache-control"), path).toBe("no-store");
        expect(res.headers.get("retry-after"), path).toBe("5");
        expect(p.nexts, path).toBe(0);
      } else {
        expect(await res.text(), path).toBe("static");
        expect(p.nexts, path).toBe(1);
      }
    }
  });

  it("an ASSETS binding that throws for a non-GET on P is a 503, never the static copy", async () => {
    const { entry } = await fresh();
    const p = probe(rel, {
      ASSETS: {
        fetch: async () => {
          throw new Error("assets down");
        },
      },
    });
    const res = await entry.onRequest({
      ...p.ctx(LINEAGE),
      request: new Request(`${ORIGIN}/${LINEAGE}`, { method: "POST" }),
    });
    expect(res.status).toBe(503);
    expect(p.nexts).toBe(0);
  });

  it("with serving off, the same throw never happens: pass-through reads nothing", async () => {
    const { entry, serve } = await fresh();
    const spy = vi.spyOn(serve.ThemeDataServer.prototype, "handle");
    const p = probe(rel, { PP_THEME_FUNCTION: "off" });
    expect(await (await entry.onRequest(p.ctx(LINEAGE))).text()).toBe("static");
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("#1025 the pointer read: 404 is 'no pointer' only with the no_pointer body", () => {
  const T0 = Date.UTC(2026, 11, 27, 0, 0, 0);

  async function servedThenPointer(answer: () => Response, after: number): Promise<number> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    const { entry } = await fresh();
    const p = probe(rel);
    expect((await entry.onRequest(p.ctx(LINEAGE))).status).toBe(200);
    p.pointerAnswer = answer;
    vi.setSystemTime(T0 + after);
    return (await entry.onRequest(p.ctx(LINEAGE))).status;
  }

  const noPointer = () =>
    new Response(JSON.stringify({ ok: false, error: "no_pointer" }), { status: 404 });
  const plain404s: Array<[string, () => Response]> = [
    ["the Publisher switched off (plain 404)", () => new Response("Not Found", { status: 404 })],
    ["an empty 404", () => new Response(null, { status: 404 })],
    ["another error", () => Response.json({ ok: false, error: "not_here" }, { status: 404 })],
    ["no_pointer without ok:false", () => Response.json({ error: "no_pointer" }, { status: 404 })],
  ];

  it("no_pointer: the version is dropped at the next refresh (503 for P)", async () => {
    expect(await servedThenPointer(noPointer, FUNCTION_LIMITS.pointerTtlMs + 1)).toBe(503);
  });

  for (const [label, answer] of plain404s) {
    it(`${label}: a failed read — the last good version bridges it, then 503 after maxStale`, async () => {
      expect(await servedThenPointer(answer, FUNCTION_LIMITS.pointerTtlMs + 1)).toBe(200);
      expect(await servedThenPointer(answer, FUNCTION_LIMITS.maxStaleMs + 1)).toBe(503);
    });
  }

  it("before any good read, both kinds are 503 for P (never the static copy)", async () => {
    for (const answer of [noPointer, ...plain404s.map(([, a]) => a)]) {
      const { entry } = await fresh();
      const p = probe(rel);
      p.pointerAnswer = answer;
      const res = await entry.onRequest(p.ctx(LINEAGE));
      expect(res.status).toBe(503);
      expect(p.nexts).toBe(0);
    }
  });
});

describe("#1025 PP_PREVIEW=1 marks the preview's answers (production never sets it)", () => {
  it("P from R2: noindex and the manifest key it was served from; outside P: noindex only", async () => {
    const { entry } = await fresh();
    const p = probe(rel, { PP_PREVIEW: "1" });
    const res = await entry.onRequest(p.ctx(LINEAGE));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"r2":"alpha"}');
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("x-pp-manifest-key")).toBe(rel.pointer?.manifest_key);
    const etag = res.headers.get("etag");
    const notModified = await entry.onRequest({
      ...p.ctx(LINEAGE),
      request: new Request(`${ORIGIN}/${LINEAGE}`, { headers: { "if-none-match": etag ?? "" } }),
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("x-pp-manifest-key")).toBe(rel.pointer?.manifest_key);
    const missing = await entry.onRequest(p.ctx("themes/beta/lineage.json"));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-robots-tag")).toBe("noindex");
    expect(missing.headers.get("x-pp-manifest-key")).toBeNull();
    const outside = await entry.onRequest(p.ctx("themes/index.txt"));
    expect(outside.headers.get("x-robots-tag")).toBe("noindex");
    expect(outside.headers.get("x-pp-manifest-key")).toBeNull();
  });

  it("the inert preview (serving off) still marks noindex; next() answers keep their body", async () => {
    const { entry } = await fresh();
    const p = probe(rel, { PP_PREVIEW: "1", PP_THEME_FUNCTION: "off" });
    const res = await entry.onRequest(p.ctx(LINEAGE));
    expect(await res.text()).toBe("static");
    expect(res.headers.get("x-from")).toBe("static");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("x-pp-manifest-key")).toBeNull();
  });

  it("any other value adds nothing: the answers equal the unmarked ones (PUB-CF-6 parity)", async () => {
    const base = await (async () => {
      const { entry } = await fresh();
      return entry.onRequest(probe(rel).ctx(LINEAGE));
    })();
    for (const v of [undefined, "", "0", "true", "yes", " 1", "1 "]) {
      const { entry } = await fresh();
      const res = await entry.onRequest(probe(rel, { PP_PREVIEW: v }).ctx(LINEAGE));
      expect(headerList(res.headers), String(v)).toEqual(headerList(base.headers));
      expect(res.headers.get("x-robots-tag")).toBeNull();
    }
  });
});

// ------------------------------------------------------ (2) the bundle

describe("#1025 the preview's Pages config: bindings under env.preview only", () => {
  it("shadow: top level inert, no env.production, exactly the two bindings and the shadow var", async () => {
    const { entry } = await fresh();
    const c = previewWranglerConfig("shadow") as Record<string, Record<string, unknown>>;
    expect(Object.keys(c).sort()).toEqual(
      ["compatibility_date", "env", "name", "pages_build_output_dir", "vars"].sort(),
    );
    expect(c.name).toBe(PAGES_PROJECT_NAME);
    expect(c.pages_build_output_dir).toBe("./out");
    expect(entry.functionChannel(c.vars?.PP_THEME_FUNCTION)).toBeNull();
    expect(Object.keys(c.env as object)).toEqual(["preview"]);
    const pv = (c.env as Record<string, Record<string, unknown>>).preview!;
    expect(entry.functionChannel((pv.vars as Record<string, string>).PP_THEME_FUNCTION)).toBe(
      "shadow",
    );
    expect(pv.vars).toEqual({ PP_THEME_FUNCTION: "shadow", PP_PREVIEW: "1" });
    expect(pv.r2_buckets).toEqual([
      { binding: "RELEASES", bucket_name: "paperpilot-pipeline-shadow" },
    ]);
    expect(pv.services).toEqual([
      {
        binding: "PUBLISHER_POINTER",
        service: "paperpilot-themes",
        entrypoint: "PublisherPointer",
      },
    ]);
  });

  it("the bucket is the shadow bucket the production Worker reads, never the prod releases bucket", () => {
    const worker = parseJsonc(readFileSync(join(ROOT, "apps/api/wrangler.jsonc"), "utf-8")) as {
      name: string;
      r2_buckets: Array<{ binding: string; bucket_name: string }>;
    };
    expect(worker.name).toBe(SHADOW_PREVIEW.worker);
    const shadow = worker.r2_buckets.find((b) => b.binding === "RELEASES_BUCKET");
    const prod = worker.r2_buckets.find((b) => b.binding === "PROD_RELEASES_BUCKET");
    expect(SHADOW_PREVIEW.bucket).toBe(shadow?.bucket_name);
    expect(SHADOW_PREVIEW.bucket).not.toBe(prod?.bucket_name);
    // The entrypoint the binding names is the one the production Worker exports.
    expect(readFileSync(join(ROOT, "apps/api/src/index.ts"), "utf-8")).toMatch(
      /export\s*\{[^}]*\bPublisherPointer\b/,
    );
  });

  it("inert (cleanup): no binding at all, serving off, still noindex", async () => {
    const { entry } = await fresh();
    const pv = (previewWranglerConfig("inert").env as Record<string, Record<string, unknown>>)
      .preview!;
    expect(pv.r2_buckets).toEqual([]);
    expect(pv.services).toEqual([]);
    expect(entry.functionChannel((pv.vars as Record<string, string>).PP_THEME_FUNCTION)).toBeNull();
    expect((pv.vars as Record<string, string>).PP_PREVIEW).toBe("1");
    expect(() => previewWranglerConfig("prod" as never)).toThrow();
  });

  it("the names: preview branch is not the production branch; origins and project match the site config", () => {
    expect(SHADOW_PREVIEW.branch).toBe("cf-shadow");
    expect(SHADOW_PREVIEW.branch).not.toBe(PAGES_PRODUCTION_BRANCH);
    expect(SHADOW_PREVIEW.productionBranch).toBe(PAGES_PRODUCTION_BRANCH);
    expect(SHADOW_PREVIEW.project).toBe(PAGES_PROJECT_NAME);
    expect(SHADOW_PREVIEW.productionOrigin).toBe(PUBLIC_ORIGIN);
    expect(SHADOW_PREVIEW.origin).toBe(`https://cf-shadow.${PAGES_PROJECT_NAME}.pages.dev`);
    expect(SHADOW_PREVIEW.origin).not.toBe(PUBLIC_ORIGIN);
  });
});

function listTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[relative(dir, full)] = sha(readFileSync(full));
    }
  };
  walk(dir);
  return out;
}

function fakeSite(): string {
  const site = mkdtempSync(join(tmpdir(), "pp-site-"));
  const files: Record<string, string> = {
    "index.html": "<!doctype html>home",
    _headers: "/*\n  X-Content-Type-Options: nosniff\n",
    "robots.txt": "User-agent: *\nAllow: /\n",
    "themes/index.html": "<!doctype html>themes",
    "themes/index.txt": "rsc",
    "themes/themes-manifest.json": "[]",
    "themes/_quality.json": "{}",
    "themes/alpha/lineage.json": "{}",
    "themes/alpha/feed.xml": "<feed/>",
    "lineage-quality-v1.json": "{}",
    "cvpr-2026/papers.json": "[]",
    "search-index-v2.json": "{}",
  };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(site, rel, ".."), { recursive: true });
    writeFileSync(join(site, rel), body);
  }
  return site;
}

describe("#1025 the preview bundle (built outside the repo, the site left untouched)", () => {
  for (const mode of ["shadow", "inert"] as const) {
    it(`${mode}: P left to the Function, routes from P, noindex, the Function = entry.ts, the config`, () => {
      const site = fakeSite();
      const before = listTree(site);
      const work = `${mkdtempSync(join(tmpdir(), "pp-prev-"))}/cf-shadow`;
      const dropped = buildPreviewDir(site, work, mode);
      expect(dropped).toBe(5);
      // The built site (what production deploys and uploads) is byte-identical.
      expect(listTree(site)).toEqual(before);
      const outDir = `${work}/out`;
      const got = listTree(outDir);
      for (const rel of Object.keys(before)) {
        expect(rel in got, rel).toBe(!droppedFromPreview(rel));
      }
      expect(Object.keys(before).filter(droppedFromPreview).length).toBe(dropped);
      expect(existsSync(`${outDir}/themes/alpha/lineage.json`)).toBe(false);
      expect(existsSync(`${outDir}/themes/index.html`)).toBe(true);
      expect(JSON.parse(readFileSync(`${outDir}/_routes.json`, "utf-8"))).toEqual(
        buildRoutesJson("shadow"),
      );
      expect(readFileSync(`${outDir}/_headers`, "utf-8")).toBe(
        previewHeadersFile("/*\n  X-Content-Type-Options: nosniff\n"),
      );
      expect(readFileSync(`${outDir}/_headers`, "utf-8")).toMatch(
        /\/\*\n {2}X-Robots-Tag: noindex\n$/,
      );
      expect(readFileSync(`${outDir}/robots.txt`, "utf-8")).toBe(PREVIEW_ROBOTS_TXT);
      const fn = readFileSync(`${work}/functions/[[path]].ts`, "utf-8");
      const target = /export \{ onRequest \} from "([^"]+)";/.exec(fn)?.[1];
      expect(target).toBe(join(ROOT, "apps/api/src/pages-function/entry.ts"));
      expect(existsSync(target ?? "")).toBe(true);
      expect(JSON.parse(readFileSync(`${work}/wrangler.json`, "utf-8"))).toEqual(
        previewWranglerConfig(mode),
      );
      expect(readdirSync(work).sort()).toEqual(["functions", "out", "wrangler.json"]);
    });
  }

  it("refuses a work dir inside the site, an existing work dir, and a dir without P files", () => {
    const site = fakeSite();
    expect(() => buildPreviewDir(site, `${site}/preview`, "shadow")).toThrow(/overlap/);
    expect(() => buildPreviewDir(site, site, "shadow")).toThrow(/overlap/);
    const existing = mkdtempSync(join(tmpdir(), "pp-prev-"));
    expect(() => buildPreviewDir(site, existing, "shadow")).toThrow(/exist/);
    const bare = mkdtempSync(join(tmpdir(), "pp-bare-"));
    writeFileSync(join(bare, "index.html"), "x");
    writeFileSync(join(bare, "_headers"), "/*\n");
    expect(() => buildPreviewDir(bare, `${bare}-work`, "shadow")).toThrow(/no P file/);
  });
});

// -------------------------------------------- (3) production fingerprint

function project(over: Partial<PagesProjectLike> = {}): PagesProjectLike {
  return {
    name: "paperpilot",
    subdomain: "paperpilot.pages.dev",
    domains: ["paperpilot.pages.dev"],
    production_branch: "production",
    build_config: { build_command: "", destination_dir: "" },
    production_script_name: "pages-worker--1-production",
    canonical_deployment: { id: "11111111-1111-1111-1111-111111111111" },
    deployment_configs: {
      production: {
        compatibility_date: "2026-10-04",
        compatibility_flags: [],
        fail_open: true,
        usage_model: "standard",
        env_vars: null,
      },
      preview: { compatibility_date: "2026-10-04", fail_open: true, env_vars: null },
    },
    ...over,
  };
}

describe("#1025 the production fingerprint (compared before/after every run)", () => {
  it("a preview-only change leaves it unchanged", () => {
    const a = project();
    const b = project({
      deployment_configs: {
        production: a.deployment_configs?.production,
        preview: {
          r2_buckets: { RELEASES: { name: "paperpilot-pipeline-shadow" } },
          services: {
            PUBLISHER_POINTER: { service: "paperpilot-themes", entrypoint: "PublisherPointer" },
          },
          env_vars: { PP_THEME_FUNCTION: { type: "plain_text", value: "shadow" } },
          wrangler_config_hash: "abc",
        },
      },
    });
    Object.assign(b, {
      latest_deployment: { id: "x" },
      uses_functions: true,
      preview_script_name: "p",
    });
    expect(productionFingerprint(b)).toBe(productionFingerprint(a));
  });

  it("any production change moves it", () => {
    const base = productionFingerprint(project());
    const prod = project().deployment_configs!.production as Record<string, unknown>;
    const variants: Array<[string, PagesProjectLike]> = [
      ["production branch", project({ production_branch: "cf-shadow" })],
      ["a new production deployment", project({ canonical_deployment: { id: "2" } })],
      ["a production script", project({ production_script_name: "other" })],
      ["a Git source", project({ source: { type: "github" } })],
      ["a domain", project({ domains: ["paperpilot.pages.dev", "x.example"] })],
      ...(
        [
          ["a production R2 binding", { r2_buckets: { RELEASES: { name: "b" } } }],
          ["a production service binding", { services: { S: { service: "paperpilot-themes" } } }],
          [
            "a production var",
            { env_vars: { PP_THEME_FUNCTION: { type: "plain_text", value: "shadow" } } },
          ],
          ["a production secret", { env_vars: { K: { type: "secret_text", value: "" } } }],
          ["the compatibility date", { compatibility_date: "2026-12-27" }],
          ["the wrangler config hash", { wrangler_config_hash: "abc" }],
        ] as const
      ).map(
        ([label, extra]) =>
          [
            label,
            project({ deployment_configs: { production: { ...prod, ...extra }, preview: {} } }),
          ] as [string, PagesProjectLike],
      ),
    ];
    for (const [label, p] of variants) expect(productionFingerprint(p), label).not.toBe(base);
    // A plain var's value counts (as its sha256 only).
    const v = (value: string) =>
      project({
        deployment_configs: {
          production: { ...prod, env_vars: { A: { type: "plain_text", value } } },
        },
      });
    expect(productionFingerprint(v("1"))).not.toBe(productionFingerprint(v("2")));
  });

  it("values never appear: secrets not at all, plain values only as sha256", () => {
    const p = project({
      deployment_configs: {
        production: {
          env_vars: {
            SECRET_NAME: { type: "secret_text", value: "TOP-SECRET-VALUE" },
            PLAIN_NAME: { type: "plain_text", value: "PLAIN-VALUE" },
          },
        },
      },
    });
    const text = JSON.stringify(productionView(p));
    expect(text).not.toContain("TOP-SECRET-VALUE");
    expect(text).not.toContain("PLAIN-VALUE");
    expect(text).toContain("SECRET_NAME");
    expect(text).toContain(sha("PLAIN-VALUE"));
    expect(bindingNames(p.deployment_configs?.production)).toEqual({
      env_vars: ["PLAIN_NAME", "SECRET_NAME"],
    });
  });

  it("refuses the deploy unless production is the expected branch and the project has no Git source", () => {
    expect(previewDeployProblems(project())).toEqual([]);
    expect(previewDeployProblems(project({ production_branch: "cf-shadow" }))).toEqual(
      expect.arrayContaining(["production_branch_unexpected", "preview_branch_is_production"]),
    );
    expect(previewDeployProblems(project({ production_branch: "main" }))).toContain(
      "production_branch_unexpected",
    );
    expect(previewDeployProblems(project({ source: { type: "github" } }))).toContain(
      "project_has_git_source",
    );
    expect(previewDeployProblems(project({ name: "other" }))).toContain("project_name_mismatch");
    expect(previewDeployProblems(project({ deployment_configs: {} }))).toContain(
      "production_config_missing",
    );
  });

  it("stop/cleanup select only cf-shadow preview deployments, never production", () => {
    const d = (id: unknown, environment: string, branch: unknown) => ({
      id,
      environment,
      deployment_trigger: { metadata: { branch } },
    });
    const canonical = "c".repeat(8);
    expect(
      shadowPreviewDeployments(
        [
          d("a", "preview", "cf-shadow"),
          d("b", "production", "cf-shadow"),
          d("c", "preview", "production"),
          d("e", "preview", "pr-12"),
          d(canonical, "preview", "cf-shadow"),
          d(7, "preview", "cf-shadow"),
          { id: "f", environment: "preview" },
          d("g", "preview", "cf-shadow"),
        ],
        canonical,
      ),
    ).toEqual(["a", "g"]);
  });

  it("the R2 manifest gives the URL and sha256 of every file; out-of-P or prod manifests are refused", () => {
    const h = "a".repeat(64);
    const m = (channel: string, files: Record<string, unknown>) =>
      JSON.stringify({ schema: "paperpilot-release-v1", channel, files });
    const prefix = ["data", "published", ""].join("/");
    expect(
      manifestUrls(m("shadow", { [`${prefix}themes/alpha/lineage.json`]: { sha256: h } })),
    ).toEqual([{ url: "/themes/alpha/lineage.json", sha256: h }]);
    expect(() => manifestUrls(m("prod", {}))).toThrow(/shadow/);
    expect(() =>
      manifestUrls(m("shadow", { [`${prefix}conferences.json`]: { sha256: h } })),
    ).toThrow();
    expect(() =>
      manifestUrls(m("shadow", { [`${prefix}themes/a/x.json`]: { sha256: "x" } })),
    ).toThrow();
  });
});

// ------------------------------------- (4) workflow and production paths

// biome-ignore lint/suspicious/noExplicitAny: parsed YAML.
const wf = (name: string): any => parse(readFileSync(join(WORKFLOWS, name), "utf-8"));
const allWorkflows = () => readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));

describe("#1025 cf-shadow-preview.yml", () => {
  const doc = wf(PREVIEW_WORKFLOW);
  const job = doc.jobs.preview;
  // biome-ignore lint/suspicious/noExplicitAny: parsed YAML.
  const steps: any[] = job.steps;
  const idx = (re: RegExp) => steps.findIndex((s) => re.test(String(s.run ?? "")));

  it("manual dispatch from develop only, with a confirm word; the production Pages environment and queue", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(doc.on.workflow_dispatch.inputs).sort()).toEqual([
      "action",
      "allow_shadow_only_themes",
      "confirm",
    ]);
    expect(doc.on.workflow_dispatch.inputs.action.options).toEqual(["deploy", "stop", "cleanup"]);
    expect(doc.permissions).toEqual({});
    expect(Object.keys(doc.jobs)).toEqual(["preview"]);
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job.if).toContain("github.ref == 'refs/heads/develop'");
    expect(job.if).toContain("inputs.confirm == 'cf-shadow'");
    expect(job.environment).toEqual({ name: "cloudflare-pages-deploy" });
    expect(doc.concurrency).toEqual({
      group: "paperpilot-pages-production",
      "cancel-in-progress": false,
      queue: "max",
    });
    expect(job.env.PREVIEW_BRANCH).toBe(SHADOW_PREVIEW.branch);
    expect(job.env.PREVIEW_ORIGIN).toBe(SHADOW_PREVIEW.origin);
    expect(job.env.PRODUCTION_ORIGIN).toBe(PUBLIC_ORIGIN);
    expect(job.env.CF_PAGES_PROJECT).toBe(PAGES_PROJECT_NAME);
    expect(job.env.PREVIEW_CLI).toBe("apps/api/src/pages-function/preview-cli.ts");
    for (const s of steps) expect(String(s.run ?? "")).not.toContain("${{");
  });

  it("exactly one deploy: the preview branch, from the bundle outside the repo, never the production branch", () => {
    const deploys = steps.filter((s) => /wrangler["']?\s+pages\s+deploy/.test(String(s.run ?? "")));
    expect(deploys.length).toBe(1);
    const d = deploys[0];
    expect(d["working-directory"]).toBe("${{ runner.temp }}/cf-shadow");
    expect(d.run).toContain('--branch="$PREVIEW_BRANCH"');
    expect(d.run).toContain('test "$PREVIEW_BRANCH" = cf-shadow');
    expect(d.run).toContain("pages deploy ./out");
    expect(d.run).not.toMatch(/CF_PAGES_PRODUCTION_BRANCH|production|pnpm --filter/);
    expect(d.if).toBe("env.PREVIEW_ACTION != 'stop'");
    const bundle = steps[idx(/preview-cli\.ts"? bundle|"\$PREVIEW_CLI" bundle/)];
    expect(bundle.run).toContain('"$RUNNER_TEMP/cf-shadow"');
    expect(steps.indexOf(bundle)).toBeLessThan(steps.indexOf(d));
  });

  it("reads production before (refusing a bad project) and compares after on every exit path", () => {
    const before = steps.findIndex((s) => s.id === "before");
    expect(before).toBeGreaterThanOrEqual(0);
    expect(steps[before].run).toContain("project-snapshot");
    expect(steps[before].run).toContain("--require-deployable");
    expect(steps[before].run).toContain('site-snapshot "$PRODUCTION_ORIGIN"');
    const deploy = idx(/wrangler["']?\s+pages\s+deploy/);
    const del = idx(/delete-shadow-deployments/);
    expect(before).toBeLessThan(deploy);
    expect(before).toBeLessThan(del);
    const after = steps.length - 1;
    expect(steps[after].if).toBe("always() && steps.before.outcome == 'success'");
    for (const cmd of ["project-snapshot", "site-snapshot", "project-compare", "site-compare"]) {
      expect(steps[after].run).toContain(cmd);
    }
    expect(steps[after].run).toContain('exit "$status"');
    // deploy: smoke + the preview settings carry the bindings; cleanup: they are gone.
    expect(steps[idx(/ smoke /)]?.if).toBe("env.PREVIEW_ACTION == 'deploy'");
    expect(steps[idx(/--expect-preview shadow/)]?.if).toBe("env.PREVIEW_ACTION == 'deploy'");
    expect(steps[idx(/--expect-preview none/)]?.if).toBe("env.PREVIEW_ACTION == 'cleanup'");
    expect(idx(/--expect-preview none/)).toBeLessThan(del);
  });

  it("calls no workflow itself (it holds the production group, so a call into pages-release would deadlock)", () => {
    const text = readFileSync(join(WORKFLOWS, PREVIEW_WORKFLOW), "utf-8");
    expect(text).not.toMatch(/\.github\/workflows\/|gh workflow run/);
    expect(job.uses).toBeUndefined();
  });

  it("no other workflow calls, dispatches or needs it", () => {
    for (const f of allWorkflows()) {
      if (f === PREVIEW_WORKFLOW) continue;
      expect(readFileSync(join(WORKFLOWS, f), "utf-8"), f).not.toContain("cf-shadow-preview");
    }
  });
});

describe("#1025 production cannot pick up the Function, its config or its bindings", () => {
  it("every other Pages deploy targets the production branch (so no other preview gets the preview bindings)", () => {
    let n = 0;
    for (const f of allWorkflows()) {
      if (f === PREVIEW_WORKFLOW) continue;
      const doc = wf(f);
      for (const job of Object.values(doc.jobs ?? {}) as Array<{
        steps?: Array<{ run?: string }>;
      }>) {
        for (const s of job.steps ?? []) {
          if (!/wrangler["']?\s+pages\s+deploy/.test(s.run ?? "")) continue;
          n += 1;
          expect(s.run, f).toContain('--branch="$CF_PAGES_PRODUCTION_BRANCH"');
          expect(s.run, f).toMatch(/pnpm --filter @paperpilot\/api exec wrangler pages deploy/);
          expect(doc.env?.CF_PAGES_PRODUCTION_BRANCH, f).toBe(PAGES_PRODUCTION_BRANCH);
        }
      }
    }
    expect(n).toBeGreaterThanOrEqual(2);
  });

  it("no production workflow names the preview's CLI, branch, Function setting or bindings", () => {
    const words = [
      "preview-cli",
      "cf-shadow.",
      "--branch=cf-shadow",
      "PP_PREVIEW",
      "PUBLISHER_POINTER",
      "pages-function",
    ];
    for (const f of allWorkflows()) {
      if (f === PREVIEW_WORKFLOW) continue;
      const text = readFileSync(join(WORKFLOWS, f), "utf-8");
      for (const w of words) expect(text.includes(w), `${f}: ${w}`).toBe(false);
      if (f !== "tests.yml") {
        expect(text.includes("PP_THEME_FUNCTION"), f).toBe(false);
      }
    }
  });

  it("tests.yml checks the production Worker bundle with a dry run (no Function code in it)", () => {
    const doc = wf("tests.yml");
    // biome-ignore lint/suspicious/noExplicitAny: parsed YAML.
    const step = (doc.jobs.test.steps as any[]).find((s) =>
      /deploy --dry-run/.test(String(s.run ?? "")),
    );
    expect(step).toBeDefined();
    expect(step.run).toContain(
      "pnpm --filter @paperpilot/api exec wrangler deploy --dry-run --outdir",
    );
    expect(step.run).toContain("grep -q 'PublisherPointer'");
    for (const m of ["ThemeDataServer", "PP_THEME_FUNCTION", "x-pp-manifest-key"]) {
      expect(step.run).toContain(m);
    }
    expect(JSON.stringify(step)).not.toContain("CLOUDFLARE_");
    // PP_THEME_FUNCTION appears in tests.yml only inside that step.
    const others = (doc.jobs.test.steps as Array<{ run?: string }>).filter((s) => s !== step);
    for (const s of others) expect(String(s.run ?? "")).not.toContain("PP_THEME_FUNCTION");
  });

  it("nothing the production Worker or the web build loads imports the preview or the Function", () => {
    const srcDir = join(ROOT, "apps/api/src");
    const offenders: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, e.name);
        if (e.isDirectory()) {
          if (e.name !== "pages-function") walk(full);
        } else if (/\.ts$/.test(e.name)) {
          const text = readFileSync(full, "utf-8");
          if (/from\s+["'][^"']*pages-function\//.test(text)) offenders.push(relative(ROOT, full));
        }
      }
    };
    walk(srcDir);
    expect(offenders).toEqual([]);
    const webPkg = JSON.parse(readFileSync(join(ROOT, "apps/web/package.json"), "utf-8")) as {
      scripts: Record<string, string>;
    };
    expect(JSON.stringify(webPkg.scripts)).not.toMatch(/pages-function|preview-cli|cf-shadow/);
    for (const f of readdirSync(join(ROOT, "apps/web/scripts"))) {
      const text = readFileSync(join(ROOT, "apps/web/scripts", f), "utf-8");
      expect(text, f).not.toMatch(/pages-function|preview-cli|X-Robots-Tag/i);
    }
  });

  it("the preview's Pages config is generated at run time only: no tracked Pages config anywhere", () => {
    const tracked = readdirSync(join(ROOT, "apps/api")).filter((f) => /^wrangler/.test(f));
    for (const f of tracked) {
      expect(readFileSync(join(ROOT, "apps/api", f), "utf-8"), f).not.toMatch(
        /pages_build_output_dir/,
      );
    }
    expect(existsSync(join(ROOT, "apps/api/src/pages-function/wrangler.json"))).toBe(false);
  });
});
