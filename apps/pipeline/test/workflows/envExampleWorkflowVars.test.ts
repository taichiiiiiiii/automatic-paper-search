/**
 * Contract: `data/config/.env.example` lists every `PAPERPILOT_*` name the
 * workflows pass to the pipeline. CLAUDE.md「仕様変更時のルール」ties adding
 * an environment variable to three places (`.env.example`,
 * `collect/config/env.ts`, CLAUDE.md「環境変数」), and #366 / #748 each
 * found a batch that had skipped the template. This turns the next omission
 * into a red check instead of a later audit.
 *
 * Scope is deliberately the RAW text of every workflow file: `env:` values,
 * `run:` scripts and comments alike (a name a comment tells the reader to
 * set is a name the reader may set). A name is covered when `.env.example`
 * defines it (`NAME=` or a commented-out `# NAME=`) or it is listed in
 * {@link ALLOWED_ABSENT} with a reason.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { layoutFor } from "@paperpilot/core/layout";
import { describe, expect, it } from "vitest";
import { listWorkflowFiles, readWorkflowRawText, workflowsDir } from "./helpers.js";

/** Every `PAPERPILOT_*` token in a workflow file (value, script or comment).
 * A name ends in a letter or digit, so a wildcard mention such as
 * `PAPERPILOT_PROMOTE_*` is not a name and is skipped. */
const NAME_IN_WORKFLOW = /\bPAPERPILOT_[A-Z0-9_]*[A-Z0-9]\b/g;
/** A definition line in `.env.example`, live or commented out. */
const NAME_DEFINED = /^#?\s*(PAPERPILOT_[A-Z0-9_]+)\s*=/gm;

/**
 * Names the workflows set but a local `.env` never carries: each is a value
 * of one release step, computed by the workflow and read only by
 * `release/cli.ts` in that step. A new entry needs a reason of this kind
 * (a per-step value, not a setting a user would keep).
 */
const ALLOWED_ABSENT: Readonly<Record<string, string>> = {
  // #884: not an env var — the prefix of the Container gate's stdout line
  // (containerGate.ts RUN_GATE_LINE_PREFIX), which container-image.yml greps.
  PAPERPILOT_RUN_GATE: "containerGate.ts: stdout line prefix grepped by container-image.yml (#884)",
  PAPERPILOT_RUN_KERNEL:
    "containerRunCli.ts: stdout line prefix of the startup int8 kernel report, grepped by container-image.yml (#947)",
  PAPERPILOT_RUN_REPLAY:
    "containerRunCli.ts: replay stdout line prefix grepped by container-image.yml (#992)",
  PAPERPILOT_RUN_VERIFY:
    "containerGateEnv.ts: verify stdout line prefix grepped by container-image.yml (#1044)",
  PAPERPILOT_VERIFY_REQUESTS:
    "containerGateSmokeCli.ts: the verify smoke's request-order line grepped by container-image.yml (#1044 prefetch)",
  PAPERPILOT_PRIVATE_RESULT:
    "containerGateSmokeCli.ts: the private form's smoke line grepped by container-image.yml (#1202)",
  PAPERPILOT_RUN_RELEASE:
    "containerGateSmokeCli.ts: stdout line prefix grepped by container-image.yml (#890)",
  PAPERPILOT_RUN_IMAGE_CODE:
    "containerGateCode.ts: the image code form's stderr line prefix grepped by container-image.yml (#1027)",
  PAPERPILOT_RUN_CODE_SMOKE:
    "containerRunCodeSmokeCli.ts: stdout line prefix of the wrapper's image-form smoke, grepped by container-image.yml (#1032)",
  // #1206: unlike the others this is a setting (the operator's switch back to
  // the waiting walk). It belongs in `.env.example`; its PR could not edit
  // `data/`. Move it there with the next change of that file.
  PAPERPILOT_ARXIV_BACKGROUND:
    "theme/arxivBackground.ts: on unless `off`; the workflows pass a repository variable (#1206)",
  // `release/cli.ts package` (snapshot mode, PUB-20): `1` copies the included
  // paths verbatim even when unchanged. The "Package exact ... candidate"
  // step of each generator workflow's generate job sets it, so a
  // byte-identical rerun still packages a candidate.
  PAPERPILOT_PACKAGE_INCLUDE_UNCHANGED:
    "release/cli.ts package: per-step flag (0|1) set by the packaging step",
  // `release/cli.ts promote` (#601): the directory promote exports the web
  // build it validated to, so theme-on-demand's release can reuse it.
  PAPERPILOT_PROMOTE_WEB_OUT: "release/cli.ts promote: per-step output directory (#601)",
  // `release/cli.ts promote` (#603): the SHA of the newest release that
  // `gh-record` wrote to the `cloudflare-pages-production` environment,
  // resolved by the run's known-good step (`release/cli.ts known-good`);
  // changes against it run the data-only table.
  PAPERPILOT_PROMOTE_DATA_ONLY_BASE: "release/cli.ts promote: per-step known-good SHA (#603)",
  // #819: the name of a GitHub secret only. pipeline-deploy.yml copies it
  // (stdin) into the pipeline Worker's secret PIPELINE_TOKEN; no CLI or
  // local run reads it.
  PAPERPILOT_PIPELINE_TOKEN:
    "GitHub secret copied into the pipeline Worker by pipeline-deploy.yml (#819)",
  // #964: the ingest shadow's repo variable (on/off switch of a workflow
  // job, never read by a CLI) and the GitHub secret the ingest-shadow step
  // passes to ingestShadowCli.ts (a credential, not a local setting).
  PAPERPILOT_INGEST_SHADOW: "repo variable gating the ingest-shadow job (#964)",
  PAPERPILOT_REPLAY_SHADOW: "repo variable gating the P notice of the promote workflows (#992)",
  PAPERPILOT_PIPELINE_AUTO_DEPLOY:
    "repo variable gating pipeline-deploy.yml's push deploys (#1043); no CLI reads it",
  PAPERPILOT_INGEST_TOKEN: "GitHub secret of the ingest-shadow step only (#964)",
  // #849: snapshot-capture.yml sets them for one CLI run each (a fresh
  // directory per run); a `.env` value would turn every local build into a
  // capture / replay.
  PAPERPILOT_OFFLINE_CAPTURE: "per-run offline capture directory of the theme CLI (#758, #849)",
  PAPERPILOT_OFFLINE_REPLAY: "per-run offline replay directory of the theme CLI (#758, #849)",
  // #895: container-image.yml's gate smoke passes the env a gated Container
  // run has (apps/api container-env.ts pipelineContainerEnv, set per run by
  // the pipeline Durable Object); a local `.env` never carries them.
  PAPERPILOT_PACER_RUN_ID: "per-run Pacer run id set by the pipeline Durable Object (#895 smoke)",
  PAPERPILOT_EGRESS_PACER_HEADER:
    "per-run egress reservation switch set by the pipeline Durable Object (#895 smoke)",
  PAPERPILOT_RUN_RESULT_URL:
    "per-run run-result host URL set by the pipeline Durable Object (#895 smoke)",
};

