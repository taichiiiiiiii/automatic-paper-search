/**
 * #948 (leftovers of #945):
 *  1. the cpu-retry "did not see the new run" warning prints the real poll
 *     window (`CPU_RETRY_POLL_SECONDS`), not a literal 60;
 *  2. cpu-retry does not re-dispatch on a "Re-run failed jobs" of a
 *     drift-stopped run (`github.run_attempt > 1`);
 *  3. regen-retry does not dispatch regen-themes while one is queued or
 *     running; if the list cannot be read it dispatches as before and warns.
 * All run the real step script against a fake `gh`.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readWorkflow, type YamlDoc } from "./helpers.js";

const tmp = mkdtempSync(join(tmpdir(), "i948-"));

function stepOf(file: string, job: string, name: RegExp): YamlDoc {
  const j = (readWorkflow(file).jobs as Record<string, YamlDoc>)[job]!;
  const s = (j.steps as YamlDoc[]).find((x) => name.test(String(x.name)));
  if (!s) throw new Error(`${file}: no step ${name}`);
  return s;
}

function fakeGh(script: string): { bin: string; log: string } {
  const bin = mkdtempSync(join(tmp, "bin-"));
  const log = join(bin, "gh.log");
  writeFileSync(log, "");
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\n${script.replaceAll("@LOG@", log)}\n`);
  chmodSync(join(bin, "gh"), 0o755);
  return { bin, log };
}

const RETRY: ReadonlyArray<[string, string]> = [
  ["theme-feeds.yml", "feeds"],
  ["regen-themes.yml", "generate"],
  ["theme-on-demand.yml", "generate"],
];

describe("#948 cpu-retry", () => {
  for (const [file] of RETRY) {
    const step = stepOf(file, "cpu-retry", /Re-dispatch/);
    const env = step.env as Record<string, string>;
    const run = (extra: Record<string, string>) => {
      const { bin, log } = fakeGh(
        `if [ "$1 $2" = "run list" ]; then exit 0; fi\nprintf '%s\\n' "$@" >> @LOG@`,
      );
      const e: Record<string, string> = {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        GH_TOKEN: "x",
        GH_REPO_FULL: "o/r",
        REF_NAME: "develop",
        ATTEMPT: "1",
        MAX_ATTEMPTS: "4",
        GITHUB_RUN_ID: "100",
        CPU_RETRY_POLL_INTERVAL: "0",
      };
      for (const [k, v] of Object.entries(env)) {
        if (k in e) continue;
        const m = /^\$\{\{ inputs\.([a-z_]+) \}\}$/.exec(String(v));
        if (m) e[k] = `v-${m[1]}`;
        else if (!String(v).includes("${{")) e[k] = String(v);
      }
      Object.assign(e, extra);
      const r = spawnSync("bash", ["-c", String(step.run)], { env: e, encoding: "utf8" });
      return { status: r.status, out: r.stdout, called: readFileSync(log, "utf8") };
    };

    describe(file, () => {
      it("passes github.run_attempt via env", () => {
        expect(env.RUN_ATTEMPT).toBe("${{ github.run_attempt }}");
        expect(String(step.run)).not.toContain("${{");
      });
      it("prints the real poll window in the lost-dispatch warning", () => {
        const r = run({ CPU_RETRY_POLL_SECONDS: "2" });
        expect(r.status).toBe(0);
        expect(r.out).toContain("did not see the new run in 2 s");
        expect(r.out).not.toContain("in 60 s");
      });
      it("does not re-dispatch on a re-run (run_attempt > 1), with a notice", () => {
        const r = run({ RUN_ATTEMPT: "2", CPU_RETRY_POLL_SECONDS: "1" });
        expect(r.status).toBe(0);
        expect(r.called).toBe("");
        expect(r.out).toContain("::notice::cpu-retry");
        expect(r.out).toContain("re-run");
      });
      it("still dispatches on the first run attempt", () => {
        const r = run({ RUN_ATTEMPT: "1", CPU_RETRY_POLL_SECONDS: "1" });
        expect(r.called).toContain("cpu_attempt=2");
      });
    });
  }
});

describe("#948 regen-retry skips while regen-themes is active", () => {
  const step = stepOf("regen-retry.yml", "dispatch", /Dispatch regen-themes/);
  const run = (listScript: string) => {
    const { bin, log } = fakeGh(
      `if [ "$1 $2" = "run list" ]; then\n${listScript}\nfi\nif [ "$1 $2" = "workflow run" ]; then printf 'DISPATCH\\n' >> @LOG@; fi`,
    );
    const summary = join(bin, "summary.md");
    const r = spawnSync("bash", ["-c", String(step.run)], {
      env: {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        GH_TOKEN: "x",
        GITHUB_REPOSITORY: "o/r",
        GITHUB_STEP_SUMMARY: summary,
        THEMES: "a,b",
      },
      encoding: "utf8",
    });
    return { status: r.status, out: r.stdout, called: readFileSync(log, "utf8") };
  };
  // fake `gh run list ... -s <state> ... -q length` -> count per state
  const byState = (queued: string, inProgress: string) =>
    `for a in "$@"; do prev_s=\${s:-}; s=$a; if [ "$prev_s" = "-s" ]; then st=$a; fi; done\n` +
    `case "$st" in queued) echo ${queued};; in_progress) echo ${inProgress};; esac`;

  it("dispatches when nothing is queued or in progress", () => {
    const r = run(byState("0", "0"));
    expect(r.status).toBe(0);
    expect(r.called).toBe("DISPATCH\n");
  });
  it("skips when a run is queued", () => {
    const r = run(byState("1", "0"));
    expect(r.status).toBe(0);
    expect(r.called).toBe("");
    expect(r.out).toContain("already queued or in progress");
  });
  it("skips when a run is in progress", () => {
    const r = run(byState("0", "2"));
    expect(r.called).toBe("");
  });
  it("fail-safe: if the list fails, dispatches anyway and warns", () => {
    const r = run("exit 1");
    expect(r.status).toBe(0);
    expect(r.called).toBe("DISPATCH\n");
    expect(r.out).toContain("::warning::regen-retry (#948)");
  });
});
