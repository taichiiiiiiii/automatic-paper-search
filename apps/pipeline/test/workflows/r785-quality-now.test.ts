/**
 * design 57 §2.1 / §3.4 (B1, #785): regen-themes.yml's candidate refresh
 * pins `_quality.json` to the frozen as_of — the freeze step runs first and
 * its as_of is passed to `computeThemeQualityCli --now` through env (never
 * an inline `${{ }}` in the script). Every workflow step that runs
 * computeThemeQualityCli must pass `--now`.
 */
import { describe, expect, it } from "vitest";
import { allRunStrings, jobsOf, readAllWorkflows, readWorkflow, type YamlDoc } from "./helpers.js";

const regen = readWorkflow("regen-themes.yml");
const [, genJob] = jobsOf(regen).find(([, j]) =>
  ((j as YamlDoc).steps as YamlDoc[] | undefined)?.some(
    (s) => s.name === "Refresh candidate projections",
  ),
)!;
const steps = (genJob as YamlDoc).steps as YamlDoc[];
const idx = (name: string) => steps.findIndex((s) => s.name === name);

describe("regen-themes candidate _quality.json is pinned to the frozen as_of (#785)", () => {
  it("freezes before refreshing, after every generation step", () => {
    const freeze = idx("Freeze candidate metadata");
    const refresh = idx("Refresh candidate projections");
    const pkg = idx("Package exact themes candidate");
    const sideFiles = idx("Build missing side files (new papers, code links)");
    expect(freeze).toBeGreaterThan(sideFiles);
    expect(freeze).toBeLessThan(refresh);
    expect(refresh).toBeLessThan(pkg);
    expect(steps[freeze]!.id).toBe("candidate");
  });

  it("passes the frozen as_of to computeThemeQualityCli --now via env", () => {
    const refresh = steps[idx("Refresh candidate projections")]!;
    expect(refresh.env?.CANDIDATE_AS_OF).toBe("${{ steps.candidate.outputs.as_of }}");
    expect(refresh.run).toMatch(/computeThemeQualityCli\.ts\s*\\\s*\n\s*--now "\$CANDIDATE_AS_OF"/);
    expect(refresh.run).not.toContain("${{");
  });

  it("no workflow runs computeThemeQualityCli without --now", () => {
    for (const [file, doc] of readAllWorkflows()) {
      for (const run of allRunStrings(doc)) {
        const joined = run.replace(/\\\n\s*/g, " ");
        for (const line of joined.split("\n")) {
          if (line.includes("computeThemeQualityCli.ts")) {
            expect(line, `${file}: ${line.trim()}`).toMatch(
              /computeThemeQualityCli\.ts\s+--now\s+\S+/,
            );
          }
        }
      }
    }
  });
});
