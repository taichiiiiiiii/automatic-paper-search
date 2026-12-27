// #1025 follow-up (live run 2026-12-27): the preview checks found by the first live run.
// (1) weak ETag W/"<sha256>" for compressed answers; (2) the one expected production
// difference (build_config.destination_dir "" -> "out") and the explicit deploy directory;
// (3) the theme slug comparison; (4) the manifest key is read together with the answer.
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import type { FunctionEnv, PagesContextLike } from "../../src/pages-function/entry.js";
import {
  etagIsSha256,
  expectedFirstConfigDeploy,
  type PagesProjectLike,
  PREVIEW_ROBOTS_TXT,
  productionFingerprint,
  productionView,
  themeSlugDiff,
} from "../../src/pages-function/preview.js";
import { projectCompare, smoke, themeDiff, verify } from "../../src/pages-function/preview-cli.js";
import { ThemeDataServer } from "../../src/pages-function/serve.js";
import { FakeRelease, ORIGIN } from "./fake-release.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const WORKFLOWS = join(ROOT, ".github/workflows");
const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const MKEY = "releases/shadow/20261226T173412Z-v-20261226T173410Z-45ca19.json";

class Exit extends Error {}
let logs: string[];
let errors: string[];
beforeEach(() => {
  logs = [];
  errors = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    logs.push(a.join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    errors.push(a.join(" "));
  });
  vi.spyOn(process, "exit").mockImplementation((() => {
    throw new Exit("exit");
  }) as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ------------------------------------------------------------ (1) weak ETag

describe("#1025 etagIsSha256: the strong and the weak form of the sha256, nothing else", () => {
  const h = sha("body");
  it('accepts "<sha>" and W/"<sha>"', () => {
    expect(etagIsSha256(`"${h}"`, h)).toBe(true);
    expect(etagIsSha256(`W/"${h}"`, h)).toBe(true);
  });
  it("refuses another hash, a missing, unquoted, lower-case-w, padded or listed value", () => {
    for (const bad of [
      `"${sha("other")}"`,
      `W/"${sha("other")}"`,
      "",
      null,
      undefined,
      h,
      `w/"${h}"`,
      `W/${h}`,
      ` "${h}"`,
      `"${h}", "${h}"`,
      `W/W/"${h}"`,
    ]) {
      expect(etagIsSha256(bad, h), String(bad)).toBe(false);
    }
  });
});

function stubFetch(
  answers: (path: string) => { body: string; headers?: Record<string, string>; status?: number },
): void {
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const a = answers(url.pathname);
    return new Response(a.body, { status: a.status ?? 200, headers: a.headers ?? {} });
  });
}

describe("#1025 smoke: a compressed (weak ETag) P answer passes; a wrong sha256 or no noindex fails", () => {
  const P_BODY = '{"themes":[]}';
  const run = (etag: string, extra: Record<string, string> = {}) => {
    stubFetch((path) => {
      if (path === "/robots.txt") return { body: PREVIEW_ROBOTS_TXT };
      if (path === "/themes/themes-manifest.json") {
        return {
          body: P_BODY,
          headers: { etag, "x-pp-manifest-key": MKEY, "x-robots-tag": "noindex", ...extra },
        };
      }
      return { body: "page", headers: { "x-robots-tag": "noindex" } };
    });
    return smoke("https://cf-shadow.example.test");
  };

  it("strong ETag", async () => {
    await run(`"${sha(P_BODY)}"`);
    expect(logs.join("\n")).toContain(`P is served from R2: ${MKEY}`);
  });
  it('weak ETag W/"<sha256>"', async () => {
    await run(`W/"${sha(P_BODY)}"`);
    expect(logs.join("\n")).toContain(`P is served from R2: ${MKEY}`);
  });
  it("the sha256 of the decoded body is still required (weak or strong)", async () => {
    await expect(run(`W/"${sha("not the body")}"`)).rejects.toBeInstanceOf(Exit);
    await expect(run(`"${sha("not the body")}"`)).rejects.toBeInstanceOf(Exit);
    expect(errors.join("\n")).toContain("ETag");
  });
  it("noindex is still required with a weak ETag", async () => {
    await expect(run(`W/"${sha(P_BODY)}"`, { "x-robots-tag": "all" })).rejects.toBeInstanceOf(Exit);
    expect(errors.join("\n")).toContain("not noindex");
  });
});

