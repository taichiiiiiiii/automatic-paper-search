/**
 * #925: the Worker watchdog's production-lag check (apps/api/src/watchdog/
 * checks.ts checkProductionLag) must decide "served-path change" exactly like
 * pages-release.yml's admit/freshness stale logic, and read the same release
 * ledger that gh-record / pages-rollback-apply.yml write. The Worker cannot
 * read workflow files at runtime, so these contracts pin the copies:
 *  - PRODUCTION_SERVED_PATHS equals EVERY `ADMIT_PATHS` in pages-release.yml;
 *  - the match rule (`file == p` or under `p/`) is the one admit uses;
 *  - the environment / creator / rollback release_kind equal the writers'.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

const root = getRepoRoot();
const checks = readFileSync(join(root, "apps/api/src/watchdog/checks.ts"), "utf-8");
const releaseYml = readFileSync(join(root, ".github/workflows/pages-release.yml"), "utf-8");
const recordTs = readFileSync(
  join(root, "apps/pipeline/src/release/github/deploymentRecord.ts"),
  "utf-8",
);
const dataOnlyTs = readFileSync(join(root, "apps/pipeline/src/release/dataOnly.ts"), "utf-8");

function constString(name: string): string {
  const m = checks.match(new RegExp(`export const ${name} = "([^"]+)";`));
  if (!m) throw new Error(`${name} not found in checks.ts`);
  return m[1]!;
}

function servedPaths(): string[] {
  const m = checks.match(
    /export const PRODUCTION_SERVED_PATHS: readonly string\[\] = \[([\s\S]*?)\];/,
  );
  if (!m) throw new Error("PRODUCTION_SERVED_PATHS not found in checks.ts");
  return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
}

function allAdmitPaths(): string[][] {
  const out: string[][] = [];
  for (const [, job] of jobsOf(readWorkflow("pages-release.yml"))) {
    for (const step of ((job as YamlDoc).steps ?? []) as YamlDoc[]) {
      const v = step.env?.ADMIT_PATHS;
      if (typeof v === "string") out.push(v.split(/\s+/).filter(Boolean));
    }
  }
  return out;
}

describe("#925: the watchdog's served paths are pages-release's ADMIT_PATHS", () => {
  it("every ADMIT_PATHS (admit + freshness, all jobs) equals PRODUCTION_SERVED_PATHS", () => {
    const sets = allAdmitPaths();
    expect(sets.length).toBeGreaterThanOrEqual(4);
    for (const s of sets) expect(s).toEqual(servedPaths());
  });

  it("the match rule is admit's: exact path or under `p/`", () => {
    expect(releaseYml).toContain('if [[ "$file" == "$p" || "$file" == "$p/"* ]]; then');
    expect(checks).toContain("file === p || file.startsWith(`${p}/`)");
    // admit also checks a rename's previous_filename; so does the watchdog.
    expect(releaseYml).toContain(".previous_filename // empty");
    expect(checks).toContain("f?.previous_filename");
  });

  it("reads the ledger gh-record writes, and recognises pages-rollback-apply's rollback record", () => {
    expect(constString("PRODUCTION_ENVIRONMENT")).toBe("cloudflare-pages-production");
    expect(recordTs).toContain('environment: "cloudflare-pages-production"');
    expect(dataOnlyTs).toContain(
      `export const KNOWN_GOOD_CREATOR = "${constString("RELEASE_RECORD_CREATOR")}";`,
    );
    const [, record] = jobsOf(readWorkflow("pages-rollback-apply.yml")).find(
      ([id]) => id === "record",
    ) as [string, YamlDoc];
    const step = (record.steps as YamlDoc[]).find((s) => s.env?.RELEASE_KIND !== undefined);
    expect(step?.env.RELEASE_KIND).toBe(constString("ROLLBACK_RELEASE_KIND"));
  });
});
