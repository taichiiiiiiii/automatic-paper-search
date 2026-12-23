/**
 * #864 follow-up (run 51223343193): snapshot-capture.yml's "Write run.json"
 * step embeds a `node -e '...'` script in single quotes; an apostrophe in a
 * JS comment ("this runner's model", added by #860/#864) closed the quote,
 * so bash refused the whole step and no capture since could be uploaded.
 * Every bash `run:` step of every workflow (and the composite action) must
 * parse with `bash -n`.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jobsOf, readAllWorkflows, readCompositeAction, type YamlDoc } from "./helpers.js";

/** Bash `run:` scripts of a job (skips steps on another shell). */
function bashRuns(job: YamlDoc, fallback: string | undefined): Array<[string, string]> {
  const jobShell: string | undefined = job?.defaults?.run?.shell ?? fallback;
  const out: Array<[string, string]> = [];
  for (const [i, step] of ((job?.steps ?? []) as YamlDoc[]).entries()) {
    if (typeof step?.run !== "string") continue;
    const shell: string | undefined = step.shell ?? jobShell;
    if (shell !== undefined && !shell.includes("bash")) continue;
    out.push([String(step.name ?? `step ${i}`), step.run]);
  }
  return out;
}

function bashSyntaxError(script: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), "wf-bash-n-"));
  try {
    const file = join(dir, "step.sh");
    writeFileSync(file, script);
    const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
    return r.status === 0 ? null : r.stderr.trim() || `bash -n exited ${r.status}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("every bash run step parses (bash -n)", () => {
  it("workflows and the composite action", () => {
    const failures: string[] = [];
    let checked = 0;
    for (const [file, doc] of readAllWorkflows()) {
      const fallback: string | undefined = doc?.defaults?.run?.shell;
      for (const [jobId, job] of jobsOf(doc))
        for (const [name, run] of bashRuns(job, fallback)) {
          checked += 1;
          const err = bashSyntaxError(run);
          if (err !== null) failures.push(`${file} ${jobId} "${name}": ${err}`);
        }
    }
    const action = readCompositeAction();
    for (const [name, run] of bashRuns(action?.runs, undefined)) {
      checked += 1;
      const err = bashSyntaxError(run);
      if (err !== null) failures.push(`setup-pnpm "${name}": ${err}`);
    }
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(100);
  });

  it("catches a quote closed by an apostrophe in an inline node -e script", () => {
    const script = "node -e '\n  // this runner's model\n  console.log(1);\n' \"$out\"\n";
    expect(bashSyntaxError(script)).not.toBeNull();
    expect(bashSyntaxError(script.replace("runner's", "runner"))).toBeNull();
  });
});
