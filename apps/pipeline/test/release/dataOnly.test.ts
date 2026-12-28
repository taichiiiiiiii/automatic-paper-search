/**
 * #603 (#570 PR-C): what counts as a data-only release, which tests the
 * data-only table runs, and how the known-good base is found.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  changedThemeSlugs,
  classifyDataOnly,
  classifyDataOnlyRaw,
  DATA_ONLY_MAX_FILE_BYTES,
  dataTestPlace,
  gitDataOnlyVerdict,
  isDataOnlyPath,
  isRecordedRelease,
  latestKnownGoodSha,
  parseRawDiff,
  type RawDiffEntry,
  selectDataOnlyTests,
  selectGateDataTests,
} from "../../src/release/dataOnly.js";

describe("isDataOnlyPath / classifyDataOnly", () => {
  it("accepts theme files (new themes too) and the three shared theme projections", () => {
    for (const p of [
      "data/published/themes/prompt-tuning/lineage.json",
      "data/published/themes/brand-new-field/feed.xml",
      "data/published/themes/x1/code-links.json",
      "data/published/themes/themes-manifest.json",
      "data/published/themes/_quality.json",
      "data/published/lineage-quality-v1.json",
    ]) {
      expect(isDataOnlyPath(p), p).toBe(true);
    }
  });

  it("rejects code, schemas, config, workflows, lockfiles, other data and odd theme paths", () => {
    for (const p of [
      "apps/web/app/page.tsx",
      "packages/core/src/site/config.ts",
      ".github/workflows/pages-release.yml",
      "schemas/lineage-artifact-v1.schema.json",
      "data/config/lineage-quality-policy-v1.json",
      "pnpm-lock.yaml",
      "package.json",
      "data/published/search-index-v2.json",
      "data/published/conferences.json",
      "data/published/cvpr-2026/lineage.json",
      "data/state/lineage-cache/s2_references.json",
      "data/published/themes/Bad_Slug/lineage.json",
      "data/published/themes/a/nested/lineage.json",
      "data/published/themes/-x/lineage.json",
      // only *.json and feed.xml may sit in a theme directory
      "data/published/themes/a/index.html",
      "data/published/themes/a/script.js",
      "data/published/themes/a/feed.xml.bak",
      "data/published/themes/a/.json",
      "data/published/themes/a/README.md",
      "data/published/themes/a/notes.txt",
    ]) {
      expect(isDataOnlyPath(p), p).toBe(false);
    }
  });

  it("an empty diff is not data-only; one code path makes the whole diff not data-only", () => {
    expect(classifyDataOnly([]).dataOnly).toBe(false);
    expect(classifyDataOnly(["", " "]).dataOnly).toBe(false);
    const v = classifyDataOnly([
      "data/published/themes/a/lineage.json",
      "data/published/themes/themes-manifest.json",
    ]);
    expect(v.dataOnly).toBe(true);
    const w = classifyDataOnly(["data/published/themes/a/lineage.json", "apps/web/x.ts"]);
    expect(w).toMatchObject({ dataOnly: false, offending: ["apps/web/x.ts"] });
  });

  it("lists the touched theme slugs", () => {
    expect(
      changedThemeSlugs([
        "data/published/themes/b/feed.xml",
        "data/published/themes/a/lineage.json",
        "data/published/themes/b/lineage.json",
        "data/published/themes/themes-manifest.json",
      ]),
    ).toEqual(["a", "b"]);
  });
});

describe("classifyDataOnlyRaw / gitDataOnlyVerdict (modes and sizes)", () => {
  const blob = (c: string) => c.repeat(40);
  const entry = (over: Partial<RawDiffEntry>): RawDiffEntry => ({
    srcMode: "100644",
    dstMode: "100644",
    dstBlob: blob("b"),
    status: "M",
    path: "data/published/themes/a/lineage.json",
    ...over,
  });
  const small = () => 1024;

  it("parses git diff --raw --no-abbrev lines and refuses unparsable output", () => {
    const text =
      `:100644 100644 ${blob("a")} ${blob("b")} M\tdata/published/themes/a/lineage.json\n` +
      `:000000 100644 ${"0".repeat(40)} ${blob("c")} A\tdata/published/themes/n/feed.xml\n`;
    expect(parseRawDiff(text)).toEqual([
      entry({}),
      entry({
        srcMode: "000000",
        dstBlob: blob("c"),
        status: "A",
        path: "data/published/themes/n/feed.xml",
      }),
    ]);
    expect(parseRawDiff("data/published/themes/a/lineage.json\n")).toBeNull();
    expect(parseRawDiff(`:100644 100644 abc def M\tx\n`)).toBeNull();
  });

  it("accepts regular 100644 files (modified, added, deleted)", () => {
    const v = classifyDataOnlyRaw(
      [
        entry({}),
        entry({ srcMode: "000000", status: "A", path: "data/published/themes/n/feed.xml" }),
        entry({ dstMode: "000000", status: "D", path: "data/published/themes/a/new-papers.json" }),
      ],
      small,
    );
    expect(v.dataOnly).toBe(true);
  });

  it("rejects a symlink (120000), a gitlink (160000) and an executable (100755)", () => {
    for (const [srcMode, dstMode, status] of [
      ["000000", "120000", "A"],
      ["100644", "120000", "T"],
      ["120000", "100644", "T"],
      ["000000", "160000", "A"],
      ["100644", "100755", "M"],
      ["120000", "000000", "D"],
    ] as const) {
      const v = classifyDataOnlyRaw([entry({ srcMode, dstMode, status })], small);
      expect(v.dataOnly, `${srcMode}->${dstMode}`).toBe(false);
      expect(v.offending[0]).toContain("only 100644");
    }
  });

  it("rejects a file above the size cap or of unknown size", () => {
    expect(classifyDataOnlyRaw([entry({})], () => DATA_ONLY_MAX_FILE_BYTES).dataOnly).toBe(true);
    const big = classifyDataOnlyRaw([entry({})], () => DATA_ONLY_MAX_FILE_BYTES + 1);
    expect(big.dataOnly).toBe(false);
    expect(big.offending[0]).toContain("bytes >");
    expect(classifyDataOnlyRaw([entry({})], () => null).dataOnly).toBe(false);
    expect(DATA_ONLY_MAX_FILE_BYTES).toBe(20 * 1024 * 1024);
  });

  it("keeps the path rule (a code path in a raw diff is not data-only)", () => {
    const v = classifyDataOnlyRaw([entry({}), entry({ path: "apps/web/x.ts" })], small);
    expect(v).toMatchObject({ dataOnly: false, offending: ["apps/web/x.ts"] });
  });

  it("gitDataOnlyVerdict: raw diff + blob sizes through git; any git failure is not data-only", () => {
    const calls: string[][] = [];
    const ok = gitDataOnlyVerdict(
      (args) => {
        calls.push(args);
        if (args[0] === "diff") {
          return `:100644 100644 ${blob("a")} ${blob("b")} M\tdata/published/themes/a/lineage.json\n`;
        }
        return "2048\n";
      },
      ["--cached", blob("e")],
    );
    expect(ok.dataOnly).toBe(true);
    expect(calls[0]).toEqual([
      "diff",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "--cached",
      blob("e"),
    ]);
    expect(calls[1]).toEqual(["cat-file", "-s", blob("b")]);
    expect(gitDataOnlyVerdict(() => null, [blob("e"), "HEAD"]).dataOnly).toBe(false);
    const noSize = gitDataOnlyVerdict(
      (args) =>
        args[0] === "diff"
          ? `:100644 100644 ${blob("a")} ${blob("b")} M\tdata/published/themes/a/lineage.json\n`
          : null,
      [blob("e"), "HEAD"],
    );
    expect(noSize.dataOnly).toBe(false);
  });
});

describe("selectDataOnlyTests", () => {
  let base: string | undefined;
  afterEach(() => {
    if (base) rmSync(base, { recursive: true, force: true });
  });

  it("picks the test files that read the published layout or the build output", () => {
    base = mkdtempSync(join(tmpdir(), "data-only-tests-"));
    const put = (rel: string, text: string) => {
      mkdirSync(dirname(join(base as string, rel)), { recursive: true });
      writeFileSync(join(base as string, rel), text);
    };
    put("apps/web/test/a.test.ts", "const d = layoutFor(root);");
    put("apps/web/test/b.test.tsx", "render(<X/>)");
    put("apps/web/test/c/d.test.ts", "existsSync(OUT_DIR)");
    put("apps/pipeline/test/workflows/w.test.ts", "layoutFor(x)");
    put("apps/pipeline/test/system/s.test.ts", "layoutFor(x)");
    put("apps/pipeline/test/x/helper.ts", "layoutFor(x)");
    put("packages/core/test/e.test.ts", "'data/published/x'");
    expect(selectDataOnlyTests(base)).toEqual([
      { pkg: "packages/core", files: ["test/e.test.ts"] },
      { pkg: "apps/web", files: ["test/a.test.ts", "test/c/d.test.ts"] },
    ]);
  });

  it("picks tests that locate the built site by an out/ or public/ path, or by the header tag", () => {
    base = mkdtempSync(join(tmpdir(), "data-only-tests-"));
    const put = (rel: string, text: string) => {
      mkdirSync(dirname(join(base as string, rel)), { recursive: true });
      writeFileSync(join(base as string, rel), text);
    };
    put("apps/web/test/m/built.test.ts", 'const OUT = join(TEST_DIR, "..", "..", "out");');
    put(
      "apps/web/test/m/multi.test.ts",
      'const P = join(\n  TEST_DIR,\n  "..",\n  "out",\n  "x");',
    );
    put("apps/web/test/m/res.test.ts", "const P = resolve(WEB, 'public');");
    put("apps/web/test/m/lit.test.ts", 'readFileSync("apps/web/out/_redirects")');
    put(
      "apps/web/test/m/tag.test.ts",
      "// @reads-built-site\nconst d = webDir + sep + 'o' + 'ut';",
    );
    put(
      "apps/web/test/m/plain.test.ts",
      'const outcome = "output"; expect(x).toBe("out of range");',
    );
    expect(selectDataOnlyTests(base)).toEqual([
      {
        pkg: "apps/web",
        files: [
          "test/m/built.test.ts",
          "test/m/lit.test.ts",
          "test/m/multi.test.ts",
          "test/m/res.test.ts",
          "test/m/tag.test.ts",
        ],
      },
    ]);
  });

  it("selects real data tests in this repository for every test package", () => {
    const picked = selectDataOnlyTests(getRepoRoot());
    const byPkg = Object.fromEntries(picked.map((p) => [p.pkg, p.files]));
    expect(byPkg["packages/core"]).toContain("test/schemas/agreement.test.ts");
    expect(byPkg["apps/web"]).toContain("test/lineage/core.test.ts");
    expect(byPkg["apps/web"]).toContain("test/misc/sitemap.test.ts");
    expect(byPkg["apps/api"]).toContain("test/lib/manifest.test.ts");
    expect(byPkg["apps/pipeline"]).toContain(
      "test/lineage/quality/buildLineageQuality.parity.test.ts",
    );
    for (const f of [
      "test/misc/r4-1-site-p0-built.test.ts",
      "test/misc/r4-2-paper-views-built.test.ts",
      "test/misc/ux-audit-built.test.ts",
      "test/misc/redirects.test.ts",
      "test/misc/how-it-works.test.ts",
      "test/misc/strip-nojs.test.ts",
      "test/legacy-redirects/generator.test.ts",
      "test/legacy-redirects/generator.cwd.spawn.test.ts",
    ]) {
      expect(byPkg["apps/web"], f).toContain(f);
    }
  });

  it("selects EVERY apps/web test file that reads the built site (out/ or public/)", () => {
    // Deliberately broader than the selector: any test file that names an
    // `out` or `public` directory. A miss here means a data-only release
    // would publish without running a test that reads the built site: make
    // the selector see it, or add a `// @reads-built-site` header line.
    const webDir = join(getRepoRoot(), "apps/web");
    const all: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== "node_modules") walk(full);
        } else if (/\.test\.tsx?$/.test(e.name)) {
          all.push(relative(webDir, full).split(sep).join("/"));
        }
      }
    };
    walk(join(webDir, "test"));
    const READS_BUILT =
      /["'`](?:\.\.?\/)*(?:out|public)\/?["'`]|apps\/web\/(?:out|public)\b|\b(?:OUT|PUBLIC)_DIR\b/;
    // Code only: a comment that mentions `public/` is not a read.
    const code = (f: string) =>
      readFileSync(join(webDir, f), "utf-8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
    const readers = all.filter((f) => READS_BUILT.test(code(f)));
    expect(readers.length).toBeGreaterThan(10);
    const selected = new Set(
      selectDataOnlyTests(getRepoRoot()).find((p) => p.pkg === "apps/web")?.files ?? [],
    );
    expect(readers.filter((f) => !selected.has(f))).toEqual([]);
  });
});

describe("latestKnownGoodSha", () => {
  const sha = (c: string) => c.repeat(40);
  const BOT = { login: "github-actions[bot]" };
  /** A deployment exactly as gh-record (deploymentRecord.ts) writes it. */
  const rec = (id: number, c: string, over: Record<string, unknown> = {}) => ({
    id,
    sha: sha(c),
    environment: "cloudflare-pages-production",
    production_environment: true,
    creator: BOT,
    payload: {
      source_sha: sha(c),
      cf_deployment_id: `cf-${c}`,
      release_kind: "normal",
      request_id: null,
      artifact_name: `cf-pages-${sha(c)}`,
    },
    ...over,
  });
  const ok = { status: 200, body: [{ state: "success", creator: BOT }] };
  function fake(routes: Record<string, { status: number; body: unknown }>) {
    const seen: string[] = [];
    const fetchImpl = async (url: string) => {
      seen.push(url);
      const key = Object.keys(routes).find((k) => url.includes(k));
      const r = key ? routes[key] : { status: 404, body: null };
      return {
        status: (r as { status: number }).status,
        json: async () => (r as { body: unknown }).body,
      };
    };
    return { fetchImpl, seen };
  }
  const known = (routes: Record<string, { status: number; body: unknown }>) =>
    latestKnownGoodSha({ token: "t", repository: "o/r", fetchImpl: fake(routes).fetchImpl });

  it("returns the newest recorded deployment whose latest status is success", async () => {
    const { fetchImpl, seen } = fake({
      "deployments?environment=cloudflare-pages-production": {
        status: 200,
        body: [rec(3, "c"), rec(2, "b")],
      },
      "deployments/3/statuses": { status: 200, body: [{ state: "inactive", creator: BOT }] },
      "deployments/2/statuses": ok,
    });
    expect(await latestKnownGoodSha({ token: "t", repository: "o/r", fetchImpl })).toBe(sha("b"));
    expect(seen[0]).toContain("environment=cloudflare-pages-production");
  });

  it("accepts a rollback record (no artifact)", async () => {
    const rb = rec(5, "d", {
      payload: { ...rec(5, "d").payload, release_kind: "rollback", artifact_name: null },
    });
    expect(
      await known({
        "deployments?environment": { status: 200, body: [rb] },
        "deployments/5/statuses": ok,
      }),
    ).toBe(sha("d"));
  });

  it("#1077: follows production through a rollback and the release after it", async () => {
    const by = (state: string) => ({ state, creator: BOT });
    const past = { status: 200, body: [by("inactive"), by("success")] };
    const rollback = rec(3, "a", {
      payload: { ...rec(3, "a").payload, release_kind: "rollback", artifact_name: null },
    });
    // a and b released, then rolled back to a: GitHub made b inactive.
    const rolledBack = {
      "deployments?environment": { status: 200, body: [rollback, rec(2, "b"), rec(1, "a")] },
      "deployments/3/statuses": ok,
      "deployments/2/statuses": past,
      "deployments/1/statuses": past,
    };
    expect(await known(rolledBack)).toBe(sha("a"));
    // Forward again to b: a new record, and the rollback's is inactive.
    expect(
      await known({
        ...rolledBack,
        "deployments?environment": {
          status: 200,
          body: [rec(4, "b"), rollback, rec(2, "b"), rec(1, "a")],
        },
        "deployments/4/statuses": ok,
        "deployments/3/statuses": past,
      }),
    ).toBe(sha("b"));
  });

  it("skips forged or foreign records and falls through to the real one", async () => {
    const real = rec(1, "a");
    const forged: Array<Record<string, unknown>> = [
      rec(10, "f", { creator: { login: "someone" } }),
      rec(11, "f", { creator: { login: "evil-app[bot]" } }),
      rec(12, "f", { creator: null }),
      rec(13, "f", { environment: "cloudflare-pages-preview" }),
      rec(14, "f", { production_environment: false }),
      rec(15, "f", { sha: sha("e") }), // ref differs from payload.source_sha
      rec(16, "f", { payload: { source_sha: sha("f") } }), // fields gh-record writes missing
      rec(17, "f", { payload: { ...rec(0, "f").payload, artifact_name: "cf-pages-other" } }),
      rec(18, "f", { payload: { ...rec(0, "f").payload, cf_deployment_id: "" } }),
      rec(19, "f", { payload: { ...rec(0, "f").payload, release_kind: "manual" } }),
      rec(20, "f", { payload: { ...rec(0, "f").payload, request_id: "bad id with spaces" } }),
      rec(21, "f", { payload: null }),
    ];
    for (const d of forged) expect(isRecordedRelease(d), String(d.id)).toBeNull();
    expect(isRecordedRelease(real)).toBe(sha("a"));
    const routes: Record<string, { status: number; body: unknown }> = {
      "deployments?environment": { status: 200, body: [...forged, real] },
      "deployments/1/statuses": ok,
    };
    for (const d of forged) routes[`deployments/${String(d.id)}/statuses`] = ok;
    expect(await known(routes)).toBe(sha("a"));
    // Only forged entries -> no base at all (the full path).
    delete routes["deployments/1/statuses"];
    routes["deployments?environment"] = { status: 200, body: forged };
    expect(await known(routes)).toBeNull();
  });

  it("ignores a success status that the Actions bot did not write", async () => {
    expect(
      await known({
        "deployments?environment": { status: 200, body: [rec(2, "b"), rec(1, "a")] },
        "deployments/2/statuses": {
          status: 200,
          body: [{ state: "success", creator: { login: "x" } }],
        },
        "deployments/1/statuses": ok,
      }),
    ).toBe(sha("a"));
  });

  it("is null on any API problem or when nothing succeeded", async () => {
    expect(await known({})).toBeNull();
    expect(
      await known({
        "deployments?environment": { status: 200, body: [rec(1, "a")] },
        "deployments/1/statuses": { status: 200, body: [] },
      }),
    ).toBeNull();
    expect(
      await known({
        "deployments?environment": { status: 200, body: [rec(1, "a")] },
        "deployments/1/statuses": { status: 500, body: null },
      }),
    ).toBeNull();
    expect(
      await known({
        "deployments?environment": { status: 200, body: [{ id: 1, sha: "nope", payload: {} }] },
        "deployments/1/statuses": ok,
      }),
    ).toBeNull();
  });
});

