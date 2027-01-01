/**
 * #742 stage 1 PR2 (design 56 §1.5): the global Pacer client's settings
 * reach exactly the steps that call S2 / arXiv through the gated pacers,
 * the token is a step-scoped secret, and only theme-on-demand's first
 * build runs on the quick lane. The variable / secret themselves are set
 * by the owner; unset = the client stays off (pacerClient.test.ts).
 */
import { describe, expect, it } from "vitest";
import {
  jobsOf,
  listWorkflowFiles,
  readWorkflow,
  readWorkflowRawText,
  type YamlDoc,
} from "./helpers.js";

// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
const URL_EXPR = "${{ vars.PAPERPILOT_PACER_URL }}";
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
const TOKEN_EXPR = "${{ secrets.PAPERPILOT_PACER_TOKEN }}";

/** CLIs whose runs send S2 / arXiv requests through S2CitationSource or
 * processArxivPacer (the two gated pacers). */
const GATED_CLIS = [
  "apps/pipeline/src/lineage/theme/cli.ts",
  "apps/pipeline/src/lineage/conference/editionLineageCli.ts",
  // #1161: the night filler of the S2 reference-list store.
  "apps/pipeline/src/lineage/theme/s2RefFillCli.ts --min-citations",
];
/** PR2b: the collector sends S2 requests (S2 source, citation / author
 * signals) only where it gets an S2 key; collect-daily-watch has S2 off and
 * no key, so it sends none. */
const COLLECT_CLI = "apps/pipeline/src/collect/cli.ts";

// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
const LANE_INPUT_EXPR = "${{ inputs.lane }}";

const EXPECTED: ReadonlyArray<readonly [string, string, string, string]> = [
  ["theme-on-demand.yml", "generate", "Generate theme lineage", "quick"],
  [
    "theme-on-demand.yml",
    "generate",
    "Generate expanded theme lineage (upgrade run)",
    "background",
  ],
  ["regen-themes.yml", "generate", "Regenerate requested themes", "background"],
  [
    "conference-lineage-regen.yml",
    "generate",
    "Regenerate requested conference lineages",
    "background",
  ],
  ["collect-weekly.yml", "generate", "Regenerate eligible conference lineages", "background"],
  ["collect-weekly.yml", "generate", "Run PaperPilot collector", "background"],
  // #755 (THROWAWAY, stage 1 PR3): the no-publish measurement picks its lane
  // from a choice input (quick / background).
  ["pacer-measure.yml", "measure", "Rebuild the theme into a temporary path", LANE_INPUT_EXPR],
  // #849: the no-publish offline capture of the four audited themes (the
  // runner replay runs snapshotReplayCli.ts with no network, no key).
  [
    "snapshot-capture.yml",
    "capture",
    "Capture the offline snapshot (networked, global Pacer)",
    "background",
  ],
  ["s2-store-fill.yml", "fill", "Fill the store", "background"],
];

function allSteps(): Array<{ file: string; jobId: string; job: YamlDoc; step: YamlDoc }> {
  const out: Array<{ file: string; jobId: string; job: YamlDoc; step: YamlDoc }> = [];
  for (const file of listWorkflowFiles()) {
    for (const [jobId, job] of jobsOf(readWorkflow(file))) {
      const steps: YamlDoc[] = Array.isArray(job?.steps) ? job.steps : [];
      for (const step of steps) out.push({ file, jobId, job, step });
    }
  }
  return out;
}

describe("#742: global Pacer settings in the generation workflows", () => {
  it.each(EXPECTED)("%s %s/%j: URL variable, token secret, lane %s", (file, jobId, name, lane) => {
    const step = allSteps().find(
      (s) => s.file === file && s.jobId === jobId && s.step.name === name,
    );
    expect(step, `${file} ${jobId}/${name}`).toBeDefined();
    const env = step?.step.env ?? {};
    expect(env.PAPERPILOT_PACER_URL).toBe(URL_EXPR);
    expect(env.PAPERPILOT_PACER_TOKEN).toBe(TOKEN_EXPR);
    expect(env.PAPERPILOT_PACER_LANE).toBe(lane);
  });

  it("every step running a gated CLI (or the keyed collector) carries the settings", () => {
    const running = allSteps().filter(({ step }) => {
      if (typeof step.run !== "string") return false;
      if (GATED_CLIS.some((cli) => step.run.includes(cli))) return true;
      return step.run.includes(COLLECT_CLI) && step.env?.PAPERPILOT_S2_API_KEY !== undefined;
    });
    const ids = running.map(({ file, jobId, step }) => `${file} ${jobId}/${String(step.name)}`);
    expect(ids.sort()).toEqual(EXPECTED.map(([f, j, n]) => `${f} ${j}/${n}`).sort());
  });

  it("the token is passed only to those steps (never job/workflow level, never in a run script)", () => {
    const carrying = allSteps()
      .filter(({ step }) => step.env?.PAPERPILOT_PACER_TOKEN !== undefined)
      .map(({ file, jobId, step }) => `${file} ${jobId}/${String(step.name)}`);
    expect(carrying.sort()).toEqual(EXPECTED.map(([f, j, n]) => `${f} ${j}/${n}`).sort());
    for (const file of listWorkflowFiles()) {
      const doc = readWorkflow(file);
      expect(doc.env?.PAPERPILOT_PACER_TOKEN, file).toBeUndefined();
      for (const [jobId, job] of jobsOf(doc)) {
        expect(job?.env?.PAPERPILOT_PACER_TOKEN, `${file} ${jobId}`).toBeUndefined();
      }
      const raw = readWorkflowRawText(file);
      const uses = raw.split("\n").filter((l) => l.includes("secrets.PAPERPILOT_PACER_TOKEN"));
      for (const line of uses) {
        // #819: pipeline-deploy.yml copies the token into the pipeline
        // Worker's PACER_TOKEN secret (stdin); it never reaches a CLI
        // (r819-pipeline-deploy.test.ts pins the steps).
        const expected =
          file === "pipeline-deploy.yml"
            ? `SRC_PACER_TOKEN: ${TOKEN_EXPR}`
            : `PAPERPILOT_PACER_TOKEN: ${TOKEN_EXPR}`;
        expect(line.trim(), `${file}: ${line.trim()}`).toBe(expected);
      }
    }
  });

  it("quick is set only on theme-on-demand's first build", () => {
    const quick = allSteps()
      .filter(({ step }) => step.env?.PAPERPILOT_PACER_LANE === "quick")
      .map(({ file, step }) => `${file}/${String(step.name)}`);
    expect(quick).toEqual(["theme-on-demand.yml/Generate theme lineage"]);
  });
});
