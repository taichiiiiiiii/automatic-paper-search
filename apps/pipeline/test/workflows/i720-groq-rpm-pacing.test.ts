/**
 * #720: the theme generation steps pass Groq's pacing to the CLI.
 *
 * `providerFactory.ts` reads `PAPERPILOT_GROQ_RPM`, but no workflow set it,
 * so a run could not follow a lower free-tier RPM (10 RPM was reported
 * from 2026-12-14). Contract:
 *  - every step that runs the theme CLI passes the repository variable
 *    `PAPERPILOT_GROQ_RPM` through `env:`, and nothing else does;
 *  - the YAML carries NO numeric default: an unset variable arrives as ""
 *    and `providerFactory` keeps the model default (gpt-oss: 10 RPM since
 *    #750 — behaviour in `apps/pipeline/test/lineage/llm/groqRpmContract720.test.ts`);
 *  - the value is never interpolated into a `run:` block.
 */
import { describe, expect, it } from "vitest";
import {
  allRunStrings,
  jobsOf,
  listWorkflowFiles,
  readAllWorkflows,
  readWorkflow,
  type YamlDoc,
} from "./helpers.js";

// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
const RPM_EXPR = "${{ vars.PAPERPILOT_GROQ_RPM }}";
const THEME_CLI = "apps/pipeline/src/lineage/theme/cli.ts";

/** The three steps that run the theme CLI with the LLM switch. */
const STEPS = [
  ["regen-themes.yml", "generate", "Regenerate requested themes"],
  ["theme-on-demand.yml", "generate", "Generate theme lineage"],
  ["theme-on-demand.yml", "generate", "Generate expanded theme lineage (upgrade run)"],
] as const;

function stepNamed(file: string, jobId: string, name: string): YamlDoc {
  const job = jobsOf(readWorkflow(file)).find(([id]) => id === jobId)?.[1];
  const step = (Array.isArray(job?.steps) ? job.steps : []).find((s: YamlDoc) => s.name === name);
  if (!step) throw new Error(`step ${JSON.stringify(name)} not found in ${file}/${jobId}`);
  return step;
}

interface StepRef {
  file: string;
  jobId: string;
  name: string;
  runsThemeCli: boolean;
  hasLlmSwitch: boolean;
  carriesRpm: boolean;
}

/** Every step of every workflow: does it run the theme CLI / carry the LLM switch / carry the variable? */
function survey(): StepRef[] {
  const docs = readAllWorkflows();
  const out: StepRef[] = [];
  for (const file of listWorkflowFiles()) {
    for (const [jobId, job] of jobsOf(docs.get(file))) {
      for (const step of Array.isArray(job?.steps) ? job.steps : []) {
        const run = typeof step.run === "string" ? step.run : "";
        const env: Record<string, unknown> = step.env ?? {};
        out.push({
          file,
          jobId,
          name: String(step.name),
          runsThemeCli: run.includes(THEME_CLI),
          hasLlmSwitch: "PAPERPILOT_LINEAGE_LLM" in env,
          carriesRpm: env.PAPERPILOT_GROQ_RPM === RPM_EXPR,
        });
      }
    }
  }
  return out;
}

describe("#720: the theme generation steps pass PAPERPILOT_GROQ_RPM from the repo variable", () => {
  it.each(STEPS)("%s / %s / %j", (file, jobId, name) => {
    // The exact expression — no `|| '<number>'` fallback in the YAML, so the
    // code's model default stays the only place the default lives.
    expect(stepNamed(file, jobId, name).env?.PAPERPILOT_GROQ_RPM).toBe(RPM_EXPR);
  });

  it("exactly the steps that run the theme CLI carry it (no step missed, none extra)", () => {
    const all = survey();
    const cliSteps = all.filter((s) => s.runsThemeCli).map((s) => `${s.file} ${s.jobId}/${s.name}`);
    const rpmSteps = all.filter((s) => s.carriesRpm).map((s) => `${s.file} ${s.jobId}/${s.name}`);
    expect(cliSteps.length).toBeGreaterThanOrEqual(3);
    expect(rpmSteps).toEqual(cliSteps);
  });

  it("every step that carries the LLM switch carries the pacing variable too", () => {
    // A step launched through some other entry point would escape the check
    // above; the LLM switch is what makes Groq pacing matter, so it is the
    // second net.
    const withSwitch = survey().filter((s) => s.hasLlmSwitch);
    expect(withSwitch.length).toBeGreaterThanOrEqual(3);
    expect(
      withSwitch.filter((s) => !s.carriesRpm).map((s) => `${s.file} ${s.jobId}/${s.name}`),
    ).toEqual([]);
  });

  it("the value rides env: only — never interpolated into a run: block", () => {
    const offenders: string[] = [];
    for (const file of listWorkflowFiles()) {
      for (const run of allRunStrings(readWorkflow(file))) {
        if (run.includes("PAPERPILOT_GROQ_RPM")) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
