/**
 * #601 (#570 PR-A): the release reuses the web build that promote validated
 * instead of building it again. Pins the safety shape:
 *  - only theme-on-demand exports, uploads and passes the build;
 *  - pages-release uses it only when the attestation holds, and verifies it
 *    against the exact-SHA checkout (contents: read) before the marker;
 *  - otherwise (or when the artifact cannot be downloaded) the build job
 *    builds from git exactly as before;
 *  - a failed upload in promote never skips the release;
 *  - full-validation compares the deployed bundle with its independent rebuild.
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
    const check = "Check the reused web build name";
    const download = "Download the promoter's web build";
    const verify = "Verify the reused web build against this checkout";
    expect(byName(release, "build", check)?.if).toBe(REUSE);
    expect(byName(release, "build", download)?.if).toBe(REUSE);
    expect(byName(release, "build", download)?.id).toBe("reuse_download");
    expect(byName(release, "build", verify)?.if).toBe("steps.reuse_download.outcome == 'success'");
    expect(String(byName(release, "build", verify)?.run)).toContain(
      'verify-web-artifact apps/web/out "$SOURCE_SHA" "$ATTESTED_TREE"',
    );
    // A verification failure is never tolerated.
    expect(byName(release, "build", verify)?.["continue-on-error"]).toBeUndefined();
    expect(String(byName(release, "build", check)?.run)).toContain("^promote-web-[0-9]+-[0-9]+$");
    // checkout -> name check -> download -> verify -> marker -> validate local
    const i = (n: string) => order.indexOf(n);
    expect(i("Checkout validated exact source SHA")).toBeLessThan(i(check));
    expect(i(check)).toBeLessThan(i(download));
    expect(i(download)).toBeLessThan(i(verify));
    expect(i(verify)).toBeLessThan(i("Build apps/web"));
    expect(i("Build apps/web")).toBeLessThan(i("Write deterministic deployment marker"));
    expect(i("Write deterministic deployment marker")).toBeLessThan(
      i("Validate local Pages bundle"),
    );
    expect(release.jobs.build.permissions).toEqual({ contents: "read" });
    expect(release.jobs.build.needs).toBe("validate");
  });

  it("build falls back to building from git when the artifact cannot be downloaded", () => {
    // e.g. a re-run after the artifact's retention, or a failed upload.
    const download = byName(release, "build", "Download the promoter's web build");
    expect(download?.["continue-on-error"]).toBe(true);
    const build = byName(release, "build", "Build apps/web");
    // skipped (not attested / no artifact) or failed download -> build from git
    expect(build?.if).toBe("steps.reuse_download.outcome != 'success'");
    const run = String(build?.run);
    expect(run.indexOf("rm -rf apps/web/out")).toBeGreaterThanOrEqual(0);
    expect(run.indexOf("rm -rf apps/web/out")).toBeLessThan(
      run.indexOf("pnpm --filter @paperpilot/web build"),
    );
  });

  it("full-validation compares its independent rebuild with the deployed bundle", () => {
    const order = names(release, "full-validation");
    const check = "Check the deployed bundle name";
    const download = "Download the deployed bundle";
    const cmp = "Compare the independent rebuild with the deployed bundle";
    for (const n of [check, download, cmp]) {
      expect(byName(release, "full-validation", n)?.if, n).toBe(
        // #1148: an App push has no promoter's build, its bundle is compared as well.
        "inputs.attested_web_artifact != '' || needs.fast-publish.outputs.deployed == 'true'",
      );
    }
    const gate = String(byName(release, "full-validation", check)?.run);
    expect(gate).toContain("^promote-web-[0-9]+-[0-9]+$");
    expect(gate).toContain("^cf-pages-[0-9a-f]{40}$");
    expect(gate).toContain('"cf-pages-$SOURCE_SHA"');
    expect(byName(release, "full-validation", download)?.with.name).toBe(
      "${{ needs.build.outputs.artifact_name || needs.fast-publish.outputs.artifact_name }}",
    );
    expect(String(byName(release, "full-validation", cmp)?.run)).toContain(
      'compare-rebuild "$DEPLOYED" apps/web/out',
    );
    expect(release.jobs["full-validation"].needs).toEqual(["validate", "build", "fast-publish"]);
    expect(order.indexOf("Build web")).toBeLessThan(order.indexOf(cmp));
    expect(order.indexOf(check)).toBeLessThan(order.indexOf(download));
    expect(order.indexOf(download)).toBeLessThan(order.indexOf(cmp));
  });

  it("theme-on-demand exports, uploads and passes the validated build", () => {
    const promote = caller.jobs.promote;
    const step = steps(caller, "promote").find((s) => s.id === "promote");
    expect(step.env.PAPERPILOT_PROMOTE_WEB_OUT).toBe("${{ runner.temp }}/web-out");
    const upload = steps(caller, "promote").find(
      (s) => s.name === "Upload the validated web build",
    );
    expect(upload.if).toBe("steps.promote.outputs.changed == 'true'");
    expect(upload.id).toBe("upload_web");
    expect(upload.with.name).toBe("promote-web-${{ github.run_id }}-${{ github.run_attempt }}");
    expect(upload.with.path).toBe("${{ runner.temp }}/web-out");
    expect(upload.with["if-no-files-found"]).toBe("error");
    expect(upload.with["retention-days"]).toBe(3);
    expect(caller.jobs.release.with.attested_web_artifact).toBe(
      "${{ needs.promote.outputs.web_artifact }}",
    );
  });

  it("a failed upload after the push does not skip the release; it only clears web_artifact", () => {
    const upload = steps(caller, "promote").find(
      (s) => s.name === "Upload the validated web build",
    );
    expect(upload["continue-on-error"]).toBe(true);
    // The upload runs after the push (the commit is already on develop).
    const order = steps(caller, "promote").map((s) => s.id ?? s.name);
    expect(order.indexOf("promote")).toBeLessThan(order.indexOf("upload_web"));
    expect(caller.jobs.promote.outputs.web_artifact).toBe(
      "${{ steps.upload_web.outcome == 'success' && format('promote-web-{0}-{1}', github.run_id, github.run_attempt) || '' }}",
    );
    expect(caller.jobs.release.if).toBe("needs.promote.outputs.changed == 'true'");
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
