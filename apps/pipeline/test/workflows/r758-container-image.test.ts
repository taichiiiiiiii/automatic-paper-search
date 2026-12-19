/**
 * #758 (design 56 stage 2 PR2): the pipeline image workflow builds on PRs
 * only, never pushes or logs in to a registry, holds no secret, and keeps
 * the stage 2 acceptance (4) checks (no credential in env / history / files,
 * non-root) plus the no-network smoke.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import { readWorkflow } from "./helpers.js";

const root = getRepoRoot();
const text = readFileSync(join(root, ".github/workflows/container-image.yml"), "utf8");
const dockerfile = readFileSync(join(root, "docker/pipeline/Dockerfile"), "utf8");
const dockerignore = readFileSync(join(root, ".dockerignore"), "utf8");

describe("container-image.yml (#758)", () => {
  const doc = readWorkflow("container-image.yml");

  it("runs on PRs touching the image and on dispatch only, with a read-only token", () => {
    expect(Object.keys(doc.on).sort()).toEqual(["pull_request", "workflow_dispatch"]);
    expect(doc.on.pull_request.paths).toContain("docker/pipeline/**");
    expect(doc.permissions).toEqual({});
    expect(doc.jobs.build.permissions).toEqual({ contents: "read" });
  });

  it("never pushes, logs in or reads a secret", () => {
    expect(text).not.toMatch(/docker (push|login)/);
    expect(text).not.toMatch(/secrets\./);
    expect(text).not.toMatch(/--push|push:\s*true/);
  });

  it("keeps the acceptance (4) checks and the no-network smoke", () => {
    const runs = doc.jobs.build.steps.map((s: { run?: string }) => s.run ?? "").join("\n");
    expect(runs).toMatch(/--entrypoint id "\$IMAGE" -u/);
    expect(runs).toContain(".Config.Env");
    expect(runs).toContain("docker history");
    expect(runs).toContain("-name '.env'");
    expect(runs).toMatch(/--network none "\$IMAGE" > cli\.log/);
    expect(runs).toContain("--offline");
  });
});

describe("docker/pipeline/Dockerfile (#758)", () => {
  it("pins the base by digest, installs the frozen lockfile and drops root", () => {
    expect(dockerfile).toMatch(/node:22-[a-z-]+@sha256:[0-9a-f]{64}/);
    expect(dockerfile).toContain("pnpm install --frozen-lockfile");
    expect(dockerfile).toMatch(/^USER node$/m);
  });

  it("takes no credential as ARG/ENV and copies no .env", () => {
    for (const line of dockerfile.split("\n")) {
      if (/^\s*(ARG|ENV)\b/.test(line) || /^\s{4}[A-Z_]+=/.test(line)) {
        expect(line).not.toMatch(/KEY|TOKEN|SECRET|PASSWORD/);
      }
    }
    expect(dockerfile).not.toMatch(/COPY[^\n]*\.env/);
    expect(dockerignore).toMatch(/^\*\*\/\.env$/m);
    expect(dockerignore).toMatch(/^\*\*\/\.env\.\*$/m);
    expect(dockerignore).toMatch(/^data\/\*$/m);
  });
});