describe("#1025 verify: weak ETags pass; sha256, manifest key and noindex still decide", () => {
  const BODY = '{"r2":"alpha"}';
  const manifestFile = () => {
    const f = join(mkdtempSync(join(tmpdir(), "v1025-")), "m.json");
    writeFileSync(
      f,
      JSON.stringify({
        schema: "paperpilot-release-v1",
        channel: "shadow",
        files: {
          [`${["data", "published", ""].join("/")}themes/alpha/lineage.json`]: {
            sha256: sha(BODY),
          },
        },
      }),
    );
    return f;
  };
  const answer = (o: { etag?: string; body?: string; noindex?: boolean; key?: string }) =>
    stubFetch(() => ({
      body: o.body ?? BODY,
      headers: {
        etag: o.etag ?? `"${sha(BODY)}"`,
        "x-pp-manifest-key": o.key ?? MKEY,
        ...(o.noindex === false ? {} : { "x-robots-tag": "noindex" }),
      },
    }));

  it("strong and weak both pass", async () => {
    for (const etag of [`"${sha(BODY)}"`, `W/"${sha(BODY)}"`]) {
      answer({ etag });
      await verify("https://cf-shadow.example.test", manifestFile());
    }
    expect(logs.join("\n")).toContain("match the R2 manifest sha256 byte for byte");
  });
  it("fails: another hash in the ETag, a body that is not the manifest's, no noindex, no key", async () => {
    for (const o of [
      { etag: `W/"${sha("x")}"` },
      { etag: `"${sha("x")}"` },
      { body: "tampered", etag: `W/"${sha("tampered")}"` },
      { noindex: false, etag: `W/"${sha(BODY)}"` },
      { key: "", etag: `W/"${sha(BODY)}"` },
    ]) {
      answer(o);
      await expect(
        verify("https://cf-shadow.example.test", manifestFile()),
        JSON.stringify(o),
      ).rejects.toBeInstanceOf(Exit);
    }
  });
});

// ------------------------------------------- (2) production comparison

