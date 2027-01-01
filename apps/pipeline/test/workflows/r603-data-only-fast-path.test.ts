/**
 * #603 (#570 PR-C, user decisions D1/D2 2026-12-02): the data-only fast path.
 * Pins the safety shape of the workflows:
 *  - only theme-on-demand@develop with an attested tree, an attested web
 *    build and a data-only base can take it (job-level if), besides a push of
 *    the Publisher App (#1148, i1148-app-fast-publish.test.ts);
 *  - fast-publish re-checks the tree and the known-good base (mismatch ->
 *    eligible=false -> the full path runs), runs the data-only check, the
 *    three audits and the web-build verification BEFORE the deploy;
 *  - the reader checks precede the deploy; the secrets reach only the deploy
 *    and deployment-id steps;
 *  - the full path is skipped only when fast-publish was eligible, and a
 *    failed fast-publish never falls through to a second deploy;
 *  - full-validation runs after a fast publish and record waits for it;
 *  - theme-on-demand looks up the known-good base, passes data_only_base
 *    only for a data-only promote, and alerts loudly (D2) when the full
 *    validation fails after the publish.
 */
import { describe, expect, it } from "vitest";
import { readWorkflow, readWorkflowRawText, withoutAdmitGuard, type YamlDoc } from "./helpers.js";

const release = readWorkflow("pages-release.yml");
const caller = readWorkflow("theme-on-demand.yml");
const fast = release.jobs["fast-publish"];
const steps = fast.steps as YamlDoc[];
const names = steps.map((s) => s.name);
const ELIGIBLE = "steps.eligible.outputs.eligible == 'true'";
const DEPLOYABLE = "steps.freshness.outputs.deployable == 'true'";

