/**
 * #601 (#570 PR-A): the release reuses the web build that promote validated
 * instead of building it again. Pins the safety shape:
 *  - only theme-on-demand exports, uploads and passes the build;
 *  - pages-release uses it only when the attestation holds, and verifies it
 *    against the exact-SHA checkout (contents: read) before the marker;
 *  - otherwise the build job builds from git exactly as before;
 *  - full-validation compares the reused build with its independent rebuild.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import { readWorkflow, type YamlDoc } from "./helpers.js";

const release = readWorkflow("pages-release.yml");
const caller = readWorkflow("theme-on-demand.yml");
const REUSE = "needs.validate.outputs.attested == 'true' && inputs.attested_web_artifact != ''";
const steps = (doc: YamlDoc, job: string): YamlDoc[] => doc.jobs[job].steps as YamlDoc[];
const names = (doc: YamlDoc, job: string): string[] => steps(doc, job).map((s) => s.name);
const byName = (doc: YamlDoc, job: string, name: string): YamlDoc | undefined =>
  steps(doc, job).find((s) => s.name === name);

describe("reused web build (#601)", () => {
  it("pages-release takes an optional attested_web_artifact input", () => {
    const input = release.on.workflow_call.inputs.attested_web_artifact;
    expect(input.required).toBe(false);
    expect(input.default).toBe("");
  });

  it("build reuses the artifact only when attested, verifies it, else builds from git", () => {
    const order = names(release, "build");
    const reuseSteps = [
      "Check the reused web build name",
      "Download the promoter's web build",
      "Verify the reused web build against this checkout",
    ];
    for (const name of reuseSteps) {
      expect(byName(release, "build", name)?.if, name).toBe(REUSE);
    }
    expect(byName(release, "build", "Build apps/web")?.if).toBe(
      "needs.validate.outputs.attested != 'true' || inputs.attested_web_artifact == ''",
    );
    const verify = String(byName(release, "build", reuseSteps[2] as string)?.run);
    expect(verify).toContain('verify-web-artifact apps/web/out "$SOURCE_SHA" "$ATTESTED_TREE"');
    expect(String(byName(release, "build", reuseSteps[0] as string)?.run)).toContain(
      "^promote-web-[0-9]+-[0-9]+$",
    );
    // checkout -> name check -> download -> verify -> marker -> validate local
    const i = (n: string) => order.indexOf(n);
    expect(i("Checkout validated exact source SHA")).toBeLessThan(i(reuseSteps[0] as string));
    expect(i(reuseSteps[0] as string)).toBeLessThan(i(reuseSteps[1] as string));
    expect(i(reuseSteps[1] as string)).toBeLessThan(i(reuseSteps[2] as string));
    expect(i(reuseSteps[2] as string)).toBeLessThan(i("Write deterministic deployment marker"));
    expect(i("Build apps/web")).toBeLessThan(i("Write deterministic deployment marker"));
    expect(i("Write deterministic deployment marker")).toBeLessThan(
      i("Validate local Pages bundle"),
    );
    expect(release.jobs.build.permissions).toEqual({ contents: "read" });
    expect(release.jobs.build.needs).toBe("validate");
  });

  it("full-validation compares its independent rebuild with the reused build", () => {
    const order = names(release, "full-validation");
    const cmp = "Compare the independent rebuild with the reused web build";
    expect(byName(release, "full-validation", cmp)?.if).toBe("inputs.attested_web_artifact != ''");
    expect(String(byName(release, "full-validation", cmp)?.run)).toContain("compare-rebuild");
    expect(order.indexOf("Build web")).toBeLessThan(order.indexOf(cmp));
  });

  it("theme-on-demand exports, uploads and passes the validated build", () => {
    const promote = caller.jobs.promote;
    const step = steps(caller, "promote").find((s) => s.id === "promote");
    expect(step.env.PAPERPILOT_PROMOTE_WEB_OUT).toBe("${{ runner.temp }}/web-out");
    const upload = steps(caller, "promote").find(
      (s) => s.name === "Upload the validated web build",
    );
    expect(upload.if).toBe("steps.promote.outputs.changed == 'true'");
    expect(upload.with.name).toBe("promote-web-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(upload.with.path).toBe("${{ runner.temp }}/web-out");
    expect(upload.with["if-no-files-found"]).toBe("error");
    expect(promote.outputs.web_artifact).toBe(
      "${{ steps.promote.outputs.changed == 'true' && format('promote-web-{0}-{1}', github.run_id, github.run_attempt) || '' }}",
    );
    expect(caller.jobs.release.with.attested_web_artifact).toBe(
      "${{ needs.promote.outputs.web_artifact }}",
    );
  });

  it("only theme-on-demand passes attested_web_artifact", () => {
    const dir = join(getRepoRoot(), ".github/workflows");
    const passers = readdirSync(dir)
      .filter((f) => f.endsWith(".yml"))
      .filter((f) => /^\s+attested_web_artifact:/m.test(readFileSync(join(dir, f), "utf-8")))
      .sort();
    expect(passers).toEqual(["pages-release.yml", "theme-on-demand.yml"]);
  });
});