describe("design 57 G8 / PUB-CF-2: the data-only selection splits into the gate half and the pre-deploy half (#796)", () => {
  const ROOT = getRepoRoot();
  const flat = (sel: Array<{ pkg: string; files: string[] }>) =>
    sel.flatMap(({ pkg, files }) => files.map((f) => `${pkg}/${f}`));

  it("classifies by source: built-site readers go before the deploy, published-data readers to G8", () => {
    expect(dataTestPlace("const d = layoutFor(ROOT);")).toBe("gate");
    expect(dataTestPlace('readFileSync("data/published/x.json")')).toBe("gate");
    expect(dataTestPlace("const OUT_DIR = 1; layoutFor(ROOT)")).toBe("pages-predeploy");
    expect(dataTestPlace('join(WEB, "out", "index.html")')).toBe("pages-predeploy");
    expect(dataTestPlace("/** @reads-built-site */")).toBe("pages-predeploy");
    expect(dataTestPlace("apps/web/public/x")).toBe("pages-predeploy");
    expect(dataTestPlace("export {};")).toBeNull();
    // #802: the gate's own unit test reads neither the published data nor the
    // built site (it spells the deferred bundle command through its builder).
    const gateTest = readFileSync(
      join(ROOT, "apps/pipeline/test/release/gate/gate.test.ts"),
      "utf-8",
    );
    expect(dataTestPlace(gateTest)).toBeNull();
  });

  it("on the real tree: G8 ∪ pre-deploy = the data-only selection, disjoint, both non-empty", () => {
    const all = flat(selectDataOnlyTests(ROOT));
    const gate = flat(selectGateDataTests(ROOT));
    const predeploy = all.filter(
      (f) => dataTestPlace(readFileSync(join(ROOT, f), "utf-8")) === "pages-predeploy",
    );
    expect(gate.length).toBeGreaterThan(0);
    expect(predeploy.length).toBeGreaterThan(0);
    expect(gate.filter((f) => predeploy.includes(f))).toEqual([]);
    expect([...gate, ...predeploy].sort()).toEqual([...all].sort());
    for (const f of all)
      expect(dataTestPlace(readFileSync(join(ROOT, f), "utf-8")), f).not.toBeNull();
  });
});
