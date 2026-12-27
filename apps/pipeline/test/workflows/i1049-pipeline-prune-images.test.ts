/**
 * #1049: pipeline-prune-images.yml removes old pipeline Container images.
 * Pinned here: dispatch only (no schedule, no caller), dry run by default,
 * deletion only when the `delete` input is true, its OWN concurrency group
 * (sharing pipeline-deploy's would let a prune dispatch cancel a PENDING
 * deploy: GitHub keeps one pending run per group), the same environment and
 * the same single Cloudflare token (no other secret), read-only job
 * permissions (`actions: read` only to list pipeline-deploy runs, handed to
 * the CLI step alone as github.token), develop only, pinned actions, inputs
 * only through env, and no secret or variable write. The two run steps are executed with a fake pnpm.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterAll, describe, expect, it } from "vitest";
import { allUsesStrings, listWorkflowFiles, readWorkflow, type YamlDoc } from "./helpers.js";

const root = getRepoRoot();
const FILE = "pipeline-prune-images.yml";
const text = readFileSync(join(root, ".github/workflows", FILE), "utf8");
const doc = readWorkflow(FILE);
const deployDoc = readWorkflow("pipeline-deploy.yml");
const job = doc.jobs.prune as YamlDoc;
const steps = job.steps as YamlDoc[];
const stepNamed = (part: string): YamlDoc => {
  const s = steps.find((x) => String(x.name ?? "").includes(part));
  if (!s) throw new Error(`no step named *${part}*`);
  return s;
};
const scratch = mkdtempSync(join(tmpdir(), "pp-1049-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("pipeline-prune-images.yml (#1049)", () => {
  it("is dispatch-only: no schedule, push, workflow_run or workflow_call", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    expect(text).not.toMatch(
      /^\s*(push|schedule|pull_request|workflow_run|workflow_call|repository_dispatch):/m,
    );
  });

  it("nothing calls it: no other workflow names it or the CLI", () => {
    for (const f of listWorkflowFiles()) {
      if (f === FILE) continue;
      const t = readFileSync(join(root, ".github/workflows", f), "utf8");
      expect(t, f).not.toContain("pipeline-prune-images");
      expect(t, f).not.toContain("pruneCli");
    }
  });

  it("has a boolean `delete` input that defaults to false (dry run) and a bounded max_delete", () => {
    expect(doc.on.workflow_dispatch.inputs.delete).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(doc.on.workflow_dispatch.inputs.max_delete).toMatchObject({
      type: "string",
      default: "5",
    });
    expect(Object.keys(doc.on.workflow_dispatch.inputs).sort()).toEqual(["delete", "max_delete"]);
  });

  it("has its own concurrency group, never pipeline-deploy's, and never cancels a run", () => {
    expect(doc.concurrency).toEqual({
      group: "pipeline-prune-images",
      "cancel-in-progress": false,
    });
    // A shared group would let a prune dispatch cancel a pending deploy.
    expect(doc.concurrency.group).not.toContain("pipeline-deploy");
    expect(JSON.stringify(deployDoc.concurrency.group)).toContain("pipeline-deploy");
    expect(JSON.stringify(deployDoc.concurrency.group)).not.toContain("pipeline-prune-images");
    expect(deployDoc.concurrency["cancel-in-progress"]).toBe(false);
  });

  it("runs on develop only, in pipeline-deploy's environment, read-only, with a timeout", () => {
    expect(Object.keys(doc.jobs)).toEqual(["prune"]);
    expect(job.if).toBe("github.ref == 'refs/heads/develop'");
    expect(job.environment).toEqual({ name: "cloudflare-pipeline-deploy" });
    expect(job.environment).toEqual((deployDoc.jobs.deploy as YamlDoc).environment);
    expect(doc.permissions).toEqual({});
    // actions: read lets the CLI list pipeline-deploy runs (the busy check); nothing writes.
    expect(job.permissions).toEqual({ contents: "read", actions: "read" });
    expect(text).not.toMatch(/:\s*write\b/);
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
  });

  it("uses the deploy token and no other secret, and does not widen anything", () => {
    const secrets = [...text.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);
    expect(new Set(secrets)).toEqual(new Set(["CLOUDFLARE_PIPELINE_DEPLOY_TOKEN"]));
    expect(text).not.toMatch(/\bvars\./);
    expect(text).not.toMatch(/gh (secret|variable|api)|secret (put|delete|bulk)/);
    expect(JSON.stringify(job.env)).not.toContain("secrets.");
    expect(job.permissions).not.toHaveProperty("id-token");
  });

  it("pins every action to a full commit SHA and checks out without credentials", () => {
    for (const uses of allUsesStrings(doc)) {
      expect(uses.startsWith("./") || /@[0-9a-f]{40}$/.test(uses.split(" ")[0] ?? "")).toBe(true);
    }
    expect(stepNamed("Checkout").with).toEqual({ "persist-credentials": false });
  });

  it("passes inputs to the shell only through env", () => {
    for (const s of steps) expect(String(s.run ?? "")).not.toContain("${{");
  });

  const checkStep = (): string => String(stepNamed("Check the inputs").run);
  const prune = (): string => String(stepNamed("List the images").run);

  function runStep(script: string, env: Record<string, string>, pnpmBody?: string) {
    const dir = mkdtempSync(join(scratch, "s-"));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "pnpm.log");
    const summary = join(dir, "summary.md");
    writeFileSync(summary, "");
    writeFileSync(
      join(bin, "pnpm"),
      `#!/bin/bash\nprintf '%s\\n' "$*" >> "${log}"\n${pnpmBody ?? 'echo "WOULD DELETE 0"'}\n`,
    );
    chmodSync(join(bin, "pnpm"), 0o755);
    const r = spawnSync("bash", ["-c", script], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, GITHUB_STEP_SUMMARY: summary, ...env },
    });
    let called = "";
    try {
      called = readFileSync(log, "utf8");
    } catch {
      called = "";
    }
    return { status: r.status, called, summary: readFileSync(summary, "utf8"), stdout: r.stdout };
  }

  it("dry run (delete=false): the CLI is called WITHOUT --delete (guard: default off)", () => {
    const r = runStep(prune(), { DELETE: "false", MAX_DELETE: "5", CLOUDFLARE_API_TOKEN: "t" });
    expect(r.status).toBe(0);
    expect(r.called.trim()).toBe(
      "exec tsx apps/pipeline/src/containerImages/pruneCli.ts --max-delete 5",
    );
    expect(r.called).not.toContain("--delete");
    expect(r.summary).toContain("WOULD DELETE 0");
  });

  it("delete=true: the CLI gets --delete and the cap", () => {
    const r = runStep(prune(), { DELETE: "true", MAX_DELETE: "3", CLOUDFLARE_API_TOKEN: "t" });
    expect(r.status).toBe(0);
    expect(r.called.trim()).toBe(
      "exec tsx apps/pipeline/src/containerImages/pruneCli.ts --max-delete 3 --delete",
    );
  });

  it("any other value of delete does not delete", () => {
    for (const v of ["", "True", "1", "yes", "false"]) {
      const r = runStep(prune(), { DELETE: v, MAX_DELETE: "5", CLOUDFLARE_API_TOKEN: "t" });
      expect(r.called, v).not.toContain("--delete");
    }
  });

  it("a failing CLI fails the step (a refusal is red, never silent)", () => {
    const r = runStep(
      prune(),
      { DELETE: "true", MAX_DELETE: "5", CLOUDFLARE_API_TOKEN: "t" },
      "echo 'refused: an instance is running'; exit 1",
    );
    expect(r.status).not.toBe(0);
  });

  it("max_delete outside 1..20 or not a number fails before anything runs (guard: input check)", () => {
    for (const v of ["0", "21", "100", "-1", "x", "", "5; echo hi", "05x", "1 2"]) {
      const r = runStep(checkStep(), { MAX_DELETE: v, CLOUDFLARE_API_TOKEN: "t" });
      expect(r.status, JSON.stringify(v)).not.toBe(0);
    }
    for (const v of ["1", "5", "20", "07"]) {
      expect(runStep(checkStep(), { MAX_DELETE: v, CLOUDFLARE_API_TOKEN: "t" }).status, v).toBe(0);
    }
  });

  it("a missing token fails before anything runs", () => {
    expect(runStep(checkStep(), { MAX_DELETE: "5", CLOUDFLARE_API_TOKEN: "" }).status).not.toBe(0);
  });

  it("the GitHub token (actions: read) reaches only the CLI step, as github.token", () => {
    const withGh = steps.filter((s) => JSON.stringify(s).includes("github.token"));
    expect(withGh.map((s) => s.name)).toEqual([stepNamed("List the images").name]);
    expect(stepNamed("List the images").env.GITHUB_TOKEN).toBe("${{ github.token }}");
    expect(text.match(/GITHUB_TOKEN/g)).toHaveLength(1);
    expect(text).not.toContain("secrets.GITHUB_TOKEN");
  });

  it("the token reaches only the CLI step and the check step, as CLOUDFLARE_API_TOKEN", () => {
    const withToken = steps.filter((s) => JSON.stringify(s.env ?? {}).includes("secrets."));
    expect(withToken.map((s) => s.name)).toEqual([
      stepNamed("Check the inputs").name,
      stepNamed("List the images").name,
    ]);
    for (const s of withToken) {
      expect(s.env.CLOUDFLARE_API_TOKEN).toBe("${{ secrets.CLOUDFLARE_PIPELINE_DEPLOY_TOKEN }}");
    }
  });
});