function envExamplePath(): string {
  return join(layoutFor(getRepoRoot()).config, ".env.example");
}

/** `name -> workflow files mentioning it` (each file once), sorted by name then file. */
function namesInWorkflows(): Map<string, string[]> {
  const byName = new Map<string, Set<string>>();
  for (const file of listWorkflowFiles()) {
    const text = readWorkflowRawText(file);
    for (const name of text.match(NAME_IN_WORKFLOW) ?? []) {
      const files = byName.get(name) ?? new Set<string>();
      files.add(file);
      byName.set(name, files);
    }
  }
  return new Map(
    [...byName.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, files]) => [name, [...files].sort()]),
  );
}

function namesDefinedInEnvExample(): Set<string> {
  const text = readFileSync(envExamplePath(), "utf-8");
  const names = new Set<string>();
  for (const match of text.matchAll(NAME_DEFINED)) names.add(match[1] as string);
  return names;
}

describe(".env.example lists every PAPERPILOT_* the workflows pass", () => {
  const used = namesInWorkflows();
  const defined = namesDefinedInEnvExample();

  it("reads both sides (a moved file or a changed format must not pass vacuously)", () => {
    expect(listWorkflowFiles()).toContain("theme-on-demand.yml");
    expect(used.get("PAPERPILOT_S2_API_KEY")).toContain("theme-on-demand.yml");
    expect(defined.has("PAPERPILOT_S2_API_KEY")).toBe(true);
  });

  it("no workflow name is missing from .env.example and the allow-list", () => {
    const missing = [...used]
      .filter(([name]) => !defined.has(name) && !(name in ALLOWED_ABSENT))
      .map(([name, files]) => `${name}  <-  ${files.join(", ")}`);
    expect(
      missing,
      "add each name to data/config/.env.example, or to ALLOWED_ABSENT with a reason",
    ).toEqual([]);
  });

  it("every allow-listed name is still mentioned by a workflow (no stale exceptions)", () => {
    const stale = Object.keys(ALLOWED_ABSENT)
      .filter((name) => !used.has(name))
      .sort();
    expect(stale, "remove the unused exceptions").toEqual([]);
  });

  it("PAPERPILOT_CONTACT_EMAIL is a defined entry (it is only mentioned in a comment otherwise)", () => {
    expect(defined.has("PAPERPILOT_CONTACT_EMAIL")).toBe(true);
  });

  it("what counts as a name and as a definition", () => {
    expect("the PAPERPILOT_PROMOTE_* step values".match(NAME_IN_WORKFLOW)).toBeNull();
    expect("secrets.PAPERPILOT_PACER_TOKEN".match(NAME_IN_WORKFLOW)).toEqual([
      "PAPERPILOT_PACER_TOKEN",
    ]);
    const definedIn = (text: string) => [...text.matchAll(NAME_DEFINED)].map((m) => m[1]);
    expect(definedIn("PAPERPILOT_A=\n# PAPERPILOT_B=\n# PAPERPILOT_C needs a value\n")).toEqual([
      "PAPERPILOT_A",
      "PAPERPILOT_B",
    ]);
  });

  it("the workflow directory this contract reads is the live one", () => {
    expect(workflowsDir()).toBe(join(getRepoRoot(), ".github", "workflows"));
  });
});
