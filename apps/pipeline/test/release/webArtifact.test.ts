/**
 * #601 (#570 PR-A): a reused web build is accepted only when it was built
 * from the checked-out commit/tree and serves exactly its published data.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { layoutFor } from "@paperpilot/core/layout";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILD_MANIFEST_NAME,
  compareRebuild,
  isPublishedDataFile,
  verifyWebArtifact,
  WebArtifactError,
  writeBuildManifest,
} from "../../src/release/webArtifact.js";

const SHA = "a".repeat(40);
const TREE = "b".repeat(40);

let base: string;
let repo: string;
let out: string;

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "web-artifact-"));
  repo = join(base, "repo");
  out = join(base, "out");
  const layout = layoutFor(repo);
  const data: Record<string, string> = {
    "conferences.json": "[]\n",
    "themes/themes-manifest.json": "{}\n",
    "themes/new-theme/lineage.json": '{"nodes":[]}\n',
    "themes/new-theme/feed.xml": "<feed/>\n",
  };
  for (const [rel, text] of Object.entries(data)) {
    put(join(layout.published, rel), text);
    put(join(out, rel), text);
  }
  put(join(layout.published, "design", "x.json"), "{}\n"); // never served
  for (const name of ["favicon.svg", "favicon-32.png", "og-image.png"]) {
    put(join(layout.headAssets, name), name);
    put(join(out, "assets", name), name);
  }
  put(join(out, "index.html"), "<html></html>");
  put(join(out, "_next", "static", "build-1", "x.json"), "{}");
  writeBuildManifest(out, SHA, TREE);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const verify = () =>
  verifyWebArtifact({ outDir: out, repoRoot: repo, expectedSha: SHA, expectedTree: TREE });

describe("verifyWebArtifact", () => {
  it("accepts a build stamped with the checkout's commit and tree that serves its data", () => {
    expect(verify().dataFiles).toBe(7);
  });

  it("refuses a build stamped with another tree or commit", () => {
    writeBuildManifest(out, SHA, "c".repeat(40));
    expect(verify).toThrow(/built from tree c{40}/);
    writeBuildManifest(out, "d".repeat(40), TREE);
    expect(verify).toThrow(/built for d{40}/);
  });

  it("refuses a build without the stamp", () => {
    rmSync(join(out, BUILD_MANIFEST_NAME));
    expect(verify).toThrow(WebArtifactError);
  });

  it("refuses altered, missing or extra data files", () => {
    put(join(out, "themes", "new-theme", "lineage.json"), '{"nodes":[1]}\n');
    expect(verify).toThrow(/differs from the checkout: themes\/new-theme\/lineage.json/);
    put(join(out, "themes", "new-theme", "lineage.json"), '{"nodes":[]}\n');
    rmSync(join(out, "themes", "new-theme", "feed.xml"));
    expect(verify).toThrow(/missing in artifact: themes\/new-theme\/feed.xml/);
    put(join(out, "themes", "new-theme", "feed.xml"), "<feed/>\n");
    put(join(out, "themes", "other", "lineage.json"), "{}\n");
    expect(verify).toThrow(/data file not in the checkout: themes\/other\/lineage.json/);
  });

  it("uses copy-data's rule for what is published", () => {
    expect(isPublishedDataFile("themes/a-b/feed.xml")).toBe(true);
    expect(isPublishedDataFile("themes/a-b/notes.md")).toBe(false);
    expect(isPublishedDataFile("design/x.json")).toBe(false);
    expect(isPublishedDataFile("cvpr-2026/papers.json")).toBe(true);
  });
});

describe("compareRebuild", () => {
  it("passes for the same pages and data, ignoring _next and markers", () => {
    const rebuilt = join(base, "rebuilt");
    put(join(rebuilt, "conferences.json"), "[]\n");
    put(join(rebuilt, "themes/themes-manifest.json"), "{}\n");
    put(join(rebuilt, "themes/new-theme/lineage.json"), '{"nodes":[]}\n');
    put(join(rebuilt, "themes/new-theme/feed.xml"), "<feed/>\n");
    for (const name of ["favicon.svg", "favicon-32.png", "og-image.png"]) {
      put(join(rebuilt, "assets", name), name);
    }
    put(join(rebuilt, "index.html"), "<html>other build id</html>");
    put(join(rebuilt, "_next", "static", "build-2", "y.js"), "");
    put(join(out, "_paperpilot-deployment.json"), "{}");
    expect(compareRebuild(out, rebuilt)).toEqual([]);
    put(join(rebuilt, "extra", "index.html"), "");
    put(join(rebuilt, "conferences.json"), "[1]\n");
    expect(compareRebuild(out, rebuilt)).toEqual([
      "only in the rebuild: extra/index.html",
      "data differs: conferences.json",
    ]);
  });
});
