/**
 * design 57 §5.5 (D-57-4 ★a, #796 PR5): the drift set is the import closure
 * of the gate and aggregate CLIs, and the pinned list must be regenerated
 * whenever that closure changes (otherwise the Container would gate with
 * code that differs from develop's without waiting for a new image).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import {
  computeDriftSet,
  DRIFT_SET_FILE,
  DRIFT_SET_SCHEMA,
  driftEntryPoints,
  driftSetChanged,
  GATE_CLI,
  readPinnedDriftSet,
  serializeDriftSet,
} from "../../../src/release/gate/driftSet.js";

const ROOT = getRepoRoot();

describe("drift set (design 57 §5.5)", () => {
  const computed = computeDriftSet(ROOT);

  it("the pinned drift-set-v1.json equals the computed closure (run driftSetCli.ts --write)", () => {
    expect(readFileSync(join(ROOT, DRIFT_SET_FILE), "utf-8")).toBe(serializeDriftSet(computed));
  });

  it("starts from the gate CLI, the refresh table and the gate's rows of the data-only table", () => {
    expect(computed.schema).toBe(DRIFT_SET_SCHEMA);
    const entries = driftEntryPoints(ROOT);
    for (const cli of [
      GATE_CLI,
      "apps/pipeline/src/lineage/theme/generateThemesManifestCli.ts",
      "apps/pipeline/src/lineage/theme/computeThemeQualityCli.ts",
      "apps/pipeline/src/lineage/quality/buildLineageQualityCli.ts",
      "apps/pipeline/src/release/dataOnlyCheckCli.ts",
      "apps/pipeline/src/lineage/theme/auditThemeSeedsCli.ts",
      "apps/pipeline/src/lineage/quality/auditLineageQualityCli.ts",
      "apps/pipeline/src/release/derived/searchIndexCli.ts",
      "apps/pipeline/src/release/cli.ts",
    ]) {
      expect(entries, cli).toContain(cli);
    }
    // G8: test files are entry points too (their verdict is a gate verdict).
    expect(entries.some((e) => e.includes("/test/"))).toBe(true);
  });

  it("follows relative imports, workspace exports and records only npm packages as external", () => {
    for (const f of [
      "apps/pipeline/src/release/gate/gate.ts",
      "apps/pipeline/src/release/dataOnly.ts",
      "apps/pipeline/src/release/version/asOf.ts",
      "apps/pipeline/src/lineage/theme/publishGuard.ts",
      "packages/core/src/served-paths/index.ts",
      "packages/core/src/layout/index.ts",
      "pnpm-lock.yaml",
      "package.json",
      "apps/pipeline/package.json",
      "packages/core/package.json",
    ]) {
      expect(computed.files, f).toContain(f);
    }
    expect(computed.files).toEqual([...computed.files].sort());
    for (const e of computed.external_packages)
      expect(e).toMatch(/^(?:@[a-z0-9-]+\/)?[a-z0-9.-]+$/);
    expect(computed.external_packages).not.toContain("@paperpilot/core");
  });

  it("is narrower than apps/pipeline/** (code merges that cannot change a verdict do not hold publication)", () => {
    for (const f of [
      "apps/pipeline/src/release/gate/driftSetCli.ts",
      "apps/pipeline/src/release/dataMove/apply.ts",
      "apps/web/app/page.tsx",
    ]) {
      expect(computed.files, f).not.toContain(f);
    }
  });

  it("driftSetChanged flags a change inside the set only", () => {
    const pinned = readPinnedDriftSet(ROOT);
    expect(driftSetChanged(pinned, ["apps/pipeline/src/release/dataOnly.ts"])).toBe(true);
    expect(driftSetChanged(pinned, ["pnpm-lock.yaml", "README.md"])).toBe(true);
    expect(driftSetChanged(pinned, ["README.md", "apps/web/app/page.tsx"])).toBe(false);
    expect(driftSetChanged(pinned, [])).toBe(false);
  });
});