function project(over: Partial<PagesProjectLike> & Record<string, unknown> = {}): PagesProjectLike {
  return {
    name: "paperpilot",
    subdomain: "paperpilot.pages.dev",
    domains: ["paperpilot.pages.dev"],
    production_branch: "production",
    source: null,
    build_config: {
      build_command: "",
      destination_dir: "",
      root_dir: "",
      web_analytics_tag: null,
      web_analytics_token: null,
    },
    production_script_name: "pages-worker--1-production",
    canonical_deployment: { id: "dep-1" },
    deployment_configs: {
      production: {
        compatibility_date: "2026-10-04",
        env_vars: { A: { type: "plain_text", value: "x" } },
      },
      preview: {},
    },
    ...over,
  };
}
const withBuild = (b: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  project({ build_config: { ...(project().build_config as object), ...b }, ...over });

function snapFile(p: PagesProjectLike): string {
  const f = join(mkdtempSync(join(tmpdir(), "c1025-")), "s.json");
  writeFileSync(
    f,
    JSON.stringify({ fingerprint: productionFingerprint(p), view: productionView(p) }),
  );
  return f;
}
const compare = (a: PagesProjectLike, b: PagesProjectLike) =>
  projectCompare(snapFile(a), snapFile(b));

describe('#1025 production comparison: only destination_dir "" -> "out" is expected', () => {
  it("that exact transition passes and is printed as expected", () => {
    compare(project(), withBuild({ destination_dir: "out" }));
    expect(logs.join("\n")).toMatch(/one expected change only.*destination_dir/);
  });
  it("a missing or null destination_dir before counts as empty", () => {
    const noKey = project({ build_config: { build_command: "" } });
    compare(noKey, project({ build_config: { build_command: "", destination_dir: "out" } }));
    compare(withBuild({ destination_dir: null }), withBuild({ destination_dir: "out" }));
    expect(logs.filter((l) => l.includes("one expected change only")).length).toBe(2);
  });
  it("unchanged stays the plain pass (the second and later deploys)", () => {
    compare(withBuild({ destination_dir: "out" }), withBuild({ destination_dir: "out" }));
    expect(logs.join("\n")).toContain("production settings unchanged");
  });
  it("every other difference fails, alone or together with the expected one", () => {
    const cases: Array<[string, PagesProjectLike, PagesProjectLike]> = [
      ["other destination", project(), withBuild({ destination_dir: "dist" })],
      [
        "from non-empty",
        withBuild({ destination_dir: "old" }),
        withBuild({ destination_dir: "out" }),
      ],
      ["out back to empty", withBuild({ destination_dir: "out" }), project()],
      [
        "build_command too",
        project(),
        withBuild({ destination_dir: "out", build_command: "make" }),
      ],
      ["root_dir only", project(), withBuild({ root_dir: "apps" })],
      ["extra build_config key", project(), withBuild({ destination_dir: "out", extra: 1 })],
      [
        "production branch too",
        project(),
        withBuild({ destination_dir: "out" }, { production_branch: "main" }),
      ],
      [
        "canonical deployment too",
        project(),
        withBuild({ destination_dir: "out" }, { canonical_deployment: { id: "dep-2" } }),
      ],
      [
        "source too",
        project(),
        withBuild({ destination_dir: "out" }, { source: { type: "github" } }),
      ],
      [
        "production config too",
        project(),
        withBuild(
          { destination_dir: "out" },
          {
            deployment_configs: {
              production: {
                compatibility_date: "2026-10-04",
                env_vars: {},
                r2_buckets: { RELEASES: { name: "x" } },
              },
              preview: {},
            },
          },
        ),
      ],
      ["build_config gone", project(), project({ build_config: null })],
    ];
    for (const [label, a, b] of cases) {
      expect(() => compare(a, b), label).toThrow(Exit);
      expect(errors.join("\n"), label).toContain("PRODUCTION Pages settings changed");
    }
  });
  it("expectedFirstConfigDeploy is null when nothing differs or a non-object build_config", () => {
    const v = productionView(project());
    expect(expectedFirstConfigDeploy(v, v)).toBeNull();
    expect(
      expectedFirstConfigDeploy(
        { build_config: null },
        { build_config: { destination_dir: "out" } },
      ),
    ).toBeNull();
  });
});

describe("#1025 every production `pages deploy` passes an explicit directory", () => {
  // biome-ignore lint/suspicious/noExplicitAny: parsed YAML.
  const wf = (name: string): any => parse(readFileSync(join(WORKFLOWS, name), "utf-8"));
  it("a positional directory right after `pages deploy` (build_config.destination_dir is never relied on)", () => {
    let n = 0;
    for (const f of readdirSync(WORKFLOWS).filter((x) => /\.ya?ml$/.test(x))) {
      const doc = wf(f);
      for (const job of Object.values(doc.jobs ?? {}) as Array<{
        steps?: Array<{ run?: string }>;
      }>) {
        for (const s of job.steps ?? []) {
          const run = s.run ?? "";
          if (!/wrangler["']?\s+pages\s+deploy/.test(run)) continue;
          n += 1;
          const m = /pages\s+deploy\s+(\S+)/.exec(run);
          expect(m, f).not.toBeNull();
          expect(m?.[1], f).not.toMatch(/^-/);
          expect(m?.[1], f).toMatch(
            /^"?(\$GITHUB_WORKSPACE\/apps\/web\/out|\$ARTIFACT_DIR|\.\/out)"?$/,
          );
        }
      }
    }
    expect(n).toBeGreaterThanOrEqual(3);
  });
});

// ------------------------------------------------------ (3) theme slugs

describe("#1025 theme slugs only in the shadow manifest / only in production", () => {
  const list = (...slugs: string[]) => JSON.stringify(slugs.map((slug) => ({ slug })));
  it("themeSlugDiff", () => {
    expect(themeSlugDiff(list("a", "b", "c"), list("b", "c", "d"))).toEqual({
      shadowOnly: ["a"],
      productionOnly: ["d"],
    });
    expect(themeSlugDiff(list("a"), list("a"))).toEqual({ shadowOnly: [], productionOnly: [] });
    expect(() => themeSlugDiff("{}", list("a"))).toThrow(/array/);
    expect(() => themeSlugDiff(list("a"), JSON.stringify([{ slug: "../x" }]))).toThrow(/slug/);
  });

  const serve = (shadow: string, prod: string, key: string | null = MKEY, shadowStatus = 200) =>
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const u = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const preview = u.host.startsWith("cf-shadow");
      return new Response(preview ? shadow : prod, {
        status: preview ? shadowStatus : 200,
        headers: preview && key !== null ? { "x-pp-manifest-key": key } : {},
      });
    });
  const go = (allow = false) =>
    themeDiff("https://cf-shadow.example.test", "https://prod.example.test", allow);

  it("prints both sides; production-only slugs do not fail", async () => {
    serve(list("a"), list("a", "z"));
    await go();
    expect(logs.join("\n")).toContain("only in production (1): z");
    expect(logs.join("\n")).toContain("only in the shadow manifest (0)");
  });
  it("shadow-only slugs fail unless the input allows them", async () => {
    serve(list("a", "new-one"), list("a"));
    await expect(go()).rejects.toBeInstanceOf(Exit);
    expect(logs.join("\n")).toContain("only in the shadow manifest (1): new-one");
    expect(errors.join("\n")).toContain("allow_shadow_only_themes");
    await go(true);
    expect(logs.join("\n")).toContain("allowed by the dispatch input");
  });
  it("an answer that did not come from R2 (no manifest key, 404) fails even when allowed", async () => {
    serve(list("a"), list("a"), null);
    await expect(go(true)).rejects.toBeInstanceOf(Exit);
    serve(list("a"), list("a"), MKEY, 404);
    await expect(go(true)).rejects.toBeInstanceOf(Exit);
  });
});

describe("#1025 cf-shadow-preview.yml: the slug check runs after the deploy, behind an explicit input", () => {
  const doc = parse(readFileSync(join(WORKFLOWS, "cf-shadow-preview.yml"), "utf-8"));
  // biome-ignore lint/suspicious/noExplicitAny: parsed YAML.
  const steps: any[] = doc.jobs.preview.steps;
  const at = (re: RegExp) => steps.findIndex((s) => re.test(String(s.run ?? "")));
  it("input defaults to false; the step is deploy-only, after the deploy and the smoke", () => {
    const input = doc.on.workflow_dispatch.inputs.allow_shadow_only_themes;
    expect(input.type).toBe("boolean");
    expect(input.default).toBe(false);
    const i = at(/ theme-diff /);
    expect(i).toBeGreaterThan(at(/wrangler["']?\s+pages\s+deploy/));
    expect(i).toBeGreaterThan(at(/ smoke /));
    expect(steps[i].if).toBe("env.PREVIEW_ACTION == 'deploy'");
    expect(steps[i].env.ALLOW_SHADOW_ONLY).toBe("${{ inputs.allow_shadow_only_themes }}");
    expect(steps[i].run).toContain('"$PREVIEW_ORIGIN" "$PRODUCTION_ORIGIN"');
    expect(steps[i].run).toContain('[ "$ALLOW_SHADOW_ONLY" = "true" ]');
    expect(steps[i]["continue-on-error"]).toBeUndefined();
  });
});

// ------------------------------- (4) the manifest key is read with the answer

describe("#1025 the manifest key comes from the version that produced the answer", () => {
  it("handle() marks the answer's own key; 404 and non-P leave it null", async () => {
    const rel = new FakeRelease();
    rel.publish({ "themes/alpha/lineage.json": "{}" });
    const s = rel.server();
    const m = { manifestKey: null as string | null };
    const url = `${ORIGIN}/themes/alpha/lineage.json`;
    expect((await s.handle(new Request(url), m)).status).toBe(200);
    expect(m.manifestKey).toBe(rel.pointer?.manifest_key);
    const head = { manifestKey: null as string | null };
    await s.handle(new Request(url, { method: "HEAD" }), head);
    expect(head.manifestKey).toBe(rel.pointer?.manifest_key);
    const nm = { manifestKey: null as string | null };
    const r = await s.handle(
      new Request(url, { headers: { "if-none-match": `"${sha("{}")}"` } }),
      nm,
    );
    expect(r.status).toBe(304);
    expect(nm.manifestKey).toBe(rel.pointer?.manifest_key);
    const miss = { manifestKey: null as string | null };
    expect((await s.handle(new Request(`${ORIGIN}/themes/beta/lineage.json`), miss)).status).toBe(
      404,
    );
    expect(miss.manifestKey).toBeNull();
    const out = { manifestKey: null as string | null };
    await s.handle(new Request(`${ORIGIN}/themes/index.txt`), out);
    expect(out.manifestKey).toBeNull();
    expect("servingManifestKey" in s).toBe(false);
    expect(s).toBeInstanceOf(ThemeDataServer);
  });

  it("a pointer switch while the object is being read does not relabel the answer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 27, 0, 0, 0));
    vi.resetModules();
    const entry = await import("../../src/pages-function/entry.js");
    const rel = new FakeRelease();
    const v1 = rel.publish({ "themes/alpha/lineage.json": '{"v":1}' });
    const oldSha = sha('{"v":1}');
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let gated = false;
    const env = {
      PP_THEME_FUNCTION: "shadow",
      PP_PREVIEW: "1",
      RELEASES: {
        get: async (key: string) => {
          if (key === `objects/sha256/${oldSha}` && !gated) {
            gated = true;
            await gate;
          }
          const text = key.startsWith("objects/sha256/")
            ? rel.objects.get(key.slice("objects/sha256/".length))
            : rel.manifests.get(key);
          if (text === undefined) return null;
          return { text: async () => text, body: new Response(text).body as ReadableStream };
        },
      },
      PUBLISHER_POINTER: { fetch: async () => Response.json(rel.pointer) },
      ASSETS: { fetch: async () => new Response("assets") },
    } as unknown as FunctionEnv;
    const ctx = (): PagesContextLike => ({
      request: new Request(`${ORIGIN}/themes/alpha/lineage.json`),
      env,
      next: async () => new Response("static"),
    });

    const a = entry.onRequest(ctx());
    await vi.waitFor(() => expect(gated).toBe(true));
    const v2 = rel.publish({ "themes/alpha/lineage.json": '{"v":2}' });
    vi.setSystemTime(Date.UTC(2026, 11, 27, 0, 0, 11));
    const b = await entry.onRequest(ctx());
    expect(await b.text()).toBe('{"v":2}');
    expect(b.headers.get("x-pp-manifest-key")).toBe(v2.manifest_key);
    release();
    const ra = await a;
    expect(await ra.text()).toBe('{"v":1}');
    expect(ra.headers.get("x-pp-manifest-key")).toBe(v1.manifest_key);
  });
});
