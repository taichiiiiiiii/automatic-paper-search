/**
 * #819 (design 56 stage 2, after #817): pipeline-deploy.yml deploys the
 * pipeline Worker `paperpilot-pipeline` from a runner (the image builds
 * there, never on the operator's Mac) and copies its secrets from GitHub.
 * Pinned here: dispatch only, its own environment, a non-cancelling
 * concurrency group, read-only token, pinned actions, secrets via stdin only
 * (never argv, never echoed), PIPELINE_ENABLED / EGRESS_PACER_ENABLED never
 * written, and the production Worker (wrangler.jsonc / paperpilot-themes)
 * never touched.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterAll, describe, expect, it } from "vitest";
import { allUsesStrings, readWorkflow, type YamlDoc } from "./helpers.js";

const root = getRepoRoot();
const FILE = "pipeline-deploy.yml";
const text = readFileSync(join(root, ".github/workflows", FILE), "utf8");
const doc = readWorkflow(FILE);
const job = doc.jobs.deploy as YamlDoc;
const steps = job.steps as YamlDoc[];
const stepNamed = (part: string): YamlDoc => {
  const s = steps.find((x) => String(x.name ?? "").includes(part));
  if (!s) throw new Error(`no step named *${part}*`);
  return s;
};
const runs = steps.map((s) => String(s.run ?? "")).join("\n");
const WORKER_SECRETS = [
  "EGRESS_S2_API_KEY",
  "EGRESS_OPENALEX_API_KEY",
  "PACER_TOKEN",
  "PIPELINE_TOKEN",
  "EGRESS_PACER_ORIGIN",
];

const scratch = mkdtempSync(join(tmpdir(), "pp-819-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function shim(dir: string, name: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/bash\n${body}\n`);
  chmodSync(p, 0o755);
}

describe("pipeline-deploy.yml (#819)", () => {
  it("is dispatch-only with one boolean input sync_secrets (default true)", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    expect(doc.on.workflow_dispatch.inputs).toEqual({
      sync_secrets: expect.objectContaining({ type: "boolean", default: true }),
    });
    expect(text).not.toMatch(/^\s*(push|schedule|pull_request|workflow_run|repository_dispatch):/m);
  });

  it("runs only on develop, in environment cloudflare-pipeline-deploy, serialized, read-only", () => {
    expect(Object.keys(doc.jobs)).toEqual(["deploy"]);
    expect(job.if).toBe("github.ref == 'refs/heads/develop'");
    expect(job.environment).toEqual({ name: "cloudflare-pipeline-deploy" });
    expect(doc.concurrency).toEqual({ group: "pipeline-deploy", "cancel-in-progress": false });
    expect(doc.permissions).toEqual({});
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
  });

  it("pins every action to a full commit SHA and checks out without credentials", () => {
    for (const uses of allUsesStrings(doc)) {
      expect(uses.startsWith("./") || /@[0-9a-f]{40}$/.test(uses.split(" ")[0] ?? "")).toBe(true);
    }
    expect(stepNamed("Checkout").with).toEqual({ "persist-credentials": false });
  });

  it("deploys only wrangler.pipeline.jsonc; never wrangler.jsonc or paperpilot-themes", () => {
    const deploy = stepNamed("Deploy paperpilot-pipeline");
    expect(deploy["working-directory"]).toBe("apps/api");
    expect(deploy.run).toContain("pnpm exec wrangler deploy -c wrangler.pipeline.jsonc");
    // Every wrangler call names the pipeline config.
    const calls = runs
      .split("\n")
      .filter((l) => /\bwrangler\b/.test(l) && !l.trim().startsWith("#"));
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const l of calls) expect(l).toContain("-c wrangler.pipeline.jsonc");
    expect(runs).not.toMatch(/wrangler\.jsonc/);
    expect(runs).not.toMatch(/--dry-run|versions upload|secret delete|secret bulk/);
    expect(job.env.PIPELINE_WORKER).toBe("paperpilot-pipeline");
    // paperpilot-themes appears only as the Pacer origin VALUE.
    for (const s of steps) {
      for (const [k, v] of Object.entries((s.env ?? {}) as Record<string, string>)) {
        if (String(v).includes("paperpilot-themes")) expect(k).toBe("SRC_EGRESS_PACER_ORIGIN");
      }
      expect(String(s.run ?? "")).not.toContain("paperpilot-themes");
    }
  });

  it("never writes PIPELINE_ENABLED or EGRESS_PACER_ENABLED", () => {
    const put = stepNamed("Put the Worker secrets");
    const loop = /for name in ([A-Z0-9_ ]+); do/.exec(String(put.run))?.[1]?.trim().split(/\s+/);
    expect(loop).toEqual(WORKER_SECRETS);
    const code = runs
      .split("\n")
      .filter((l) => !l.trim().startsWith("#") && !l.includes("::warning::"))
      .join("\n");
    expect(code).not.toMatch(/secret put\s+"?(PIPELINE_ENABLED|EGRESS_PACER_ENABLED)/);
    expect(code).not.toMatch(/PIPELINE_ENABLED=|EGRESS_PACER_ENABLED/);
    expect(put.if).toBe("inputs.sync_secrets");
  });

  it("maps each Worker secret from its GitHub secret, in the steps that need them only", () => {
    expect(stepNamed("Put the Worker secrets").env).toMatchObject({
      CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_PIPELINE_DEPLOY_TOKEN }}",
      SRC_EGRESS_S2_API_KEY: "${{ secrets.PAPERPILOT_S2_API_KEY }}",
      SRC_EGRESS_OPENALEX_API_KEY: "${{ secrets.PAPERPILOT_OPENALEX_API_KEY }}",
      SRC_PACER_TOKEN: "${{ secrets.PAPERPILOT_PACER_TOKEN }}",
      SRC_PIPELINE_TOKEN: "${{ secrets.PAPERPILOT_PIPELINE_TOKEN }}",
      SRC_EGRESS_PACER_ORIGIN: "https://paperpilot-themes.puuptdbkh082.workers.dev",
    });
    // The image build (deploy) never sees an API key.
    const deployEnv = JSON.stringify(stepNamed("Deploy paperpilot-pipeline").env);
    expect(deployEnv).not.toMatch(/PAPERPILOT_|SRC_/);
    expect(job.env ?? {}).not.toHaveProperty("CLOUDFLARE_API_TOKEN");
    expect(JSON.stringify(job.env)).not.toContain("secrets.");
  });

  it("puts every value through stdin only — never argv, never stdout (run with a fake pnpm)", () => {
    const bin = join(scratch, "bin-put");
    const log = join(scratch, "put.log");
    shim(
      bin,
      "pnpm",
      `printf 'ARGV %s\\n' "$*" >> "${log}"; printf 'STDIN %s\\n' "$(cat)" >> "${log}"; echo "wrangler output"`,
    );
    const env: Record<string, string> = {
      PATH: `${bin}:${process.env.PATH}`,
      PIPELINE_WORKER: "paperpilot-pipeline",
      SRC_EGRESS_S2_API_KEY: "val-s2-111",
      SRC_EGRESS_OPENALEX_API_KEY: "val-oa-222",
      SRC_PACER_TOKEN: "val-pacer-333",
      SRC_PIPELINE_TOKEN: "val-pipe-444",
      SRC_EGRESS_PACER_ORIGIN: "https://paperpilot-themes.example.workers.dev",
    };
    const r = spawnSync("bash", ["-c", String(stepNamed("Put the Worker secrets").run)], {
      env,
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    for (const v of Object.values(env).filter((x) => x.startsWith("val-")))
      expect(r.stdout + r.stderr).not.toContain(v);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    const argvs = lines.filter((l) => l.startsWith("ARGV "));
    const stdins = lines.filter((l) => l.startsWith("STDIN "));
    expect(argvs).toEqual(
      WORKER_SECRETS.map(
        (n) =>
          `ARGV exec wrangler secret put ${n} -c wrangler.pipeline.jsonc --name paperpilot-pipeline`,
      ),
    );
    expect(stdins).toEqual([
      "STDIN val-s2-111",
      "STDIN val-oa-222",
      "STDIN val-pacer-333",
      "STDIN val-pipe-444",
      "STDIN https://paperpilot-themes.example.workers.dev",
    ]);
  });

  it("fails before deploying when a source secret or the token is empty", () => {
    const check = String(stepNamed("Check the source secrets").run);
    const full = {
      PATH: process.env.PATH ?? "",
      SYNC_SECRETS: "true",
      CLOUDFLARE_API_TOKEN: "t",
      SRC_EGRESS_S2_API_KEY: "a",
      SRC_EGRESS_OPENALEX_API_KEY: "b",
      SRC_PACER_TOKEN: "c",
      SRC_PIPELINE_TOKEN: "d",
    };
    expect(spawnSync("bash", ["-c", check], { env: full }).status).toBe(0);
    expect(
      spawnSync("bash", ["-c", check], { env: { ...full, SRC_PACER_TOKEN: "" } }).status,
    ).not.toBe(0);
    expect(
      spawnSync("bash", ["-c", check], { env: { ...full, CLOUDFLARE_API_TOKEN: "" } }).status,
    ).not.toBe(0);
    // sync_secrets=false needs only the deploy token.
    expect(
      spawnSync("bash", ["-c", check], {
        env: { ...full, SYNC_SECRETS: "false", SRC_PACER_TOKEN: "" },
      }).status,
    ).toBe(0);
    const idx = (part: string) => steps.indexOf(stepNamed(part));
    expect(idx("Check the source secrets")).toBeLessThan(idx("Deploy paperpilot-pipeline"));
    expect(idx("Deploy paperpilot-pipeline")).toBeLessThan(idx("Put the Worker secrets"));
    expect(idx("Put the Worker secrets")).toBeLessThan(idx("prove the pipeline is off"));
  });

  it("lists secret names only and requires the Worker's own 404 on /api/pipeline/status", () => {
    const step = String(stepNamed("prove the pipeline is off").run);
    expect(step).toContain("secret list -c wrangler.pipeline.jsonc");
    expect(step).toContain("jq -r '.[].name'");
    const run = (names: string[], code: string, body: string) => {
      const bin = join(scratch, `bin-${code}-${names.length}-${body.length}`);
      shim(
        bin,
        "pnpm",
        `echo '${JSON.stringify(names.map((name) => ({ name, type: "secret_text" })))}'`,
      );
      shim(
        bin,
        "curl",
        `out=""; while [ $# -gt 0 ]; do [ "$1" = "-o" ] && out="$2"; shift; done; printf '%s' '${body}' > "$out"; printf '%s' '${code}'`,
      );
      shim(bin, "sleep", "exit 0");
      const tmp = mkdtempSync(join(scratch, "rt-"));
      return spawnSync("bash", ["-c", step], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: tmp,
          SYNC_SECRETS: "true",
          PIPELINE_WORKER: "paperpilot-pipeline",
          PIPELINE_URL: "https://paperpilot-pipeline.example.workers.dev",
        },
        encoding: "utf8",
      });
    };
    const off = run(WORKER_SECRETS, "404", "Not Found");
    expect(off.status, off.stdout + off.stderr).toBe(0);
    expect(off.stdout).toContain("GET /api/pipeline/status -> 404");
    // Cloudflare's own 404 page (no Worker on the hostname) is not proof.
    expect(run(WORKER_SECRETS, "404", "<html>nothing here</html>").status).not.toBe(0);
    // An enabled Worker is not "off".
    expect(run(WORKER_SECRETS, "200", "{}").status).not.toBe(0);
    // A missing secret after the put fails.
    expect(run(WORKER_SECRETS.slice(1), "404", "Not Found").status).not.toBe(0);
    // Operator-enabled earlier: the run does not flip it, and expects 401.
    const on = run([...WORKER_SECRETS, "PIPELINE_ENABLED"], "401", "{}");
    expect(on.status, on.stdout + on.stderr).toBe(0);
  });
});
