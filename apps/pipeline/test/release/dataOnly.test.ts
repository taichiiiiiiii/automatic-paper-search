/**
 * #603 (#570 PR-C): what counts as a data-only release, which tests the
 * data-only table runs, and how the known-good base is found.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  changedThemeSlugs,
  classifyDataOnly,
  isDataOnlyPath,
  latestKnownGoodSha,
  selectDataOnlyTests,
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
  });
});

describe("latestKnownGoodSha", () => {
  const sha = (c: string) => c.repeat(40);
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

  it("returns the newest deployment whose latest status is success", async () => {
    const { fetchImpl, seen } = fake({
      "deployments?environment=cloudflare-pages-production": {
        status: 200,
        body: [
          { id: 3, sha: sha("c"), payload: { source_sha: sha("c") } },
          { id: 2, sha: sha("b"), payload: { source_sha: sha("b") } },
        ],
      },
      "deployments/3/statuses": { status: 200, body: [{ state: "inactive" }] },
      "deployments/2/statuses": { status: 200, body: [{ state: "success" }] },
    });
    expect(await latestKnownGoodSha({ token: "t", repository: "o/r", fetchImpl })).toBe(sha("b"));
    expect(seen[0]).toContain("environment=cloudflare-pages-production");
  });

  it("is null on any API problem or when nothing succeeded", async () => {
    const down = fake({});
    expect(
      await latestKnownGoodSha({ token: "t", repository: "o/r", fetchImpl: down.fetchImpl }),
    ).toBeNull();
    const none = fake({
      "deployments?environment": { status: 200, body: [{ id: 1, sha: sha("a") }] },
      "deployments/1/statuses": { status: 200, body: [] },
    });
    expect(
      await latestKnownGoodSha({ token: "t", repository: "o/r", fetchImpl: none.fetchImpl }),
    ).toBeNull();
    const bad = fake({
      "deployments?environment": { status: 200, body: [{ id: 1, sha: "nope", payload: {} }] },
      "deployments/1/statuses": { status: 200, body: [{ state: "success" }] },
    });
    expect(
      await latestKnownGoodSha({ token: "t", repository: "o/r", fetchImpl: bad.fetchImpl }),
    ).toBeNull();
  });
});
