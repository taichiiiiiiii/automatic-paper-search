/**
 * #702 (#605 D6★ + D6a=b, design 54 §3.10): a GENUINELY NEW field (no
 * published lineage for its slug) gets a min(10, repo-variable) arXiv HTML
 * budget on its first theme-on-demand generate; a re-request of a published
 * theme (incl. the 4 audited ones), the expanded (upgrade) run and
 * regen-themes keep the repo-variable budget (default 40). When that capped
 * run's arXiv demand was truncated by the budget, ONE background SAME-SCOPE
 * budget-40 re-run is dispatched after the publish (expand=false, so the
 * quick generate with --match-published rebuilds at the published scope;
 * the just-published lineage.json makes it uncapped → budget 40). The
 * request_id marker `arxiv-rebuild-<run id>` identifies the follow-up in the
 * run name; the R2-49 depth-2 expand stays reserved for the sparse-upgrade
 * condition. The #699 freeze check (status ok + fresh generated_at) keeps
 * working for both the quick and the expanded run.
 *
 * Contracts pinned here (structure) + the real bash/node decision scripts
 * run against synthetic files (behaviour).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, withoutNewOnlyGuard, type YamlDoc } from "./helpers.js";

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
    expect(withoutNewOnlyGuard(budget.if)).toBe("inputs.expand != true");
    const bi = generateSteps.indexOf(budget);
    const qi = generateSteps.indexOf(quick);
    expect(bi).toBeGreaterThanOrEqual(0);
    expect(bi).toBeLessThan(qi);
    expect(budget.env.THEME_INPUT).toBe("${{ inputs.theme }}");
    expect(budget.env.VAR_MAX_FETCHES).toBe("${{ vars.PAPERPILOT_ARXIV_HTML_MAX_FETCHES }}");
  });

  it("derives the slug and caps a genuinely new field at min(10, variable), a published theme at the variable (default 40)", () => {
    expect(budgetRun).toContain("apps/pipeline/src/lineage/theme/slugCli.ts");
    expect(budgetRun).toContain('[ -f "data/published/themes/$slug/lineage.json" ]');
    expect(budgetRun).toContain('echo "max=10" >> "$GITHUB_OUTPUT"');
    expect(budgetRun).toContain('echo "max=${VAR_MAX_FETCHES:-40}" >> "$GITHUB_OUTPUT"');
    expect(budgetRun).toContain('echo "capped=true" >> "$GITHUB_OUTPUT"');
    expect(budgetRun).toContain('echo "capped=false" >> "$GITHUB_OUTPUT"');
    // #702 review: min(10, variable) — an operator lowering the variable
    // below 10 also lowers the new-field budget (non-numeric falls back 40).
    expect(budgetRun).toContain('[[ "$var" =~ ^[0-9]+$ ]] || var=40');
    expect(budgetRun).toContain('[ "$var" -lt 10 ]');
    expect(budgetRun).toContain('echo "max=$var" >> "$GITHUB_OUTPUT"');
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
  });

  it("the R2-49 arm dispatches expand=true only when the sparse-upgrade condition is true", () => {
    const steps = jobs.upgrade.steps as YamlDoc[];
    const arm = steps.find((s) =>
      String(s.name).startsWith("Dispatch the expanded rebuild"),
    ) as YamlDoc;
    expect(arm.if).toBe("needs.generate.outputs.upgrade == 'true'");
    expect(arm.run).toContain("gh workflow run theme-on-demand.yml");
    expect(arm.run).toContain("-f expand=true");
    expect(arm.run).toContain('-f theme="$THEME_INPUT"');
    expect(arm.run).not.toContain("expand=false");
  });

  it("the arxiv-rebuild arm re-runs the SAME scope (expand=false) with an identifiable request_id marker", () => {
    const steps = jobs.upgrade.steps as YamlDoc[];
    const arm = steps.find((s) =>
      String(s.name).startsWith("Dispatch the same-scope budget-40 rebuild"),
    ) as YamlDoc;
    // Only when no R2-49 upgrade is due (that arm keeps expand=true).
    expect(arm.if).toBe(
      "needs.generate.outputs.upgrade != 'true' && needs.generate.outputs.arxiv_rebuild == 'true'",
    );
    expect(arm.run).toContain("gh workflow run theme-on-demand.yml");
    expect(arm.run).toContain("-f expand=false");
    expect(arm.run).toContain('-f theme="$THEME_INPUT"');
    // The marker rides the existing request_id input (run-name shows it);
    // it matches the workflow's REQUEST_ID_RE and pages-release's validation.
    expect(arm.run).toContain('-f request_id="arxiv-rebuild-${GITHUB_RUN_ID}"');
    expect(arm.run).not.toContain("-f expand=true");
    expect("arxiv-rebuild-12345678901".match(/^[A-Za-z0-9._:-]{1,128}$/)).toBeTruthy();
  });

  it("never loops: the follow-up finds the published lineage (capped=false), and the EXPAND gate still holds", () => {
    // budget step skipped on expand (its `if`), and the freeze arxiv_rebuild
    // block is gated on EXPAND != true; the R2-49 upgrade output is likewise
    // only computed when EXPAND != true.
    expect(withoutNewOnlyGuard(budget.if)).toBe("inputs.expand != true");
    expect(freezeRun).toContain('if [ "$EXPAND" != "true" ]');
    const upgradeBlock = freezeRun.slice(freezeRun.indexOf("upgrade=false"));
    expect(upgradeBlock).toContain('if [ "$EXPAND" != "true" ]');
    expect(freezeRun).toContain(
      'if [ "$EXPAND" != "true" ] && [ "${ARXIV_CAPPED:-false}" = "true" ]',
    );
    // The no-loop premise, behaved: once the lineage is published the budget
    // step resolves capped=false, so the follow-up never sets arxiv_rebuild.
    const r = runBudget("brand-new-field", true);
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ capped: "false", max: "40" });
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
  const out: Record<string, string> = r.status === 0 ? readOut(outFile) : {};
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

  it("a new field stays at 10 when the repo variable is ABOVE 10 (min rule)", () => {
    const r = runBudget("brand-new-field", false, "55");
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ capped: "true", max: "10" });
  });

  it("a new field honours an operator variable BELOW 10 (min rule)", () => {
    const r = runBudget("brand-new-field", false, "6");
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ capped: "true", max: "6" });
  });

  it("a new field with the variable exactly 10 stays 10", () => {
    const r = runBudget("brand-new-field", false, "10");
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ capped: "true", max: "10" });
  });

  it("a non-numeric variable falls back to the default for a new field (min(10, 40) = 10)", () => {
    const capped = runBudget("brand-new-field", false, "lots");
    expect(capped.status).toBe(0);
    expect(capped.out).toMatchObject({ capped: "true", max: "10" });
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

// ---------------------------------------------------------------------------
// Behaviour: the WHOLE freeze-step gate across EXPAND / CAPPED / truncated.
// ---------------------------------------------------------------------------

interface FreezeOpts {
  expand: "true" | "false";
  /** ARXIV_CAPPED env; undefined = the flag is unset (expand run). */
  capped?: string;
  /** arxiv_html_truncated in the result JSON; undefined = signal absent. */
  truncated?: boolean;
  depth?: number;
  nodes?: number;
  edges?: number;
  status?: string;
  exitCode?: number;
  /** generated_at older than the generate start (#699 must refuse). */
  stale?: boolean;
}