describe("fast-publish job (#603)", () => {
  it("is limited to the attested theme-on-demand caller on develop with a data-only base", () => {
    const cond = String(fast.if).replace(/\s+/g, " ").trim();
    expect(cond).toBe(
      "github.ref == 'refs/heads/develop' && ((inputs.data_only_base != '' && inputs.attested_tree != '' && inputs.attested_web_artifact != '' && github.workflow_ref == format('{0}/.github/workflows/theme-on-demand.yml@refs/heads/develop', github.repository)) || (inputs.data_only_base == '' && inputs.attested_tree == '' && inputs.attested_web_artifact == '' && github.event_name == 'push' && github.actor == 'paperpilot-publisher-taichiiiiiiii[bot]' && github.workflow_ref == format('{0}/.github/workflows/pages.yml@refs/heads/develop', github.repository)))",
    );
    expect(fast.needs).toBeUndefined();
    expect(fast.environment).toEqual({ name: "cloudflare-pages-deploy" });
    expect(fast.permissions).toEqual({ contents: "read", deployments: "read" });
    const input = release.on.workflow_call.inputs.data_only_base;
    expect(input.required).toBe(false);
    expect(input.default).toBe("");
  });

  it("decides eligibility from the checkout tree and a fresh known-good lookup", () => {
    const run = String(steps.find((s) => s.id === "eligible")?.run);
    expect(run).toContain("git rev-parse 'HEAD^{tree}'");
    expect(run).toContain('"$actual" != "$ATTESTED_TREE"');
    expect(run).toContain('"$KNOWN_GOOD" != "$DATA_ONLY_BASE"');
    expect(steps.find((s) => s.id === "known_good")?.run).toContain("cli.ts known-good");
    expect(names.indexOf("Verify exact checkout")).toBeLessThan(
      names.indexOf("Decide whether the data-only path applies"),
    );
  });

  it("a missing promoter web build makes the release take the full path, not fail", () => {
    const dl = steps.find((s) => s.id === "fast_download");
    expect(dl?.name).toBe("Download the promoter's web build");
    expect(dl?.["continue-on-error"]).toBe(true);
    expect(withoutAdmitGuard(dl?.if)).toBe("inputs.data_only_base != ''");
    expect(names.indexOf("Download the promoter's web build")).toBeLessThan(
      names.indexOf("Decide whether the data-only path applies"),
    );
    const decide = steps.find((s) => s.id === "eligible");
    expect(decide?.env.DOWNLOAD).toBe("${{ steps.fast_download.outcome }}");
    expect(String(decide?.run)).toContain('"$DOWNLOAD" != "success"');
  });

  it("runs the reader checks before the deploy, all gated on eligibility", () => {
    const before = [
      // #643: the five read-only checks run side by side in one step.
      "Reader checks in parallel (data-only, seed audit, quality audit, search index, web build)",
      "Write deterministic deployment marker",
      "Assert the marker matches before validating the bundle",
      "Validate local Pages bundle",
      "Reject stale release before deployment",
    ];
    const deploy = names.indexOf("Deploy to Cloudflare Pages");
    let last = names.indexOf("Decide whether the data-only path applies");
    for (const n of before) {
      const i = names.indexOf(n);
      expect(i, n).toBeGreaterThan(last);
      expect(i, n).toBeLessThan(deploy);
      // #1148: an App push ran the same reader checks before the decision.
      expect(withoutAdmitGuard(steps[i].if), n).toBe(
        n === before[0] ? `${ELIGIBLE} && inputs.data_only_base != ''` : ELIGIBLE,
      );
      last = i;
    }
    const readers = String(steps[names.indexOf(before[0] as string)].run);
    for (const cmd of [
      'dataOnlyCheckCli.ts --base "$DATA_ONLY_BASE"',
      "auditThemeSeedsCli.ts",
      "auditLineageQualityCli.ts",
      "searchIndexCli.ts --check",
      'cli.ts verify-web-artifact apps/web/out "$SOURCE_SHA" "$ATTESTED_TREE"',
    ]) {
      expect(readers, cmd).toContain(cmd);
    }
    for (const n of [
      "Deploy to Cloudflare Pages",
      "Resolve the Cloudflare deployment id",
      "Smoke the per-deployment URL first",
      "Smoke exact deployed SHA on the production alias",
      "Upload the exact deployed bundle",
      "Mark deployed and smoked",
    ]) {
      expect(withoutAdmitGuard(steps[names.indexOf(n)].if), n).toBe(DEPLOYABLE);
    }
    expect(names.at(-1)).toBe("Mark deployed and smoked");
  });

  it("keeps the admit path set equal to the publish job's", () => {
    const admit = (job: string) =>
      (release.jobs[job].steps as YamlDoc[]).find((s) => s.id === "freshness").env.ADMIT_PATHS;
    expect(admit("fast-publish")).toBe(admit("publish"));
  });

  it("gives the Cloudflare secrets only to the deploy and deployment-id steps", () => {
    for (const s of steps) {
      const usesSecret = JSON.stringify(s.env ?? {}).includes("secrets.");
      expect(usesSecret, s.name).toBe(
        ["Deploy to Cloudflare Pages", "Resolve the Cloudflare deployment id"].includes(s.name),
      );
    }
  });
});

