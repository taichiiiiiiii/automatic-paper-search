/**
 * Inventory checks for the P5 staged workflows (docs/migration/p5-plan.md
 * §2 A7): the exact 12 files exist under the staged directory (nothing
 * missing, nothing extra), the composite action exists, and `tests.yml`
 * keeps the file name + job id (`test`) branch-protection may require
 * (R17), plus its push branches.
 */
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  compositeActionPath,
  EXPECTED_WORKFLOW_FILES,
  jobsOf,
  listWorkflowFiles,
  readCompositeAction,
  readWorkflow,
} from "./helpers.js";

describe("staged workflow inventory", () => {
  it("contains exactly the files the plan names (12 + R2-6 regen-retry.yml), nothing more or less", () => {
    expect(listWorkflowFiles()).toEqual(EXPECTED_WORKFLOW_FILES);
  });
});

describe("composite action", () => {
  it("setup-pnpm/action.yml exists", () => {
    expect(existsSync(compositeActionPath())).toBe(true);
  });

  it("is a composite action using Node 24 setup-node, corepack enable, then a frozen-lockfile install", () => {
    const action = readCompositeAction();
    expect(action.runs.using).toBe("composite");
    const steps: Array<Record<string, unknown>> = action.runs.steps;
    // #812: both setup-node calls (the plain one and the pnpm-cache one) pin
    // the Node major CI runs. Pinned by value, not just by presence: the
    // version lives in this one shared action, so a drift here silently moves
    // every workflow that uses it (tests, e2e, lighthouse, pages-release).
    // Compared as the exact quoted string: an unquoted `24.0` would parse as
    // the number 24 (not equal to "24") and resolve to a 24.0.x below the
    // jsdom engines floor.
    const nodeVersions = steps
      .filter((s) => typeof s.uses === "string" && s.uses.startsWith("actions/setup-node@"))
      .map((s) => (s.with as Record<string, unknown> | undefined)?.["node-version"]);
    expect(nodeVersions).toEqual(["24", "24"]);
    const runSteps = steps.filter((s): s is { run: string } => typeof s.run === "string");
    expect(runSteps.some((s) => s.run.includes("corepack enable"))).toBe(true);
    expect(runSteps.some((s) => s.run.includes("pnpm install --frozen-lockfile"))).toBe(true);
  });
});

describe("stage0-s2-probe.yml (calls setup-node directly, not the shared action)", () => {
  it("pins the same Node major as the shared action (24)", () => {
    const doc = readWorkflow("stage0-s2-probe.yml");
    const nodeVersions = jobsOf(doc)
      .flatMap(
        ([, job]) => (Array.isArray(job?.steps) ? job.steps : []) as Array<Record<string, unknown>>,
      )
      .filter((s) => typeof s.uses === "string" && s.uses.startsWith("actions/setup-node@"))
      .map((s) => (s.with as Record<string, unknown> | undefined)?.["node-version"]);
    expect(nodeVersions).toEqual(["24"]);
  });
});

describe("tests.yml (R17: required-check name stability)", () => {
  const doc = readWorkflow("tests.yml");

  it('keeps the job id "test"', () => {
    const jobIds = jobsOf(doc).map(([id]) => id);
    expect(jobIds).toContain("test");
  });

  it("triggers on push to develop and main", () => {
    expect(doc.on.push.branches).toEqual(["develop", "main"]);
  });

  it("also triggers on pull_request and workflow_dispatch", () => {
    expect(Object.keys(doc.on)).toEqual(
      expect.arrayContaining(["pull_request", "push", "workflow_dispatch"]),
    );
  });
});
