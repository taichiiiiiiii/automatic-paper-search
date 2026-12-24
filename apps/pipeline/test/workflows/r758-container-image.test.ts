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
    // #758 hardening: everything the image build reads triggers it.
    for (const p of [
      "pnpm-workspace.yaml",
      "tsconfig.base.json",
      "packages/core/**",
      "apps/pipeline/src/lineage/theme/cli.ts",
      "pnpm-lock.yaml",
      "package.json",
    ]) {
      expect(doc.on.pull_request.paths).toContain(p);
    }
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
    for (const name of ["'.dev.vars*'", "'.npmrc'", "'*.pem'"])
      expect(runs).toContain(`-name ${name}`);
    expect(runs).toMatch(/--network none "\$IMAGE" > cli\.log/);
    expect(runs).toContain("--offline");
  });

  it("#817 L1: runs the exact container.start() command (built from the source) as USER node with no network", () => {
    const step = doc.jobs.build.steps.find((s: { name?: string }) =>
      (s.name ?? "").includes("exact Container start() command"),
    ) as { run: string } | undefined;
    expect(step).toBeDefined();
    const run = (step as { run: string }).run;
    // the command comes from pipelineEntrypoint() itself, not a copy
    expect(run).toContain('import("./apps/api/src/pipeline/container-env.ts")');
    expect(run).toContain("m.pipelineEntrypoint({");
    // both docker runs: no network, USER node
    const dockerRuns = run.split("\n").filter((l) => l.includes("docker run"));
    expect(dockerRuns).toHaveLength(2);
    for (const l of dockerRuns) {
      expect(l).toContain("--network none");
      expect(l).toContain("--user node");
    }
    expect(run).toContain('--entrypoint "${argv[0]}" "$IMAGE"');
    expect(run).toContain('"${argv[@]:1}"');
    expect(run).toContain('test "$code" = "2"');
    // a change to the command or the egress module it imports re-runs it
    expect(doc.on.pull_request.paths).toContain("apps/api/src/pipeline/container-env.ts");
    expect(doc.on.pull_request.paths).toContain("apps/api/src/egress/**");
  });

  it("#841: the start command is the run wrapper; its one summary line carries the CLI's exit code", () => {
    const step = doc.jobs.build.steps.find((s: { name?: string }) =>
      (s.name ?? "").includes("exact Container start() command"),
    ) as { run: string };
    expect(step.run).toContain(
      `grep -E '^[A-Z_]+ \\{"schema":"pipeline-run-summary-v1","exitCode":2,' start.log`,
    );
    expect(doc.on.pull_request.paths).toContain(
      "apps/pipeline/src/lineage/theme/containerRunCli.ts",
    );
    expect(dockerfile).toContain(
      'CMD ["node", "--import", "tsx", "apps/pipeline/src/lineage/theme/containerRunCli.ts"]',
    );
  });
});

describe("container-image.yml: embedding numbers (#860)", () => {
  const doc = readWorkflow("container-image.yml");

  it("checks the image's vectors against the runner reference, no network, as USER node", () => {
    const step = doc.jobs.build.steps.find((s: { name?: string }) =>
      (s.name ?? "").includes("Embedding numbers match the runner reference"),
    ) as { run: string } | undefined;
    expect(step).toBeDefined();
    const run = (step as { run: string }).run;
    expect(run).toContain("set -euo pipefail");
    expect(run).toMatch(
      /docker run --rm --network none --user node --entrypoint node "\$IMAGE" \\\n\s+--import tsx apps\/pipeline\/src\/lineage\/theme\/embeddingReferenceCli\.ts --check/,
    );
    expect(run).not.toContain("|| true\n          docker");
    for (const p of [
      "apps/pipeline/src/lineage/theme/embeddingReferenceCli.ts",
      "apps/pipeline/src/lineage/theme/topicEmbeddingReference-v3.json",
      "apps/pipeline/src/lineage/theme/embeddingDrift.ts",
    ])
      expect(doc.on.pull_request.paths).toContain(p);
    // #902: the branch-only reference/probe jobs (runbook 埋め込みの参照ベクトル)
    // never reach develop.
    expect(Object.keys(doc.jobs)).toEqual(["build"]);
    // after the image is built, before the start() command smoke
    const names = doc.jobs.build.steps.map((s: { name?: string }) => s.name ?? "");
    const at = names.findIndex((n: string) => n.includes("Embedding numbers"));
    expect(at).toBeGreaterThan(names.indexOf("Build (not pushed)"));
  });

  it("the reference is not dropped by the image's .dockerignore", () => {
    expect(dockerignore).not.toMatch(/^apps\/pipeline\/src/m);
    expect(dockerignore).not.toMatch(/^\*\*\/\*\.json/m);
    expect(dockerfile).toContain("COPY apps apps");
  });
});

describe("docker/pipeline/Dockerfile (#758)", () => {
  it("pins the base by digest, installs the frozen lockfile and drops root", () => {
    expect(dockerfile).toMatch(/^ARG NODE_IMAGE=node:24-bookworm-slim@sha256:[0-9a-f]{64}$/m);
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
    for (const re of [/^\*\*\/\.dev\.vars\*$/m, /^\*\*\/\.npmrc$/m, /^\*\*\/\*\.pem$/m]) {
      expect(dockerignore).toMatch(re);
    }
  });

  it("#758 hardening: no floating `# syntax=` frontend; pnpm pinned with its sha512", () => {
    expect(dockerfile).not.toMatch(/^#\s*syntax=/m);
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(pkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}$/);
  });

  it("#758 hardening: the CA trust lives in ENTRYPOINT (container.start must not override it)", () => {
    expect(dockerfile).toMatch(/^ENTRYPOINT \["\/usr\/local\/bin\/paperpilot-entrypoint"\]$/m);
    const entry = readFileSync(join(root, "docker/pipeline/entrypoint.sh"), "utf8");
    expect(entry).toContain("NODE_EXTRA_CA_CERTS");
    expect(entry).toContain("/etc/cloudflare/certs/cloudflare-containers-ca.crt");
  });

  it("#892: tini is PID 1 behind the entrypoint (orphans are reaped), proven in the image", () => {
    expect(dockerfile).toMatch(/apt-get install -y --no-install-recommends git tini/);
    const entry = readFileSync(join(root, "docker/pipeline/entrypoint.sh"), "utf8");
    expect(entry).toMatch(
      /if \[ "\$\$" = 1 \] && \[ -x \/usr\/bin\/tini \]; then\n\s+exec \/usr\/bin\/tini -- "\$@"/,
    );
    // the CA export comes first, so the run wrapper still inherits it
    expect(entry.indexOf("NODE_EXTRA_CA_CERTS=")).toBeLessThan(entry.indexOf("tini"));
    const wf = readFileSync(join(root, ".github/workflows/container-image.yml"), "utf8");
    expect(wf).toContain("PID 1 reaps orphans behind the entrypoint (#892)");
    expect(wf).toMatch(/comm === "tini" && zombies\.length === 0/);
  });
});