describe("full path, post-publish validation and record (#603)", () => {
  it("the full path runs unless fast-publish was eligible, never after a failed attested one", () => {
    expect(release.jobs.validate.needs).toBe("fast-publish");
    expect(release.jobs.validate.if).toBe(
      "${{ !cancelled() && needs.fast-publish.outputs.stale != 'true' && ((needs.fast-publish.result != 'failure' && needs.fast-publish.outputs.eligible != 'true') || (inputs.data_only_base == '' && (needs.fast-publish.result == 'failure' || needs.fast-publish.result == 'cancelled'))) }}",
    );
  });

  it("any fallback is a normal NON-attested release: full validate, build from git", () => {
    // validate runs only when fast-publish did not take the release. If a
    // data_only_base was passed, promote ran only the data-only table, so the
    // attestation must not let validate skip lint/typecheck/web build/tests.
    const attest = (release.jobs.validate.steps as YamlDoc[]).find((s) => s.id === "attest");
    expect(attest.env.DATA_ONLY_BASE).toBe("${{ inputs.data_only_base }}");
    const run = String(attest.run);
    const dataOnlyBranch = run.indexOf('if [[ -n "$DATA_ONLY_BASE" ]]; then');
    const attestedBranch = run.indexOf('elif [[ -n "$ATTESTED_TREE" ]]; then');
    expect(dataOnlyBranch).toBeGreaterThan(0);
    expect(attestedBranch).toBeGreaterThan(dataOnlyBranch);
    // attested=true is only ever set in the attested_tree branch.
    expect(run.slice(dataOnlyBranch, attestedBranch)).not.toContain("attested=true");
    expect(run.indexOf("attested=true")).toBeGreaterThan(attestedBranch);
    // Not attested -> the five heavy steps run in validate, build builds from git.
    for (const n of [
      "Lint (Biome)",
      "Typecheck",
      "Build web",
      "Full test suite with no skips",
      "No skipped tests",
    ]) {
      const step = (release.jobs.validate.steps as YamlDoc[]).find((s) => s.name === n);
      expect(withoutAdmitGuard(step?.if), n).toBe("steps.attest.outputs.attested != 'true'");
    }
    const build = (release.jobs.build.steps as YamlDoc[]).find((s) => s.name === "Build apps/web");
    expect(build?.if).toBe("steps.reuse_download.outcome != 'success'");
    const reuse = (release.jobs.build.steps as YamlDoc[]).find((s) => s.id === "reuse_download");
    expect(String(reuse?.if)).toContain("needs.validate.outputs.attested == 'true'");
    // full-validation (the post-publish copy) does not run for a fallback.
    expect(String(release.jobs["full-validation"].if)).toContain(
      "needs.validate.outputs.attested == 'true'",
    );
  });

  it("build and publish still run when fast-publish was skipped (transitive skip)", () => {
    // A skipped ancestor makes the implicit success() false; both jobs must
    // test their direct dependency explicitly.
    expect(release.jobs.build.if).toBe(
      "${{ !cancelled() && needs.validate.result == 'success' && needs.validate.outputs.stale != 'true' }}",
    );
    expect(release.jobs.publish.if).toBe(
      "${{ !cancelled() && needs.build.result == 'success' && github.ref == 'refs/heads/develop' }}",
    );
  });

  it("full-validation follows a fast publish and record waits for it", () => {
    expect(release.jobs["full-validation"].needs).toEqual(["validate", "build", "fast-publish"]);
    const fv = release.jobs["full-validation"].steps as YamlDoc[];
    const dl = fv.find((s) => s.name === "Download the deployed bundle");
    expect(dl?.with.name).toBe(
      "${{ needs.build.outputs.artifact_name || needs.fast-publish.outputs.artifact_name }}",
    );
    expect(String(release.jobs.record.if)).toContain(
      "(needs.fast-publish.result == 'success' && needs.fast-publish.outputs.deployed == 'true')",
    );
    expect(String(release.jobs.record.if)).toContain(
      "(needs.full-validation.result == 'success' || needs.full-validation.result == 'skipped')",
    );
  });
});

describe("theme-on-demand (#603)", () => {
  const promoteSteps = caller.jobs.promote.steps as YamlDoc[];

  it("looks up the known-good base before promoting and passes it to promote", () => {
    const kg = promoteSteps.findIndex((s) => s.id === "known_good");
    const pr = promoteSteps.findIndex((s) => s.id === "promote");
    expect(kg).toBeGreaterThanOrEqual(0);
    expect(kg).toBeLessThan(pr);
    expect(promoteSteps[pr].env.PAPERPILOT_PROMOTE_DATA_ONLY_BASE).toBe(
      "${{ steps.known_good.outputs.sha }}",
    );
    expect(caller.jobs.promote.permissions).toEqual({ contents: "write", deployments: "read" });
  });

  it("passes data_only_base only when promote ran the data-only table", () => {
    expect(caller.jobs.promote.outputs.data_only_base).toBe(
      "${{ steps.promote.outputs.data_only == 'true' && steps.promote.outputs.data_only_base || '' }}",
    );
    expect(caller.jobs.release.with.data_only_base).toBe(
      "${{ needs.promote.outputs.data_only_base }}",
    );
  });

  it("alerts loudly when the full validation fails after the publish (D2)", () => {
    const job = caller.jobs["post-publish-alert"];
    expect(job.needs).toBe("release");
    expect(job.permissions).toEqual({ actions: "write", issues: "read" });
    const run = String(job.steps[0].run);
    expect(run).toContain('"release / full-validation"');
    expect(run).toContain("::error title=");
    expect(run).toContain("-f status=problem -f channel=post-publish");
    expect(run).toContain("exit 1");
    expect(readWorkflowRawText("alert.yml")).toContain("post-publish)");
  });
});
