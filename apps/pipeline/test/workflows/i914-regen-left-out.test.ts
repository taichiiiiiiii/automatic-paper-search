/**
 * #914 (follow-up of #618 / PR #912): regen-themes.yml
 *  - lists every exit-4 (incomplete) theme with its result-JSON message in
 *    the job summary, and raises the #618 left-out refusal (message starts
 *    with LEFT_OUT_REFUSAL_PREFIX) as an `::error::` and a failed `verdict`
 *    (the watchdog reads the run's conclusion), so a theme stuck on an
 *    OpenAlex merge is visible;
 *  - has an `allow_left_out` input (comma-separated themes, default
 *    empty; `allow_incomplete` is its deprecated alias) that passes
 *    `--allow-left-out` ONLY for the listed themes (#916: never
 *    `--allow-incomplete`, so the expansion gate still applies).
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

describe("#914/#916 allow_left_out input (allow_incomplete = deprecated alias)", () => {
  it("are optional string inputs defaulting to empty, read only through env", () => {
    for (const name of ["allow_left_out", "allow_incomplete"]) {
      expect(doc.on.workflow_dispatch.inputs[name]).toMatchObject({
        type: "string",
        default: "",
        required: false,
      });
      expect(run).not.toContain(`inputs.${name}`);
    }
    expect(regen?.env.ALLOW_LEFT_OUT).toBe("${{ inputs.allow_left_out }}");
    expect(regen?.env.ALLOW_INCOMPLETE).toBe("${{ inputs.allow_incomplete }}");
    // Never a global flag: only the per-theme array carries it.
    expect(run).not.toMatch(/guard_flags\+=\(--allow-(incomplete|left-out)\)/);
    expect(run).toContain('${theme_flags[@]+"${theme_flags[@]}"}');
    // #916: the step never passes --allow-incomplete (it skips the
    // expansion gate too).
    expect(run).not.toMatch(/theme_flags\+=\(--allow-incomplete\)/);
    expect(run).toContain("theme_flags+=(--allow-left-out)");
  });

  const snippet = run.slice(
    run.indexOf("# allow-left-out-input: begin"),
    run.indexOf("# allow-left-out-input: end"),
  );
  const probe = (value: string, alias = "") => {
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
          `echo "n=\${#allow_left_out[@]}"; printf '%s|' \${allow_left_out[@]+"\${allow_left_out[@]}"}`,
      ],
      {
        cwd,
        encoding: "utf8",
        env: { ALLOW_LEFT_OUT: value, ALLOW_INCOMPLETE: alias, PATH: process.env.PATH },
      },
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

  it("appends the deprecated allow_incomplete alias to the same list (with a warning)", () => {
    const r = probe("Graph Neural Network", " low-rank-adaptation ");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(
      "::warning::allow_incomplete is a deprecated alias of allow_left_out",
    );
    expect(r.stdout).toMatch(/n=2\nGraph Neural Network\|Low-Rank Adaptation\|$/);
    expect(probe("", "Beta Theme").stdout).toMatch(/n=1\nBeta Theme\|$/);
    expect(probe("Beta Theme").stdout).not.toContain("deprecated");
  });

  it("#916 review: a theme in both lists (or twice, or as name and slug) is listed once", () => {
    const r = probe(
      "Low-Rank Adaptation, Beta Theme,Beta Theme",
      "low-rank-adaptation , Beta Theme",
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/n=2\nLow-Rank Adaptation\|Beta Theme\|$/);
  });

  it("#916 review: the deprecation warning only when allow_incomplete names a theme", () => {
    for (const blank of [" ", " , ", ",,"])
      expect(probe("Beta Theme", blank).stdout).not.toContain("deprecated");
    expect(probe("Beta Theme", " , Beta Theme").stdout).toContain(
      "::warning::allow_incomplete is a deprecated alias of allow_left_out",
    );
  });

  it("fails the step on an invalid entry or a newline", () => {
    const bad = probe("ok theme,$(touch x)");
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("::error::invalid allow_left_out entry");
    expect(probe("", "$(touch x)").stdout).toContain("::error::invalid allow_left_out entry");
    const nl = probe("A theme\nB theme");
    expect(nl.status).toBe(1);
    expect(nl.stdout).toContain("must not contain newline");
    expect(probe("", "A theme\rB").status).toBe(1);
  });
});

describe("#914 exit-4 visibility (regen step end to end, fake CLI)", () => {
  it("pins the left-out prefix to the gate's message", () => {
    expect(regen?.env.LEFT_OUT_PREFIX).toBe(LEFT_OUT_REFUSAL_PREFIX);
  });

  /** Runs the whole step with a fake `pnpm`: Alpha exits 0, Beta 4 with a
   * #618 refusal, Gamma 4 with another incompleteness, Delta 6 (so every
   * array is non-empty: macOS bash 3.2 aborts on an empty "${a[@]}"). */
  function simulate(
    allowLeftOut: string,
    {
      alias = "",
      themes = "Alpha Theme,Beta Theme,Gamma Theme,Delta Theme",
      lcAll,
    }: { alias?: string; themes?: string; lcAll?: string } = {},
  ) {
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
theme=""; rj=""; alo=0
while [ $# -gt 0 ]; do
  case "$1" in --theme) theme="$2"; shift ;; --result-json) rj="$2"; shift ;; --allow-left-out) alo=1 ;; esac
  shift
