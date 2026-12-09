/**
 * #702 (#605 D6★ + D6a=b, design 54 §3.10): a GENUINELY NEW field (no
 * published lineage for its slug) gets a 10-page arXiv HTML budget on its
 * first theme-on-demand generate; a re-request of a published theme (incl.
 * the 4 audited ones), the expanded (upgrade) run and regen-themes keep the
 * repo-variable budget (default 40). When that capped run's arXiv demand was
 * truncated by the budget, ONE background budget-40 rebuild is dispatched
 * after the publish through the existing R2-49 upgrade path (expand=true),
 * which never chains again. The #699 freeze check (status ok + fresh
 * generated_at) keeps working for both the quick and the expanded run.
 *
 * Contracts pinned here (structure) + the real bash/node decision scripts
 * run against synthetic files (behaviour).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

const doc = readWorkflow("theme-on-demand.yml");
const jobs = Object.fromEntries(jobsOf(doc)) as Record<string, YamlDoc>;
const generateSteps = jobs.generate.steps as YamlDoc[];
const stepNamed = (prefix: string) =>
  generateSteps.find((s) => String(s.name).startsWith(prefix)) as YamlDoc;

const budget = stepNamed("Resolve arXiv HTML fetch budget");
const quick = stepNamed("Generate theme lineage");
const expanded = stepNamed("Generate expanded theme lineage");
const freeze = stepNamed("Freeze candidate metadata");
const freezeRun = freeze.run as string;
const budgetRun = budget.run as string;

const regen = readWorkflow("regen-themes.yml");
const regenGen = Object.fromEntries(jobsOf(regen)).generate as YamlDoc;
const regenRun = (regenGen.steps as YamlDoc[]).find(
  (s) => s.name === "Regenerate requested themes",
) as YamlDoc;

const VAR40 = "${{ vars.PAPERPILOT_ARXIV_HTML_MAX_FETCHES || '40' }}";

describe("theme-on-demand.yml new-field arXiv budget (D6, #702)", () => {
  it("resolves the budget BEFORE the quick generate, only on the quick run", () => {
    expect(budget.id).toBe("arxiv_budget");
    expect(budget.if).toBe("inputs.expand != true");
    const bi = generateSteps.indexOf(budget);
    const qi = generateSteps.indexOf(quick);
    expect(bi).toBeGreaterThanOrEqual(0);
    expect(bi).toBeLessThan(qi);
    expect(budget.env.THEME_INPUT).toBe("${{ inputs.theme }}");
    expect(budget.env.VAR_MAX_FETCHES).toBe("${{ vars.PAPERPILOT_ARXIV_HTML_MAX_FETCHES }}");
  });

  it("derives the slug and caps a genuinely new field at 10, a published theme at the variable (default 40)", () => {
    expect(budgetRun).toContain("apps/pipeline/src/lineage/theme/slugCli.ts");
    expect(budgetRun).toContain('[ -f "data/published/themes/$slug/lineage.json" ]');
    expect(budgetRun).toContain('echo "max=10" >> "$GITHUB_OUTPUT"');
    expect(budgetRun).toContain('echo "max=${VAR_MAX_FETCHES:-40}" >> "$GITHUB_OUTPUT"');
    expect(budgetRun).toContain('echo "capped=true" >> "$GITHUB_OUTPUT"');
    expect(budgetRun).toContain('echo "capped=false" >> "$GITHUB_OUTPUT"');
  });

  it("the quick generate takes the resolved budget; the expanded run keeps 40", () => {
    expect(quick.env.PAPERPILOT_ARXIV_HTML_MAX_FETCHES).toBe(
      "${{ steps.arxiv_budget.outputs.max }}",
    );
    expect(expanded.env.PAPERPILOT_ARXIV_HTML_MAX_FETCHES).toBe(VAR40);
  });

  it("regen-themes keeps the repo-variable budget (default 40) — audited regens untouched", () => {
    expect((regenRun.env as YamlDoc).PAPERPILOT_ARXIV_HTML_MAX_FETCHES).toBe(VAR40);
    // regen still rebuilds at the published parameters, never the new-field cap.
    expect(regenRun.run).toContain("--match-published");
    expect(regenRun.run).not.toContain("arxiv_budget");
  });

  it("the budget script is valid bash", () => {
    const dir = mkdtempSync(join(tmpdir(), "r702-budget-"));
    const file = join(dir, "budget.sh");
    writeFileSync(file, budgetRun);
    const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });
});

describe("theme-on-demand.yml truncated-run rebuild dispatch (D6a=b, #702)", () => {
  it("the freeze step reads the capped flag and the truncation signal", () => {
    expect(freeze.env.ARXIV_CAPPED).toBe("${{ steps.arxiv_budget.outputs.capped }}");
    expect(jobs.generate.outputs.arxiv_rebuild).toBe(
      "${{ steps.candidate.outputs.arxiv_rebuild }}",
    );
    expect(freezeRun).toContain(
      'if [ "$EXPAND" != "true" ] && [ "${ARXIV_CAPPED:-false}" = "true" ]',
    );
    expect(freezeRun).toContain("r.arxiv_html_truncated===true");
    expect(freezeRun).toContain('echo "arxiv_rebuild=$arxiv_rebuild" >> "$GITHUB_OUTPUT"');
  });

  it("the upgrade job fires on a successful release for EITHER a sparse upgrade OR a truncated rebuild", () => {
    const upgrade = jobs.upgrade;
    expect(upgrade.needs).toEqual(["generate", "release"]);
    expect(upgrade.if).toBe(
      "needs.release.result == 'success' && (needs.generate.outputs.upgrade == 'true' || needs.generate.outputs.arxiv_rebuild == 'true')",
    );
    expect(upgrade.permissions).toEqual({ actions: "write" });
    const run = (upgrade.steps as YamlDoc[]).map((s) => s.run ?? "").join("\n");
    expect(run).toContain("gh workflow run theme-on-demand.yml");
    expect(run).toContain("-f expand=true");
    expect(run).toContain('-f theme="$THEME_INPUT"');
  });

  it("never loops: the dispatched run is expand=true, so neither upgrade nor arxiv_rebuild is set there", () => {
    // budget step skipped on expand (its `if`), and the freeze arxiv_rebuild
    // block is gated on EXPAND != true; the R2-49 upgrade output is likewise
    // only computed when EXPAND != true.
    expect(budget.if).toBe("inputs.expand != true");
    expect(freezeRun).toContain('if [ "$EXPAND" != "true" ]');
    const upgradeBlock = freezeRun.slice(freezeRun.indexOf("upgrade=false"));
    expect(upgradeBlock).toContain('if [ "$EXPAND" != "true" ]');
    expect(freezeRun).toContain(
      'if [ "$EXPAND" != "true" ] && [ "${ARXIV_CAPPED:-false}" = "true" ]',
    );
  });

  it("the freeze script is valid bash", () => {
    const dir = mkdtempSync(join(tmpdir(), "r702-freeze-"));
    const file = join(dir, "freeze.sh");
    writeFileSync(file, freezeRun);
    const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });
});

describe("the #699 freeze check still guards both runs (#702)", () => {
  it("both generate steps still pass --result-json and stamp started_at", () => {
    for (const s of [quick, expanded]) {
      expect(s.run).toContain('--result-json "$RUNNER_TEMP/theme-result.json"');
      expect(s.run).toContain('echo "started_at=$(date -u +%s%3N)" >> "$GITHUB_OUTPUT"');
    }
    expect(freeze.env.GEN_STARTED_AT_MS).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression (YAML env value), not a JS template literal.
      "${{ steps.generate_quick.outputs.started_at || steps.generate_expanded.outputs.started_at }}",
    );
  });

  it("the freeze step still requires status ok + exit_code 0 and a fresh generated_at", () => {
    expect(freezeRun).toContain('r.status !== "ok" || r.exit_code !== 0');
    expect(freezeRun).toContain("Date.parse((lin.meta || {}).generated_at)");
    expect(freezeRun).toContain("gen <= start");
  });
});

// ---------------------------------------------------------------------------
// Behaviour: the real decision scripts against synthetic files.
// ---------------------------------------------------------------------------

/** Run the budget step's bash with a `pnpm` shim that prints a fixed slug. */
function runBudget(slug: string, published: boolean, varMax?: string) {
  const dir = mkdtempSync(join(tmpdir(), "r702-bud-behave-"));
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  // The shim ignores its args and prints the slug the real slugCli would.
  writeFileSync(join(bin, "pnpm"), `#!/usr/bin/env bash\nprintf '%s\\n' '${slug}'\n`, {
    mode: 0o755,
  });
  if (published) {
    const themeDir = join(dir, "data", "published", "themes", slug);
    mkdirSync(themeDir, { recursive: true });
    writeFileSync(join(themeDir, "lineage.json"), "{}");
  }
  const outFile = join(dir, "out");
  const file = join(dir, "budget.sh");
  writeFileSync(file, budgetRun);
  const r = spawnSync("bash", [file], {
    encoding: "utf8",
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_OUTPUT: outFile,
      THEME_INPUT: "Some Field",
      ...(varMax === undefined ? {} : { VAR_MAX_FETCHES: varMax }),
    },
  });
  const out = r.status === 0 ? readOut(outFile) : "";
  return { status: r.status ?? -1, stderr: r.stderr, out };
}
function readOut(p: string): Record<string, string> {
  const m: Record<string, string> = {};
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) m[line.slice(0, i)] = line.slice(i + 1);
  }
  return m;
}

