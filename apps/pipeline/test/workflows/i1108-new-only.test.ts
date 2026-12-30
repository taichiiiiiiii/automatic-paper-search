/**
 * #1108 (design 57 §19.9.4, D-57-49): the `new_only` input of
 * theme-on-demand.yml. The stop before the generation (this file runs the real
 * step script), what it skips, and who passes the input on. The guard itself,
 * the look at the tip in every promote attempt, is release/newOnly1108.test.ts.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { themeSlug } from "@paperpilot/core/slug";
import { describe, expect, it } from "vitest";
import {
  jobsOf,
  listWorkflowFiles,
  NEW_ONLY_GUARD,
  readWorkflow,
  readWorkflowRawText,
  withoutNewOnlyGuard,
  type YamlDoc,
} from "./helpers.js";

const doc = readWorkflow("theme-on-demand.yml");
const jobs = Object.fromEntries(jobsOf(doc)) as Record<string, YamlDoc>;
const steps = jobs.generate.steps as YamlDoc[];
const at = steps.findIndex((s) => s.id === "new_only");
const stop = steps[at] as YamlDoc;
const later = steps.slice(at + 1);

describe("#1108: the new_only input and the stop before the generation", () => {
  it("is a boolean input that defaults to false", () => {
    expect(doc.on.workflow_dispatch.inputs.new_only).toMatchObject({
      required: false,
      default: false,
      type: "boolean",
    });
  });

  it("runs right after the checkout, only with new_only, and may fail the job", () => {
    expect(String(steps[at - 1]!.uses)).toMatch(/^actions\/checkout@/);
    expect(stop.if).toBe("inputs.new_only == true");
    expect(stop["continue-on-error"]).toBeUndefined();
    expect(String(stop.run)).not.toContain("${{");
    expect(jobs.generate.outputs.already_published).toBe("${{ steps.new_only.outputs.exists }}");
  });

  it("every later step requires that it did not stop, as a plain conjunction", () => {
    expect(later.length).toBeGreaterThanOrEqual(18);
    for (const s of later) {
      const top = String(s.if).replace(/\([^()]*\)/g, "");
      expect(top, String(s.name)).toContain(NEW_ONLY_GUARD);
      expect(top, String(s.name)).not.toContain("||");
    }
    const always = later.filter((s) => /always\(\)/.test(String(s.if)));
    expect(always.map((s) => s.name)).toEqual([
      "Fingerprint the caches to save",
      "Save upstream fetch cache",
    ]);
  });

  it("a red stop (a re-run, an unreadable manifest) runs no later step, so it saves no cache", () => {
    // The stop failed: it has no output, and what comes after it was skipped.
    const value = (cond: string, over: Record<string, string> = {}) => {
      const js = cond
        .replace(/steps\.([\w-]+)\.(outputs\.)?(\w+)/g, (path, id, output) =>
          JSON.stringify(over[path] ?? (output ? "" : id === "new_only" ? "failure" : "skipped")),
        )
        .replace(/always\(\)/g, "true");
      expect(js).toMatch(/^(?:true|"[\w-]*"|'[\w-]*'|[!=]==?|&&|\|\||[()\s])+$/);
      return Boolean(new Function(`return (${js});`)());
    };
    const evenAfterAFailure = later.filter((s) => /always\(\)|failure\(\)/.test(String(s.if)));
    expect(evenAfterAFailure.length).toBeGreaterThanOrEqual(2);
    const guarded = { "steps.rerun_guard.outcome": "success" };
    for (const s of evenAfterAFailure) {
      expect(value(String(s.if)), String(s.name)).toBe(false);
      // Not vacuous: a build that failed later on still saves what it fetched.
      expect(value(String(s.if), guarded), String(s.name)).toBe(true);
    }
    // Every other step that saves needs a job without a failure.
    const saves = later.filter((s) => /^actions\/cache/.test(String(s.uses)));
    expect(saves.length).toBeGreaterThanOrEqual(4);
    for (const s of saves) expect(s["continue-on-error"]).toBeUndefined();
    expect(later.findIndex((s) => s.id === "rerun_guard")).toBeGreaterThanOrEqual(0);
  });

  it("without the input every condition is what it was before", () => {
    // The skipped step has no output, so the guard is `'' != 'true'`.
    expect(later.map((s) => withoutNewOnlyGuard(s.if)).filter((c) => c !== undefined)).toEqual([
      "steps.cpu_gate.outputs.drift == 'true'",
      "inputs.expand != true",
      "inputs.expand != true",
      "inputs.expand == true",
      "always() && steps.cpu_gate.outputs.drift != 'true' && steps.rerun_guard.outcome == 'success'",
      "always() && steps.cpu_gate.outputs.drift != 'true' && steps.rerun_guard.outcome == 'success' && (steps.cache_after.outputs.fetch == '' || steps.cache_after.outputs.fetch != steps.cache_before.outputs.fetch)",
      "success() && (steps.cache_after.outputs.vectors == '' || steps.cache_after.outputs.vectors != steps.cache_before.outputs.vectors)",
    ]);
  });

  it("an early stop skips promote (so the run is green) and everything after it", () => {
    // No status function: a failed generate still skips it, as before.
    expect(jobs.promote.if).toBe("needs.generate.outputs.already_published != 'true'");
    expect(jobs.release.if).toBe("needs.promote.outputs.changed == 'true'");
    expect(jobs["ingest-shadow"].if).toContain("needs.promote.outputs.changed == 'true'");
    expect(jobs.upgrade.if).toContain("needs.release.result == 'success' && ");
    expect(jobs["prod-e2e"].if).toContain("needs.release.result == 'success' && ");
    // The two always() jobs: neither runs after a success + skips.
    expect(jobs["post-publish-alert"].if).toBe(
      "always() && (needs.release.result == 'failure' || needs.release.result == 'success')",
    );
    expect(jobs["cpu-retry"].if).toContain("needs.generate.result == 'failure'");
  });

  it("the promote step gets the input", () => {
    const promote = (jobs.promote.steps as YamlDoc[]).find((s) => s.id === "promote") as YamlDoc;
    expect(promote.env.PROMOTE_NEW_ONLY).toBe("${{ inputs.new_only }}");
    expect(promote.env.PROMOTE_RUN_ATTEMPT).toBe("${{ github.run_attempt }}");
    expect(stop.env.RUN_ATTEMPT).toBe("${{ github.run_attempt }}");
  });
});

describe("#1108: the stop's script", () => {
  function run(
    theme: string,
    tree: { dirs?: string[]; file?: string; manifest?: string | null },
    attempt = "1",
  ) {
    const root = mkdtempSync(join(tmpdir(), "i1108-"));
    const themes = join(root, "data", "published", "themes");
    mkdirSync(themes, { recursive: true });
    for (const d of tree.dirs ?? []) mkdirSync(join(themes, d));
    if (tree.file) writeFileSync(join(themes, tree.file), "x");
    if (tree.manifest !== null)
      writeFileSync(join(themes, "themes-manifest.json"), tree.manifest ?? "[]\n");
    const output = join(root, "output");
    writeFileSync(output, "");
    const r = spawnSync("bash", ["-c", String(stop.run)], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        LC_ALL: String(stop.env.LC_ALL),
        THEME_INPUT: theme,
        RUN_ATTEMPT: attempt,
        GITHUB_OUTPUT: output,
      },
    });
    return { status: r.status, log: r.stdout + r.stderr, output: readFileSync(output, "utf8") };
  }

  it("absent: goes on", () => {
    const r = run("Alpha Beta", { dirs: ["alpha", "alpha-betas"], manifest: '[{"slug":"alpha"}]' });
    expect(r).toMatchObject({ status: 0, output: "exists=false\n" });
  });

  it("there by directory, by any file at the path, or by a manifest row: stops green, no name", () => {
    for (const tree of [
      { dirs: ["alpha-beta"], manifest: null },
      { file: "alpha-beta" },
      { manifest: '[{"slug":"gamma"},{"slug":"alpha-beta","title":"x"}]' },
    ]) {
      const r = run("Alpha Beta", tree);
      expect(r).toMatchObject({ status: 0, output: "exists=true\n" });
      expect(r.log).toContain("::notice::new_only (#1108)");
      expect(r.log).not.toMatch(/alpha/i);
    }
  });

  it("a re-run: red when the theme is there (no output, no name), as before when it is not", () => {
    for (const attempt of ["2", "3", "10", ""]) {
      for (const tree of [{ dirs: ["alpha-beta"] }, { manifest: '[{"slug":"alpha-beta"}]' }]) {
        const r = run("Alpha Beta", tree, attempt);
        expect(r).toMatchObject({ status: 1, output: "" });
        expect(r.log).toContain(
          "::error::new_only (#1108): develop already has this theme and this is a re-run; check the site, or run pages.yml",
        );
        expect(r.log).not.toMatch(/alpha/i);
      }
    }
    expect(run("Alpha Beta", {}, "2")).toMatchObject({ status: 0, output: "exists=false\n" });
  });

  it("an unreadable manifest is an error, not absent", () => {
    for (const manifest of [
      null,
      "",
      "{",
      "{}",
      "null",
      "[null]",
      '["alpha-beta"]',
      '[{"theme":"alpha-beta"}]',
      '[{"slug":""}]',
      '[{"slug":"Alpha Beta"}]',
      '[{"slug":"a\\nb"}]',
    ]) {
      const r = run("Alpha Beta", { manifest });
      expect(r.status, String(manifest)).toBe(1);
      expect(r.output).toBe("");
      expect(r.log).toContain("::error::new_only (#1108)");
      expect(r.log).not.toMatch(/alpha/i);
    }
  });

  it("makes the slug themeSlug() makes, for every shape the input rule lets in", () => {
    for (const theme of [
      "Vision Transformer",
      "a-",
      "A__b  c",
      "3D--Gaussian_Splatting ",
      "x".repeat(80),
      `${"ab ".repeat(26)}zz`,
      `${"y".repeat(63)} tail`,
      `${"y".repeat(62)}- -tail`,
      "RLHF",
    ]) {
      const slug = themeSlug(theme);
      expect(run(theme, { dirs: [slug] }).output, theme).toBe("exists=true\n");
      expect(run(theme, { manifest: JSON.stringify([{ slug }]) }).output, theme).toBe(
        "exists=true\n",
      );
    }
  });
});

describe("#1108: who passes new_only on", () => {
  const dispatches = (file: string) =>
    readWorkflowRawText(file)
      .split("\n")
      .filter((l) => /gh workflow run theme-on-demand\.yml/.test(l) && !/^\s*#/.test(l));

  it("cpu-retry does; the two follow-ups (expand-, arxiv-rebuild-) do not", () => {
    const retry = (jobs["cpu-retry"].steps as YamlDoc[])[0] as YamlDoc;
    expect(retry.env.NEW_ONLY).toBe("${{ inputs.new_only }}");
    expect(retry.run).toContain('-f new_only="$NEW_ONLY"');
    const followUps = jobs.upgrade.steps as YamlDoc[];
    expect(followUps).toHaveLength(2);
    expect(followUps[0]!.run).toContain('request_id="expand-');
    expect(followUps[1]!.run).toContain('request_id="arxiv-rebuild-');
    for (const s of followUps) expect(JSON.stringify(s)).not.toMatch(/new_only/i);
  });

  it("no other workflow sends it", () => {
    const sending = listWorkflowFiles().flatMap((f) =>
      dispatches(f)
        .filter((l) => l.includes("new_only"))
        .map(() => f),
    );
    expect(sending).toEqual(["theme-on-demand.yml"]);
  });
});
