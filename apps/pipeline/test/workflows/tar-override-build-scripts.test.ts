/**
 * #614 (Dependabot alert #53): root `pnpm.overrides` forces `tar` 7.x up to
 * tar 8, whose `tar.t()` returns a Promise instead of a stream. The only
 * consumer, `onnxruntime-node`'s postinstall (`script/install.js`), pipes an
 * HTTP response into `tar.t()` to fetch CUDA binaries on Linux x64, so that
 * script would crash under tar 8. The override is safe only while the
 * postinstall never runs. This pins that: onnxruntime-node stays an ignored
 * build, is never allowed to build, and no workflow re-runs build scripts.
 * Remove this test together with the override (docs/policy/known-vulnerabilities.md).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import { compositeActionPath, listWorkflowFiles, readWorkflowRawText } from "./helpers.js";

interface PnpmSection {
  overrides?: Record<string, string>;
  ignoredBuiltDependencies?: string[];
  onlyBuiltDependencies?: string[];
  neverBuiltDependencies?: string[];
  dangerouslyAllowAllBuilds?: boolean;
}

const rootPkg = JSON.parse(readFileSync(join(getRepoRoot(), "package.json"), "utf8")) as {
  pnpm?: PnpmSection;
};
const pnpm = rootPkg.pnpm ?? {};
const tarOverride = Object.entries(pnpm.overrides ?? {}).find(([key]) => key.startsWith("tar@"));

describe("#614 tar 8 override keeps onnxruntime-node's postinstall off", () => {
  it("the tar override is present (remove this test with it)", () => {
    expect(tarOverride).toBeDefined();
  });

  it("onnxruntime-node is an ignored build and never allowed to build", () => {
    expect(pnpm.ignoredBuiltDependencies ?? []).toContain("onnxruntime-node");
    expect(pnpm.onlyBuiltDependencies ?? []).not.toContain("onnxruntime-node");
    expect(pnpm.dangerouslyAllowAllBuilds ?? false).toBe(false);
  });

  it("no workflow or the setup action re-runs dependency build scripts", () => {
    const texts = [
      readFileSync(compositeActionPath(), "utf8"),
      ...listWorkflowFiles().map((f) => readWorkflowRawText(f)),
    ];
    for (const text of texts) {
      expect(text).not.toMatch(/pnpm\s+(rebuild|approve-builds)/);
      expect(text).not.toMatch(/dangerously-allow-all-builds/);
    }
  });
});
