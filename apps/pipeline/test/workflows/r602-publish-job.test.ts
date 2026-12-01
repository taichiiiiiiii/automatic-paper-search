/**
 * #602 (#570 PR-B): admit, deploy and smoke are one `publish` job. Pins:
 *  - publish is gated on develop, holds the deploy environment, and the
 *    Cloudflare secrets reach only the deploy and deployment-id steps;
 *  - step order: checkout -> freshness (admit) -> artifact -> marker ->
 *    deploy -> id -> smoke (per-deployment URL, alias) -> deployed=true;
 *  - every step after the freshness check runs only when deployable;
 *  - record keys on deployed == 'true' (a stale, skipped deploy is never
 *    recorded); the non-develop refusal moved to build (no secrets there).
 */
import { describe, expect, it } from "vitest";
import { readWorkflow, type YamlDoc } from "./helpers.js";

const doc = readWorkflow("pages-release.yml");
const job = doc.jobs.publish;
const steps = job.steps as YamlDoc[];
const names = steps.map((s) => s.name);
const DEPLOYABLE = "steps.freshness.outputs.deployable == 'true'";

describe("publish job (#602)", () => {
  it("replaces admit, deploy and smoke", () => {
    for (const gone of ["admit", "deploy", "smoke"]) expect(doc.jobs[gone], gone).toBeUndefined();
    expect(job.needs).toBe("build");
    expect(job.if).toContain("github.ref == 'refs/heads/develop'");
    expect(job.environment).toEqual({ name: "cloudflare-pages-deploy" });
    expect(job.permissions).toEqual({ contents: "read" });
    // admit + deploy + smoke share one budget; the alias smoke can wait minutes.
    expect(job["timeout-minutes"]).toBe(20);
  });

  it("runs the stages in the old order", () => {
    expect(names).toEqual([
      "Checkout exact release source with branch history",
      "Reject stale release before deployment",
      "Setup pnpm",
      "Download the validated artifact",
      "Assert marker matches the requested SHA",
      "Deploy to Cloudflare Pages",
      "Resolve the Cloudflare deployment id",
      "Smoke the per-deployment URL first",
      "Smoke exact deployed SHA on the production alias",
      "Mark deployed and smoked",
    ]);
    expect(steps[0].with.ref).toBe("${{ inputs.source_sha }}");
    expect(steps[0].with["persist-credentials"]).toBe(false);
  });

  it("everything after the freshness check needs deployable", () => {
    for (const s of steps.slice(2)) expect(s.if, s.name).toBe(DEPLOYABLE);
  });

  it("Cloudflare secrets only in the deploy and deployment-id steps", () => {
    for (const s of steps) {
      const usesSecret = JSON.stringify(s.env ?? {}).includes("secrets.");
      const allowed = ["Deploy to Cloudflare Pages", "Resolve the Cloudflare deployment id"];
      expect(usesSecret, s.name).toBe(allowed.includes(s.name));
    }
  });

  it("record keys on a real deploy, and build refuses non-develop refs first", () => {
    expect(doc.jobs.record.needs).toEqual(["build", "publish", "fast-publish", "full-validation"]);
    expect(String(doc.jobs.record.if)).toContain("needs.publish.outputs.deployed == 'true'");
    expect(job.outputs.deployed).toBe("${{ steps.done.outputs.deployed }}");
    expect(doc.jobs.build.steps[0].name).toBe("Refuse non-develop refs");
    expect(doc.on.workflow_call.outputs.cf_deployment_id.value).toBe(
      "${{ jobs.publish.outputs.cf_deployment_id || jobs.fast-publish.outputs.cf_deployment_id }}",
    );
  });

  it("keeps the workflow-level production queue (PUB-45)", () => {
    expect(doc.concurrency).toEqual({
      group: "paperpilot-pages-production",
      "cancel-in-progress": false,
      queue: "max",
    });
    expect(job.concurrency).toBeUndefined();
  });
});
