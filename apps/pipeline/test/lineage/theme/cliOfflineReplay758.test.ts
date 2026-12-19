/**
 * #758: the theme CLI's offline capture/replay wiring. With neither
 * `PAPERPILOT_OFFLINE_*` variable set, `defaultDeps` is exactly what it was
 * (same cache paths, no fixed clock); with a session's overrides every cache
 * path moves to the session's cache dir and the clock is fixed.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classificationsCache, layoutFor, lineageCacheDir } from "@paperpilot/core/layout";
import { describe, expect, it } from "vitest";
import {
  credentialPresence,
  credentialValues,
  defaultDeps,
  envFilePath,
  envFileVars,
  normalizeThemeArgv,
} from "../../../src/lineage/theme/cli.js";

function cachePaths(deps: ReturnType<typeof defaultDeps>): Record<string, unknown> {
  return {
    cacheDir: deps.cacheDir,
    githubCachePath: deps.githubCachePath,
    classificationCachePath: deps.classificationCachePath,
    s2Counts: deps.s2CitationCounts?.cachePath,
    s2Refs: deps.s2Citations?.cachePath,
    arxiv: deps.arxivHtml?.cachePath,
    crossref: deps.crossref?.cachePath,
    dblp: deps.dblpVenues?.cachePath,
  };
}

describe("theme CLI offline wiring (#758)", () => {
  it("without a session the deps are the repository's own (unchanged)", () => {
    const root = mkdtempSync(join(tmpdir(), "cli-offline-"));
    const layout = layoutFor(root);
    const deps = defaultDeps(root);
    expect(deps.cacheDir).toBe(lineageCacheDir(layout));
    expect(deps.githubCachePath).toBe(join(lineageCacheDir(layout), "github_stars.json"));
    expect(deps.classificationCachePath).toBe(classificationsCache(layout));
    expect("wallClockNow" in deps).toBe(false);
    expect(cachePaths(defaultDeps(root, null))).toEqual(cachePaths(deps));
  });

  it("a session moves every cache path and fixes the wall clock", () => {
    const root = mkdtempSync(join(tmpdir(), "cli-offline-"));
    const work = join(root, "work-cache");
    const clock = new Date("2026-12-20T00:00:00Z");
    const deps = defaultDeps(root, {
      cacheDir: work,
      modelCacheDir: join(root, "models"),
      wallClockNow: () => clock,
      allowRemoteModels: false,
    });
    expect(deps.cacheDir).toBe(work);
    expect(deps.githubCachePath).toBe(join(work, "github_stars.json"));
    expect(deps.classificationCachePath).toBe(join(work, "classifications.json"));
    for (const p of Object.values(cachePaths(deps))) {
      if (p !== undefined) expect(String(p).startsWith(work)).toBe(true);
    }
    expect(deps.wallClockNow?.().toISOString()).toBe("2026-12-20T00:00:00.000Z");
  });

  it("reports credential presence from the environment without values", () => {
    const root = mkdtempSync(join(tmpdir(), "cli-offline-"));
    const name = "PAPERPILOT_TEST_OFFLINE_PRESENCE";
    process.env[name] = "secret";
    try {
      const present = credentialPresence(root);
      expect(present(name)).toBe(true);
      expect(present("PAPERPILOT_TEST_OFFLINE_ABSENT")).toBe(false);
    } finally {
      delete process.env[name];
    }
  });

  it("normalises argv for the manifest: per-machine paths dropped, options kept", () => {
    const a = normalizeThemeArgv([
      "--theme",
      "Flash Attention",
      "--depth",
      "1",
      "--output",
      "/runner/a/lineage.json",
      "--result-json",
      "/runner/r.json",
    ]) as Record<string, unknown>;
    const b = normalizeThemeArgv([
      "--theme",
      "Flash Attention",
      "--output",
      "/app/data/x.json",
      "--depth=1",
    ]) as Record<string, unknown>;
    expect(a).toEqual(b);
    expect(a.output).toBeNull();
    expect(a.resultJson).toBeNull();
    expect(a.theme).toBe("Flash Attention");
    expect(normalizeThemeArgv(["--theme", "X", "--depth", "2"])).not.toEqual(a);
  });

  it("collects credential values (env and .env) for the capture's leak scan", () => {
    const root = mkdtempSync(join(tmpdir(), "cli-offline-"));
    const name = "PAPERPILOT_TEST_OFFLINE_API_KEY";
    process.env[name] = " value-from-env-123 ";
    process.env.PAPERPILOT_TEST_OFFLINE_FLAG = "not-a-credential";
    try {
      const creds = credentialValues(root)();
      const values = creds.map((c) => c.value);
      expect(values).toContain("value-from-env-123");
      expect(values).not.toContain("not-a-credential");
      // #763 review: the name travels with the value (errors name it)
      expect(creds).toContainEqual({ name, value: "value-from-env-123" });
    } finally {
      delete process.env[name];
      delete process.env.PAPERPILOT_TEST_OFFLINE_FLAG;
    }
  });

  it("#763: envFileVars reads the CLI's .env (for the manifest's behaviour flags)", () => {
    const root = mkdtempSync(join(tmpdir(), "cli-offline-"));
    expect(envFileVars(root)).toEqual({});
    const p = envFilePath(root);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "PAPERPILOT_S2_READAHEAD=off\nPAPERPILOT_TEST_OFFLINE_API_KEY=abc\n");
    expect(envFileVars(root)).toMatchObject({ PAPERPILOT_S2_READAHEAD: "off" });
    // credentials from .env carry their name too
    expect(credentialValues(root)()).toContainEqual({
      name: "PAPERPILOT_TEST_OFFLINE_API_KEY",
      value: "abc",
    });
  });
});