done
out() { jq -n --arg t "$theme" --arg s "$1" --arg m "$2" --argjson c "$3" \\
  '{schema_version:"theme-run-result-v1",theme:$t,status:$s,exit_code:$c,message:$m}' > "$rj"; exit "$3"; }
case "$theme" in
  "Alpha Theme") out ok "wrote x" 0 ;;
  "Beta Theme") [ "$alo" = 1 ] && out ok "wrote beta" 0; out incomplete "${LEFT_OUT_REFUSAL_PREFIX} 2 requested id(s) (merged) and 1 published node(s) missing
from the result (openalex:W4307934937)" 4 ;;
  "Gamma Theme") out incomplete "expansion failed for 3 of 9 lists" 4 ;;
  # #916: the expansion gate still refuses under --allow-left-out.
  "Epsilon Theme") out incomplete "1 of 4 expansion(s) failed and 2 published node(s) missing" 4 ;;
  # Multi-line, multi-byte messages (summary flattening / clipping).
  "Zeta Theme") out incomplete "$(printf '漢%.0s' $(seq 1 450))" 4 ;;
  "Eta Theme") out regression_refused "$(printf 'would shrink\\nsecond line ')$(printf 'é%.0s' $(seq 1 450))" 6 ;;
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
        THEMES_INPUT: themes,
        ALLOW_SHRINK: "true",
        ALLOW_REAUDIT: "false",
        ALLOW_LEFT_OUT: allowLeftOut,
        ALLOW_INCOMPLETE: alias,
        ...(lcAll ? { LC_ALL: lcAll } : {}),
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
    // Nobody got an override.
    expect(argv).toHaveLength(4);
    for (const a of argv) expect(a).not.toMatch(/--allow-(incomplete|left-out)/);
    expect(summary).not.toContain("Rebuilt with");
    expect(summary).not.toContain("Listed in allow_left_out");
    expect(r.stdout).not.toContain("is listed in allow_left_out");
  });

  it("passes --allow-left-out (never --allow-incomplete) only to the listed theme and reports unmatched entries", () => {
    const { r, argv, summary, output } = simulate("Beta Theme, Nobody Theme");
    expect(r.status).toBe(0);
    for (const a of argv) expect(a).not.toContain("--allow-incomplete");
    const withFlag = argv.filter((a) => a.includes("--allow-left-out"));
    expect(withFlag).toHaveLength(1);
    expect(withFlag[0]).toContain("--theme Beta Theme");
    expect(r.stdout).toContain(
      "::warning::allow_left_out: Beta Theme is rebuilt with --allow-left-out",
    );
    expect(r.stdout).toContain(
      "::warning::allow_left_out entry matched no regenerated theme: Nobody Theme",
    );
    expect(summary).toContain("- Rebuilt with --allow-left-out (allow_left_out): Beta Theme");
    expect(output).toContain("left_out=0\n");
    expect(output).toContain("succeeded=2\n");
  });

  it("#916: the deprecated allow_incomplete alias also passes --allow-left-out", () => {
    const { r, argv, summary } = simulate("", { alias: "Beta Theme" });
    expect(r.status).toBe(0);
    for (const a of argv) expect(a).not.toContain("--allow-incomplete");
    expect(argv.filter((a) => a.includes("--allow-left-out"))).toEqual([
      expect.stringContaining("--theme Beta Theme"),
    ]);
    expect(summary).toContain("- Rebuilt with --allow-left-out (allow_left_out): Beta Theme");
  });

  it("#916: the expansion gate still blocks a listed theme; only rc=0 themes are listed as rebuilt", () => {
    const { r, argv, summary, output } = simulate("Beta Theme,Epsilon Theme", {
      themes: "Beta Theme,Epsilon Theme,Delta Theme",
    });
    expect(r.status).toBe(0);
    expect(argv.find((a) => a.includes("--theme Epsilon Theme"))).toContain("--allow-left-out");
    expect(r.stdout).toMatch(
      /::warning::regen incomplete \(exit 4\) for Epsilon Theme; previous build retained: 1 of 4 expansion/,
    );
    expect(summary).toContain("  - incomplete: Epsilon Theme — 1 of 4 expansion(s) failed");
    expect(summary).toContain("- Rebuilt with --allow-left-out (allow_left_out): Beta Theme");
    expect(summary).not.toMatch(/Rebuilt with[^\n]*Epsilon/);
    expect(output).toContain("succeeded=1\n");
    // Matched (it was attempted), so no "matched no regenerated theme".
    expect(r.stdout).not.toContain("matched no regenerated theme");
    // #916 review: a listed theme that is still refused is an error and
    // a summary line, not only the generic exit-4 warning.
    expect(r.stdout).toMatch(
      /::error::Epsilon Theme is listed in allow_left_out but its rebuild was refused \(exit 4;[^\n]*1 of 4 expansion/,
    );
    expect(r.stdout).not.toMatch(/::error::Beta Theme is listed/);
    expect(summary).toContain(
      "- Listed in allow_left_out but refused: Epsilon Theme — exit 4: 1 of 4 expansion(s) failed",
    );
    expect(summary).not.toMatch(/Listed in allow_left_out but refused: (Beta|Delta)/);
  });

  it("#916: messages are one line and clipped to 400 code points, never a cut UTF-8 sequence", () => {
    for (const lcAll of [undefined, "C"]) {
      const { r, summary } = simulate("", {
        themes: "Alpha Theme,Zeta Theme,Eta Theme",
        ...(lcAll ? { lcAll } : {}),
      });
      expect(r.status).toBe(0);
      expect(summary).not.toContain("\uFFFD");
      expect(r.stdout).not.toContain("\uFFFD");
      const zeta = summary.split("\n").find((l) => l.startsWith("  - incomplete: Zeta Theme — "));
      expect(zeta).toBe(`  - incomplete: Zeta Theme — ${"漢".repeat(400)}`);
      const eta = summary.split("\n").find((l) => l.startsWith("  - refused: Eta Theme — "));
      const etaMsg = `would shrink second line ${"é".repeat(450)}`;
      expect(eta).toBe(`  - refused: Eta Theme — ${[...etaMsg].slice(0, 400).join("")}`);
      expect(summary).not.toMatch(/^second line/m);
    }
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
