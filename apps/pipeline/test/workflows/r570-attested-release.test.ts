/**
 * #570: pages-release.yml skips the lint / typecheck / web build / full test
 * suite in `validate` when the promoter attested the tree, and runs them in
 * a parallel `full-validation` job instead. Pins the safety shape:
 *  - the attestation is honoured only for the theme-on-demand caller and only
 *    when it equals the checkout's tree;
 *  - the five skipped steps are exactly the five that `full-validation` runs
 *    unconditionally, in the same order, with the same commands;
 *  - nothing on the deploy path (build / admit / deploy / smoke) waits for
 *    full-validation, but `record` (the rollback target) does;
 *  - only theme-on-demand passes attested_tree.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import { readWorkflow, withoutAdmitGuard, type YamlDoc } from "./helpers.js";

const doc = readWorkflow("pages-release.yml");
const SKIPPED = [
  "Lint (Biome)",
  "Typecheck",
  "Build web",
  "Full test suite with no skips",
  "No skipped tests",
];
const steps = (job: string): YamlDoc[] => doc.jobs[job].steps as YamlDoc[];
const byName = (job: string, name: string): YamlDoc | undefined =>
  steps(job).find((s) => s.name === name);
const needsOf = (job: string): string[] => {
  const n = doc.jobs[job].needs;
  return n === undefined ? [] : Array.isArray(n) ? n : [n];
};

describe("attested release (#570)", () => {
  it("takes an optional attested_tree input", () => {
    const input = doc.on.workflow_call.inputs.attested_tree;
    expect(input.required).toBe(false);
    expect(input.default).toBe("");
  });

  it("honours the attestation only for the theme-on-demand caller and an equal tree", () => {
    const step = byName("validate", "Attested tree (trusted promote)");
    expect(step?.id).toBe("attest");
    const run = String(step?.run);
    expect(run).toContain(
      '"$GITHUB_REPOSITORY/.github/workflows/theme-on-demand.yml@refs/heads/develop"',
    );
    expect(run).toContain("git rev-parse 'HEAD^{tree}'");
    expect(run).toContain('"$actual" == "$ATTESTED_TREE"');
    expect(doc.jobs.validate.outputs.attested).toBe("${{ steps.attest.outputs.attested }}");
    // The attest step runs before the first step it can skip.
    const names = steps("validate").map((s) => s.name);
    expect(names.indexOf("Verify exact checkout")).toBeLessThan(
      names.indexOf("Attested tree (trusted promote)"),
    );
    expect(names.indexOf("Attested tree (trusted promote)")).toBeLessThan(
      names.indexOf("Lint (Biome)"),
    );
  });

  it("skips exactly the five heavy steps in validate when attested; the audits still run", () => {
    for (const name of SKIPPED) {
      expect(withoutAdmitGuard(byName("validate", name)?.if), name).toBe(
        "steps.attest.outputs.attested != 'true'",
      );
    }
    for (const name of ["Theme seed audit", "Lineage quality audit", "Search index check"]) {
      expect(withoutAdmitGuard(byName("validate", name)?.if), name).toBeUndefined();
    }
  });

  it("full-validation runs the same five steps, unconditionally, on the exact SHA", () => {
    const fv = doc.jobs["full-validation"];
    // #603: also after a data-only fast publish; #601: build for the deployed bundle's name.
    expect(fv.if).toBe(
      "${{ !cancelled() && ((needs.validate.outputs.attested == 'true' && needs.build.result == 'success') || needs.fast-publish.outputs.deployed == 'true') }}",
    );
    expect(needsOf("full-validation")).toEqual(["validate", "build", "fast-publish"]);
    expect(fv.permissions).toEqual({ contents: "read" });
    for (const name of SKIPPED) {
      const a = byName("validate", name);
      const b = byName("full-validation", name);
      expect(b, name).toBeDefined();
      expect(b?.run, name).toBe(a?.run);
      expect(b?.if, name).toBeUndefined();
    }
    const order = steps("full-validation")
      .map((s) => s.name)
      .filter((n) => SKIPPED.includes(n));
    expect(order).toEqual(SKIPPED);
    const fvNames = steps("full-validation").map((s) => s.name);
    expect(fvNames.indexOf("Verify exact checkout")).toBeGreaterThanOrEqual(0);
    expect(fvNames.indexOf("Verify exact checkout")).toBeLessThan(fvNames.indexOf("Setup pnpm"));
    const checkout = steps("full-validation")[0];
    expect(checkout?.with.ref).toBe("${{ inputs.source_sha }}");
    expect(checkout?.with["persist-credentials"]).toBe(false);
  });

  it("nothing on the deploy path waits for full-validation, but record does", () => {
    for (const job of ["build", "publish", "fast-publish"]) {
      expect(needsOf(job), job).not.toContain("full-validation");
    }
    expect(needsOf("record")).toContain("full-validation");
    expect(String(doc.jobs.record.if)).toBe(
      "${{ !cancelled() && ((needs.publish.result == 'success' && needs.publish.outputs.deployed == 'true') || (needs.fast-publish.result == 'success' && needs.fast-publish.outputs.deployed == 'true')) && (needs.full-validation.result == 'success' || needs.full-validation.result == 'skipped') }}",
    );
  });

  it("only theme-on-demand passes attested_tree", () => {
    const dir = join(getRepoRoot(), ".github/workflows");
    const passers = readdirSync(dir)
      .filter((f) => f.endsWith(".yml"))
      .filter((f) => /^\s+attested_tree:/m.test(readFileSync(join(dir, f), "utf-8")))
      .sort();
    expect(passers).toEqual(["pages-release.yml", "theme-on-demand.yml"]);
    const caller = readWorkflow("theme-on-demand.yml");
    expect(caller.jobs.release.with.attested_tree).toBe(
      "${{ needs.promote.outputs.validated_tree }}",
    );
  });
});