/** Run the real freeze bash with pnpm/git shims and synthetic files. */
function runFreeze(o: FreezeOpts) {
  const dir = mkdtempSync(join(tmpdir(), "r702-freeze-behave-"));
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const slug = "some-field";
  writeFileSync(join(bin, "pnpm"), `#!/usr/bin/env bash\nprintf '%s\\n' '${slug}'\n`, {
    mode: 0o755,
  });
  // `git rev-parse HEAD` for base_sha: a fixed sha, no real repo needed.
  writeFileSync(
    join(bin, "git"),
    "#!/usr/bin/env bash\nprintf '%s\\n' '0000000000000000000000000000000000000000'\n",
    { mode: 0o755 },
  );
  const themeDir = join(dir, "data", "published", "themes", slug);
  mkdirSync(themeDir, { recursive: true });
  const start = Date.now() - 60_000;
  const generatedAt = new Date(o.stale ? start - 1_000 : start + 30_000).toISOString();
  writeFileSync(
    join(themeDir, "lineage.json"),
    JSON.stringify({
      meta: { depth: o.depth ?? 1, generated_at: generatedAt },
      nodes: Array.from({ length: o.nodes ?? 40 }, (_, i) => ({ id: `n${i}` })),
      edges: Array.from({ length: o.edges ?? 10 }, (_, i) => ({ id: `e${i}` })),
    }),
  );
  const runnerTemp = join(dir, "runner-temp");
  mkdirSync(runnerTemp, { recursive: true });
  const result: Record<string, unknown> = {
    status: o.status ?? "ok",
    exit_code: o.exitCode ?? 0,
  };
  if (o.truncated !== undefined) result.arxiv_html_truncated = o.truncated;
  writeFileSync(join(runnerTemp, "theme-result.json"), JSON.stringify(result));
  const outFile = join(dir, "out");
  const file = join(dir, "freeze.sh");
  writeFileSync(file, freezeRun);
  const r = spawnSync("bash", [file], {
    encoding: "utf8",
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_OUTPUT: outFile,
      RUNNER_TEMP: runnerTemp,
      THEME_INPUT: "Some Field",
      EXPAND: o.expand,
      PRIMARY_PATH_RE: "^data/published/themes/[a-z0-9-]{1,64}$",
      GEN_STARTED_AT_MS: String(start),
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      ...(o.capped === undefined ? {} : { ARXIV_CAPPED: o.capped }),
    },
  });
  const out: Record<string, string> = r.status === 0 ? readOut(outFile) : {};
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr, out };
}

