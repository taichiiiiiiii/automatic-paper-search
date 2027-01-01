/**
 * H3 of the P5 tier-A review (pass 1): LLM/S2 secrets were dropped from
 * three generation workflows when they were ported, so every generated
 * run fails (`buildProvider()` throws "No LLM key found" with no key;
 * S2 also runs unauthenticated without its key). This pins the exact
 * secret names each generation step must carry, byte-identical to the
 * live (pre-P5) workflow each one replaces, plus the weekly "no LLM key
 * configured -> retain published lineages, exit 0" guard.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import {
  jobsOf,
  listWorkflowFiles,
  readWorkflow,
  readWorkflowRawText,
  type YamlDoc,
} from "./helpers.js";

function jobNamed(doc: YamlDoc, jobId: string): YamlDoc {
  const found = jobsOf(doc).find(([id]) => id === jobId);
  if (!found) throw new Error(`job "${jobId}" not found`);
  return found[1];
}

function stepNamed(job: YamlDoc, stepName: string): YamlDoc {
  const steps: YamlDoc[] = job.steps;
  const step = steps.find((s) => s.name === stepName);
  if (!step) throw new Error(`step ${JSON.stringify(stepName)} not found`);
  return step;
}

describe("H3: generation steps carry the exact LLM/S2 secrets the live workflows pass", () => {
  it('theme-on-demand.yml\'s generate/"Generate theme lineage" step', () => {
    const step = stepNamed(
      jobNamed(readWorkflow("theme-on-demand.yml"), "generate"),
      "Generate theme lineage",
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
    expect(step.env?.PAPERPILOT_GROQ_API_KEY).toBe("${{ secrets.PAPERPILOT_GROQ_API_KEY }}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
    expect(step.env?.PAPERPILOT_S2_API_KEY).toBe("${{ secrets.PAPERPILOT_S2_API_KEY }}");
    // R2-6 (design 41 D2): Gemini free tier is the fallback classifier.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
    expect(step.env?.PAPERPILOT_GEMINI_API_KEY).toBe("${{ secrets.PAPERPILOT_GEMINI_API_KEY }}");
  });

  it('regen-themes.yml\'s generate/"Regenerate requested themes" step', () => {
    const step = stepNamed(
      jobNamed(readWorkflow("regen-themes.yml"), "generate"),
      "Regenerate requested themes",
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
    expect(step.env?.PAPERPILOT_GROQ_API_KEY).toBe("${{ secrets.PAPERPILOT_GROQ_API_KEY }}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
    expect(step.env?.PAPERPILOT_S2_API_KEY).toBe("${{ secrets.PAPERPILOT_S2_API_KEY }}");
    // R2-6 (design 41 D2): Gemini free tier is the fallback classifier.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
    expect(step.env?.PAPERPILOT_GEMINI_API_KEY).toBe("${{ secrets.PAPERPILOT_GEMINI_API_KEY }}");
  });

  it('collect-weekly.yml\'s generate/"Regenerate eligible conference lineages" step', () => {
    const step = stepNamed(
      jobNamed(readWorkflow("collect-weekly.yml"), "generate"),
      "Regenerate eligible conference lineages",
    );
    // R2-32: the conference builder is LLM-free; it never reads an LLM key.
    expect(step.env?.PAPERPILOT_GROQ_API_KEY).toBeUndefined();
    expect(step.env?.PAPERPILOT_GEMINI_API_KEY).toBeUndefined();
    expect(step.env?.PAPERPILOT_S2_API_KEY).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
      "${{ secrets.PAPERPILOT_S2_API_KEY || secrets.S2_API_KEY }}",
    );
  });

  it("collect-weekly.yml's generate/\"Run PaperPilot collector\" step reads the S2 key under the theme workflows' name", () => {
    const step = stepNamed(
      jobNamed(readWorkflow("collect-weekly.yml"), "generate"),
      "Run PaperPilot collector",
    );
    // R0-2: the collector reads PAPERPILOT_S2_API_KEY (collect/config/env.ts);
    // the secret is PAPERPILOT_S2_API_KEY everywhere, with the pre-P5
    // S2_API_KEY kept only as a fallback.
    expect(step.env?.PAPERPILOT_S2_API_KEY).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
      "${{ secrets.PAPERPILOT_S2_API_KEY || secrets.S2_API_KEY }}",
    );
  });

  it("no workflow reads the S2 key from secrets.S2_API_KEY without preferring PAPERPILOT_S2_API_KEY", () => {
    const files = listWorkflowFiles();
    expect(files).toContain("collect-weekly.yml");
    for (const name of files) {
      for (const line of readWorkflowRawText(name).split("\n")) {
        if (!/secrets\.S2_API_KEY\b/.test(line)) continue;
        expect(line, `${name}: ${line.trim()}`).toContain(
          "secrets.PAPERPILOT_S2_API_KEY || secrets.S2_API_KEY",
        );
      }
    }
  });

  it("collect-weekly.yml's lineage step runs the LLM-free edition builder (R2-32)", () => {
    const step = stepNamed(
      jobNamed(readWorkflow("collect-weekly.yml"), "generate"),
      "Regenerate eligible conference lineages",
    );
    const run: string = step.run;
    expect(run).toContain("apps/pipeline/src/lineage/conference/editionLineageCli.ts");
    expect(run).not.toContain("buildLineageCli.ts");
    expect(run).not.toContain("no lineage LLM key configured");
  });
});

describe("R2-19: every step that runs an OpenAlex-calling CLI carries the OpenAlex key", () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
  const KEY_EXPR = "${{ secrets.PAPERPILOT_OPENALEX_API_KEY }}";
  /** Entry points whose runs call api.openalex.org (theme/conference
   * lineage builders and the collector's OpenAlex source). */
  const OPENALEX_CLIS = [
    "apps/pipeline/src/lineage/theme/cli.ts",
    "apps/pipeline/src/lineage/conference/buildLineageCli.ts",
    "apps/pipeline/src/lineage/conference/buildConferenceLineageCli.ts",
    "apps/pipeline/src/collect/cli.ts",
    "apps/pipeline/src/lineage/theme/s2RefFillCli.ts --min-citations",
  ];

  it.each([
    ["regen-themes.yml", "generate", "Regenerate requested themes"],
    ["theme-on-demand.yml", "generate", "Generate theme lineage"],
    ["collect-weekly.yml", "generate", "Run PaperPilot collector"],
  ])("%s %s/%j passes PAPERPILOT_OPENALEX_API_KEY", (file, jobId, stepName) => {
    const step = stepNamed(jobNamed(readWorkflow(file), jobId), stepName);
    expect(step.env?.PAPERPILOT_OPENALEX_API_KEY).toBe(KEY_EXPR);
  });

  it("no OpenAlex-calling step in any workflow lacks the key", () => {
    const missing: string[] = [];
    let found = 0;
    for (const file of listWorkflowFiles()) {
      for (const [jobId, job] of jobsOf(readWorkflow(file))) {
        const steps: YamlDoc[] = Array.isArray(job?.steps) ? job.steps : [];
        for (const step of steps) {
          const run = typeof step.run === "string" ? step.run : "";
          if (!OPENALEX_CLIS.some((cli) => run.includes(cli))) continue;
          found += 1;
          if (step.env?.PAPERPILOT_OPENALEX_API_KEY !== KEY_EXPR) {
            missing.push(`${file} ${jobId}/${String(step.name)}`);
          }
        }
      }
    }
    // R2-32: the conference lineage builder no longer calls OpenAlex.
    expect(found).toBeGreaterThanOrEqual(4);
    expect(missing).toEqual([]);
  });

  // #734: a review of #731 read the PAPERPILOT_OPENALEX_EMAIL line of
  // conference-lineage-regen.yml (with no key next to it) as "calls OpenAlex
  // keyless". It does not: the edition CLI's only network dependencies are
  // S2CitationSource (api.semanticscholar.org) and ArxivHtmlContextSource
  // (arxiv.org — the e-mail is the User-Agent contact), and buildClusters
  // is pure. Pinned so the key is not handed to a step that cannot use it.
  // Two guards, so that the day the edition path does call OpenAlex one of
  // them fails and the key is added to BOTH edition steps (r2-32 env
  // parity) and the CLI to OPENALEX_CLIS above:
  //  - behavioural: test/system/conferenceEdition.system.test.ts runs the real
  //    CLI against recorded answers and requires every request to go to S2;
  //  - static (here): the CLI's own wiring must not touch OpenAlex.
  const EDITION_CLI = "apps/pipeline/src/lineage/conference/editionLineageCli.ts";
  /** The edition CLI's own wiring plus the modules it hands a fetch to. */
  const EDITION_RUNTIME_FILES = [
    EDITION_CLI,
    "apps/pipeline/src/lineage/conference/editionLineage.ts",
    "apps/pipeline/src/lineage/theme/s2Citations.ts",
    "apps/pipeline/src/lineage/theme/arxivHtmlSource.ts",
  ];
  /** Identifiers that can only be OpenAlex wiring: its classes, the key resolver, the API host. */
  const OPENALEX_WIRING = /OpenAlex[A-Z]\w*|resolveOpenAlexApiKey|api\.openalex\.org/;
  /** Modules whose functions reach api.openalex.org; the edition surface must not import any of them. */
  const OPENALEX_MODULE =
    /openalex|fetchRelated|discoverSeeds|s2Expansion|\/bfs\.js$|theme\/build\.js$/i;
  const EDITION_HINT =
    "now calls OpenAlex: pass secrets.PAPERPILOT_OPENALEX_API_KEY in both edition steps and add the CLI to OPENALEX_CLIS";

  /** `from "…"` / `import("…")` specifiers of a module (comment mentions are not imports). */
  function importSpecifiers(text: string): string[] {
    return [...text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)].map(
      (m) => m[1] as string,
    );
  }

  it.each([
    ["conference-lineage-regen.yml", "generate", "Regenerate requested conference lineages"],
    ["collect-weekly.yml", "generate", "Regenerate eligible conference lineages"],
  ])(
    "%s %s/%j runs the edition CLI: no OpenAlex key, because none is needed",
    (file, jobId, stepName) => {
      const step = stepNamed(jobNamed(readWorkflow(file), jobId), stepName);
      expect(String(step.run)).toContain(EDITION_CLI);
      expect(step.env?.PAPERPILOT_OPENALEX_API_KEY).toBeUndefined();
    },
  );

  it("the edition CLI's own wiring has no OpenAlex (static tripwire for the two steps above)", () => {
    for (const rel of EDITION_RUNTIME_FILES) {
      const text = readFileSync(join(getRepoRoot(), rel), "utf-8");
      expect(text, `${rel} ${EDITION_HINT}`).not.toMatch(OPENALEX_WIRING);
      for (const spec of importSpecifiers(text)) {
        expect(spec, `${rel} imports ${spec}: ${EDITION_HINT}`).not.toMatch(OPENALEX_MODULE);
      }
    }
  });
});

describe("R2-24: theme generation runs without an LLM by default", () => {
  for (const [file, job, stepName] of [
    ["regen-themes.yml", "generate", "Regenerate requested themes"],
    ["theme-on-demand.yml", "generate", "Generate theme lineage"],
  ] as const) {
    it(`${file}: PAPERPILOT_LINEAGE_LLM defaults to off (repo variable overrides)`, () => {
      const step = stepNamed(jobNamed(readWorkflow(file), job), stepName);
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
      expect(step.env?.PAPERPILOT_LINEAGE_LLM).toBe("${{ vars.PAPERPILOT_LINEAGE_LLM || 'off' }}");
    });
  }

  it("collect-weekly.yml: conference lineages are built without an LLM (R2-32, no switch)", () => {
    const step = stepNamed(
      jobNamed(readWorkflow("collect-weekly.yml"), "generate"),
      "Regenerate eligible conference lineages",
    );
    expect(step.env?.PAPERPILOT_LINEAGE_LLM).toBeUndefined();
    expect(JSON.stringify(step.env ?? {})).not.toContain("PAPERPILOT_CONFERENCE_LINEAGE_LLM");
  });
});