describe("the budget decision behaves (D6, #702)", () => {
  it("a genuinely new field (no published lineage) is capped at 10", () => {
    const r = runBudget("brand-new-field", false);
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ capped: "true", max: "10" });
  });

  it("a published theme keeps the default 40 (not capped)", () => {
    const r = runBudget("flash-attention", true);
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ capped: "false", max: "40" });
  });

  it("a published theme honours an explicit repo variable", () => {
    const r = runBudget("vision-transformer", true, "55");
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ capped: "false", max: "55" });
  });

  it("a new field stays at 10 even if the repo variable is set (the cap is the design decision)", () => {
    const r = runBudget("brand-new-field", false, "55");
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ capped: "true", max: "10" });
  });
});

/** Extract the arxiv_rebuild `node -e '<script>' "$result_json"` from freeze. */
function arxivRebuildScript(): string {
  const startMarker = "arxiv_rebuild=\"$(node -e '";
  const start = freezeRun.indexOf(startMarker);
  if (start < 0) throw new Error("arxiv_rebuild node script not found");
  const bodyStart = start + startMarker.length;
  const end = freezeRun.indexOf('\' "$result_json")"', bodyStart);
  if (end < 0) throw new Error("arxiv_rebuild script end not found");
  return freezeRun.slice(bodyStart, end);
}
function runRebuildSignal(result: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "r702-signal-"));
  const resultPath = join(dir, "result.json");
  writeFileSync(resultPath, JSON.stringify(result));
  const r = spawnSync(process.execPath, ["-e", arxivRebuildScript(), resultPath], {
    encoding: "utf8",
  });
  expect(r.status).toBe(0);
  return r.stdout;
}

describe("the truncation signal drives arxiv_rebuild (D6a, #702)", () => {
  it("arxiv_html_truncated true -> rebuild", () => {
    expect(runRebuildSignal({ status: "ok", arxiv_html_truncated: true })).toBe("true");
  });
  it("arxiv_html_truncated false -> no rebuild", () => {
    expect(runRebuildSignal({ status: "ok", arxiv_html_truncated: false })).toBe("false");
  });
  it("a missing signal (older result / arXiv off) -> no rebuild", () => {
    expect(runRebuildSignal({ status: "ok" })).toBe("false");
  });
});