describe("the freeze-step gate behaves across EXPAND / CAPPED / truncated (#702 review)", () => {
  const cases: Array<{ name: string; opts: FreezeOpts; arxivRebuild: string }> = [
    {
      name: "quick + capped + truncated -> rebuild",
      opts: { expand: "false", capped: "true", truncated: true },
      arxivRebuild: "true",
    },
    {
      name: "quick + capped + not truncated -> no rebuild",
      opts: { expand: "false", capped: "true", truncated: false },
      arxivRebuild: "false",
    },
    {
      name: "quick + capped + signal absent -> no rebuild",
      opts: { expand: "false", capped: "true" },
      arxivRebuild: "false",
    },
    {
      name: "quick + published re-request (capped false) + truncated -> no rebuild",
      opts: { expand: "false", capped: "false", truncated: true },
      arxivRebuild: "false",
    },
    {
      name: "quick + capped flag unset + truncated -> no rebuild",
      opts: { expand: "false", truncated: true },
      arxivRebuild: "false",
    },
    {
      name: "expand run + capped + truncated -> no rebuild (EXPAND gate)",
      opts: { expand: "true", capped: "true", truncated: true },
      arxivRebuild: "false",
    },
    {
      name: "expand run + capped false + truncated -> no rebuild",
      opts: { expand: "true", capped: "false", truncated: true },
      arxivRebuild: "false",
    },
    {
      name: "expand run + capped unset + truncated -> no rebuild",
      opts: { expand: "true", truncated: true },
      arxivRebuild: "false",
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const r = runFreeze(c.opts);
      expect(r.status).toBe(0);
      expect(r.out.arxiv_rebuild).toBe(c.arxivRebuild);
    });
  }

  it("the #699 gate still refuses a stale generated_at or a non-ok result in the same script", () => {
    const stale = runFreeze({ expand: "false", capped: "true", truncated: true, stale: true });
    expect(stale.status).toBe(1);
    expect(stale.stdout).toContain("generated_at");
    const failed = runFreeze({
      expand: "false",
      capped: "true",
      truncated: true,
      status: "error",
      exitCode: 2,
    });
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain("did not succeed");
  });

  it("the R2-49 upgrade output is unchanged by the arxiv gate", () => {
    // sparse quick result -> upgrade; depth 2 -> no upgrade; expand run -> false.
    expect(
      runFreeze({ expand: "false", capped: "true", truncated: true, depth: 1, nodes: 10, edges: 2 })
        .out.upgrade,
    ).toBe("true");
    expect(
      runFreeze({ expand: "false", capped: "true", truncated: true, depth: 2, nodes: 10, edges: 2 })
        .out.upgrade,
    ).toBe("false");
    expect(runFreeze({ expand: "true", depth: 1, nodes: 10, edges: 2 }).out.upgrade).toBe("false");
  });
});
