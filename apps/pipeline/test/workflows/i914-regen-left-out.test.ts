/**
 * #914 (follow-up of #618 / PR #912): regen-themes.yml
 *  - lists every exit-4 (incomplete) theme with its result-JSON message in
 *    the job summary, and raises the #618 left-out refusal (message starts
 *    with LEFT_OUT_REFUSAL_PREFIX) as an `::error::` and a failed `verdict`
 *    (the watchdog reads the run's conclusion), so a theme stuck on an
 *    OpenAlex merge is visible;
 *  - has an `allow_incomplete` input (comma-separated themes, default
 *    empty) that passes `--allow-incomplete` ONLY for the listed themes.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEFT_OUT_REFUSAL_PREFIX } from "../../src/lineage/fetch-state/completeness.js";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

const doc = readWorkflow("regen-themes.yml");
const job = (id: string): YamlDoc => {
  const found = jobsOf(doc).find(([j]) => j === id);
  if (!found) throw new Error(`job ${id} not found`);
  return found[1];
};
const gen = job("generate");
const regen = (gen.steps as YamlDoc[]).find((s) => s.name === "Regenerate requested themes");
const run = regen?.run as string;

describe("#914 allow_incomplete input", () => {
  it("is an optional string input defaulting to empty, read only through env", () => {
    expect(doc.on.workflow_dispatch.inputs.allow_incomplete).toMatchObject({
      type: "string",
      default: "",
      required: false,
    });
    expect(regen?.env.ALLOW_INCOMPLETE).toBe("${{ inputs.allow_incomplete }}");
    expect(run).not.toContain("inputs.allow_incomplete");
    // Never a global flag: only the per-theme array carries it.
    expect(run).not.toMatch(/guard_flags\+=\(--allow-incomplete\)/);
    expect(run).toContain('${theme_flags[@]+"${theme_flags[@]}"}');
  });

  const snippet = run.slice(
    run.indexOf("# allow-incomplete-input: begin"),
    run.indexOf("# allow-incomplete-input: end"),
  );
  const probe = (value: string) => {
    const cwd = mkdtempSync(join(tmpdir(), "i914-ai-"));
    mkdirSync(join(cwd, "data/published/themes/low-rank-adaptation"), { recursive: true });
    writeFileSync(
      join(cwd, "data/published/themes/low-rank-adaptation/lineage.json"),
      JSON.stringify({ meta: { theme: "Low-Rank Adaptation" } }),
    );
    return spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail\nTHEME_RE='^[A-Za-z0-9][A-Za-z0-9 _-]{1,79}$'\n${snippet}\n` +
          `echo "n=\${#allow_incomplete[@]}"; printf '%s|' \${allow_incomplete[@]+"\${allow_incomplete[@]}"}`,
      ],
      { cwd, encoding: "utf8", env: { ALLOW_INCOMPLETE: value, PATH: process.env.PATH } },
    );
  };

  it("parses names and published slugs; empty means none", () => {
    // printf with no operands still prints one "|".
    expect(probe("").stdout).toBe("n=0\n|");
    expect(probe(" , ").stdout).toBe("n=0\n|");
    const r = probe(" Graph Neural Network , low-rank-adaptation,unknown-slug");
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("n=3\nGraph Neural Network|Low-Rank Adaptation|unknown-slug|");
  });

  it("fails the step on an invalid entry or a newline", () => {
    const bad = probe("ok theme,$(touch x)");
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("::error::invalid allow_incomplete entry");
    const nl = probe("A theme\nB theme");
    expect(nl.status).toBe(1);
    expect(nl.stdout).toContain("::error::allow_incomplete must not contain newline");
  });
});

describe("#914 exit-4 visibility (regen step end to end, fake CLI)", () => {
  it("pins the left-out prefix to the gate's message", () => {
    expect(regen?.env.LEFT_OUT_PREFIX).toBe(LEFT_OUT_REFUSAL_PREFIX);
  });

  /** Runs the whole step with a fake `pnpm`: Alpha exits 0, Beta 4 with a
   * #618 refusal, Gamma 4 with another incompleteness, Delta 6 (so every
   * array is non-empty: macOS bash 3.2 aborts on an empty "${a[@]}"). */
  function simulate(allowIncomplete: string) {
    const cwd = mkdtempSync(join(tmpdir(), "i914-run-"));
    const bin = join(cwd, "bin");
    mkdirSync(bin);
    const log = join(cwd, "argv.log");
    const fake = join(bin, "pnpm");
    writeFileSync(
      fake,
      `#!/bin/bash
case "$*" in *regenPendingCli.ts*) exit 0 ;; esac
printf '%s\\n' "$*" >> "$ARGV_LOG"
theme=""; rj=""
while [ $# -gt 0 ]; do
  case "$1" in --theme) theme="$2"; shift ;; --result-json) rj="$2"; shift ;; esac
  shift
done
out() { jq -n --arg t "$theme" --arg s "$1" --arg m "$2" --argjson c "$3" \\
  '{schema_version:"theme-run-result-v1",theme:$t,status:$s,exit_code:$c,message:$m}' > "$rj"; exit "$3"; }
case "$theme" in
  "Alpha Theme") out ok "wrote x" 0 ;;
  "Beta Theme") out incomplete "${LEFT_OUT_REFUSAL_PREFIX} 2 requested id(s) (merged) and 1 published node(s) missing
from the result (openalex:W4307934937)" 4 ;;
  "Gamma Theme") out incomplete "expansion failed for 3 of 9 lists" 4 ;;
  *) out regression_refused "would shrink" 6 ;;
esac
`,
    );
    chmodSync(fake, 0o755);
    const summary = join(cwd, "summary.md");
    const output = join(cwd, "output.txt");
    writeFileSync(summary, "");
    writeFileSync(output, "");
    const r = spawnSync("bash", ["-c", run], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        ARGV_LOG: log,
        LEFT_OUT_REFUSAL_PREFIX,
        THEMES_INPUT: "Alpha Theme,Beta Theme,Gamma Theme,Delta Theme",
        ALLOW_SHRINK: "true",
        ALLOW_REAUDIT: "false",
        ALLOW_INCOMPLETE: allowIncomplete,
        LEFT_OUT_PREFIX: regen?.env.LEFT_OUT_PREFIX,
        THEME_RE: regen?.env.THEME_RE,
        PENDING_FILE: join(cwd, "pending.json"),
        RUNNER_TEMP: cwd,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_OUTPUT: output,
      },
    });
    const argv = readFileSync(log, "utf8").trim().split("\n");
    return {
      r,
      argv,
      summary: readFileSync(summary, "utf8"),
      output: readFileSync(output, "utf8"),
    };
  }

  it("lists exit-4 themes with their message, errors on the #618 refusal, counts left_out", () => {
    const { r, summary, output, argv } = simulate("");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(
      /::error::regen refused for Beta Theme: OpenAlex left out published works \(#618, exit 4\);.*openalex:W4307934937/,
    );
    // A multi-line message never yields a second (command) line.
    expect(r.stdout).not.toMatch(/\nfrom the result/);
    expect(r.stdout).toMatch(
      /::warning::regen incomplete \(exit 4\) for Gamma Theme; previous build retained: expansion failed/,
    );
    expect(r.stdout).not.toMatch(/::error::[^\n]*Gamma Theme/);
    expect(summary).toContain(
      "- Incomplete (exit 4): 2 (OpenAlex left out published works, #618: 1)",
    );
    expect(summary).toMatch(
      / {2}- left out \(#618\): Beta Theme — OpenAlex's batch answer left out 2/,
    );
    expect(summary).toContain("  - incomplete: Gamma Theme — expansion failed for 3 of 9 lists");
    expect(output).toContain("left_out=1\n");
    expect(output).toContain("refused=1\n");
    expect(output).toContain("succeeded=1\n");
    // Nobody got --allow-incomplete.
    expect(argv).toHaveLength(4);
    for (const a of argv) expect(a).not.toContain("--allow-incomplete");
  });

  it("passes --allow-incomplete only to the listed theme and reports unmatched entries", () => {
    const { r, argv, summary } = simulate("Beta Theme, Nobody Theme");
    expect(r.status).toBe(0);
    const withFlag = argv.filter((a) => a.includes("--allow-incomplete"));
    expect(withFlag).toHaveLength(1);
    expect(withFlag[0]).toContain("--theme Beta Theme");
    expect(r.stdout).toContain(
      "::warning::allow_incomplete: Beta Theme is rebuilt with --allow-incomplete",
    );
    expect(r.stdout).toContain(
      "::warning::allow_incomplete entry matched no regenerated theme: Nobody Theme",
    );
    expect(summary).toContain("- Rebuilt with --allow-incomplete (allow_incomplete): Beta Theme");
  });
});

describe("#914 verdict", () => {
  it("fails the run (after promote) when the left-out gate refused a theme", () => {
    expect(gen.outputs.left_out).toBe("${{ steps.regen.outputs.left_out }}");
    const v = job("verdict");
    expect(v.needs).toEqual(["generate", "promote"]);
    const s = v.steps[0];
    expect(s.env.LEFT_OUT).toBe("${{ needs.generate.outputs.left_out }}");
    const probe = (leftOut: string) =>
      spawnSync("bash", ["-c", s.run], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GENERATE_RESULT: "success",
          PROMOTE_RESULT: "success",
          SUCCEEDED: "3",
          DEGRADED: "0",
          REFUSED: "0",
          LEFT_OUT: leftOut,
        },
      });
    expect(probe("0").status).toBe(0);
    expect(probe("").status).toBe(0);
    const bad = probe("1");
    expect(bad.status).toBe(1);
    expect(bad.stdout).toMatch(/::error::1 theme rebuild\(s\) refused because OpenAlex left out/);
  });
});
