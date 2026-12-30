/**
 * #957: "Re-run failed jobs" on a run whose cpu-retry already re-dispatched
 * the workflow must not generate the same themes next to the newer run.
 *  - `.github/actions/cpu-rerun-guard` runs in every CPU-gated generator job,
 *    after the CPU gate and before anything is restored or fetched. It fails
 *    the job when an earlier attempt's cpu-retry succeeded, passes when none
 *    did, and fails when the earlier attempts cannot be read;
 *  - after a stop no always() / failure() step of the job runs (they would
 *    save an unrestored state), and no later job treats it as generated;
 *  - guard and cpu-retry count over every page of the job list.
 * The scripts run against a fake `gh` that applies the real `--jq` filter with
 * jq to fake API pages.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  jobsOf,
  listWorkflowFiles,
  readWorkflow,
  withoutNewOnlyGuard,
  type YamlDoc,
} from "./helpers.js";

const root = getRepoRoot();
const ACTION = parse(
  readFileSync(join(root, ".github", "actions", "cpu-rerun-guard", "action.yml"), "utf8"),
) as YamlDoc;
const GUARD = (ACTION.runs as YamlDoc).steps[0] as YamlDoc;
const GUARD_USES = "./.github/actions/cpu-rerun-guard";
const tmp = mkdtempSync(join(tmpdir(), "i957-"));

const GATED: Readonly<Record<string, string>> = {
  "theme-on-demand.yml": "generate",
  "regen-themes.yml": "generate",
  "theme-feeds.yml": "feeds",
};

interface Job {
  name: string;
  conclusion: string | null;
}
const job = (name: string, conclusion: string | null): Job => ({ name, conclusion });
const filler = (n: number): Job[] =>
  Array.from({ length: n }, (_, i) => job(`other-${i}`, "success"));
const DRIFT_STOP = [job("generate", "failure"), job("cpu-retry", "success")];

/** attempt number -> pages of jobs; "error" = the API call fails; "garbage" = no JSON. */
type Attempts = Record<number, Job[][] | "error" | "garbage">;

/** Runs a step script with a fake gh; `dispatched` holds `gh workflow run` args. */
function runScript(script: string, attempts: Attempts, env: Record<string, string>) {
  const dir = mkdtempSync(join(tmp, "case-"));
  for (const [a, pages] of Object.entries(attempts)) {
    const d = join(dir, `attempt-${a}`);
    mkdirSync(d);
    if (pages === "error") writeFileSync(join(d, "error"), "");
    else if (pages === "garbage") writeFileSync(join(d, "page-000.json"), "<html>oops</html>");
    else
      pages.forEach((jobs, i) => {
        writeFileSync(
          join(d, `page-${String(i).padStart(3, "0")}.json`),
          JSON.stringify({ total_count: pages.flat().length, jobs }),
        );
      });
  }
  writeFileSync(join(dir, "dispatch.log"), "");
  writeFileSync(join(dir, "api.log"), "");
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env bash
if [ "$1 $2" = "run list" ]; then exit 0; fi
if [ "$1 $2" = "workflow run" ]; then printf '%s\\n' "$*" >> "${dir}/dispatch.log"; exit 0; fi
[ "$1" = "api" ] || exit 9
echo "$2" >> "${dir}/api.log"
a="$2"; a="\${a#*/attempts/}"; a="\${a%%/*}"
paginate=0; filter=.; prev=
for x in "$@"; do
  [ "$x" = "--paginate" ] && paginate=1
  [ "$prev" = "--jq" ] && filter="$x"
  prev="$x"
done
[ -d "${dir}/attempt-$a" ] && [ ! -e "${dir}/attempt-$a/error" ] || { echo "HTTP 502" >&2; exit 1; }
for p in "${dir}/attempt-$a"/page-*.json; do
  jq -r "$filter" "$p" || exit 1
  [ "$paginate" = 1 ] || break
done
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const r = spawnSync("bash", ["-c", script], {
    env: {
      PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      GH_TOKEN: "x",
      GH_REPO_FULL: "o/r",
      GITHUB_RUN_ID: "100",
      ...env,
    },
    encoding: "utf8",
  });
  return {
    status: r.status,
    out: r.stdout,
    dispatched: readFileSync(join(dir, "dispatch.log"), "utf8"),
    api: readFileSync(join(dir, "api.log"), "utf8").split("\n").filter(Boolean),
  };
}

const guard = (runAttempt: string, attempts: Attempts = {}) =>
  runScript(String(GUARD.run), attempts, { RUN_ATTEMPT: runAttempt });

describe("#957 cpu-rerun-guard", () => {
  it("is one bash step; context values reach the script through env only", () => {
    expect((ACTION.runs as YamlDoc).using).toBe("composite");
    expect((ACTION.runs as YamlDoc).steps).toHaveLength(1);
    expect(GUARD.shell).toBe("bash");
    expect(GUARD.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      GH_REPO_FULL: "${{ github.repository }}",
      RUN_ATTEMPT: "${{ github.run_attempt }}",
    });
    expect(GUARD.run).not.toContain("${{");
    expect(GUARD["continue-on-error"]).toBeUndefined();
  });

  it("first attempt: passes without any API call", () => {
    const r = guard("1");
    expect(r.status).toBe(0);
    expect(r.api).toEqual([]);
  });

  it("re-run after a successful cpu-retry: fails (nothing is generated)", () => {
    const r = guard("2", { 1: [DRIFT_STOP] });
    expect(r.status).toBe(1);
    expect(r.out).toContain("::error title=Already re-dispatched (#957)::");
  });

  it("re-run when no earlier cpu-retry succeeded: passes", () => {
    for (const c of ["skipped", "failure", "cancelled", null]) {
      const r = guard("2", { 1: [[job("generate", "failure"), job("cpu-retry", c)]] });
      expect(r.status, String(c)).toBe(0);
      expect(r.api).toHaveLength(1);
    }
    // another job's success, or a similar name, is not a re-dispatch
    expect(
      guard("2", { 1: [[job("generate", "success"), job("not-cpu-retry", "success")]] }).status,
    ).toBe(0);
  });

  it("attempt 3 looks at attempts 1 and 2", () => {
    const failed = [job("generate", "failure"), job("cpu-retry", "skipped")];
    expect(guard("3", { 1: [DRIFT_STOP], 2: [failed] }).status).toBe(1);
    expect(guard("3", { 1: [failed], 2: [DRIFT_STOP] }).status).toBe(1);
    const none = guard("3", { 1: [failed], 2: [failed] });
    expect(none.status).toBe(0);
    expect(none.api).toHaveLength(2);
  });

  it("unreadable history or run attempt: fails loudly", () => {
    for (const bad of ["error", "garbage", []] as const) {
      const r = guard("2", { 1: bad as Attempts[number] });
      expect(r.status, JSON.stringify(bad)).toBe(1);
      expect(r.out).toContain("::error::cpu-rerun-guard (#957): cannot read the jobs of attempt 1");
    }
    for (const bad of ["", "x", "0"]) {
      const r = guard(bad);
      expect(r.status, bad).toBe(1);
      expect(r.out).toContain("::error::");
    }
  });

  it("counts over every page (31+ jobs, cpu-retry on any page)", () => {
    const [stop, retry] = DRIFT_STOP as [Job, Job];
    expect(guard("2", { 1: [[...filler(40), stop, retry]] }).status).toBe(1);
    expect(guard("2", { 1: [[retry, ...filler(99)], [stop]] }).status).toBe(1);
    expect(guard("2", { 1: [filler(100), filler(100), [stop, retry]] }).status).toBe(1);
    expect(guard("2", { 1: [filler(100), filler(100), [stop]] }).status).toBe(0);
  });

  it("its messages do not carry the watchdog's expected-stop signatures", () => {
    const checks = readFileSync(join(root, "apps/api/src/watchdog/checks.ts"), "utf8");
    for (const name of ["CPU_DRIFT_SIGNATURE", "PUBLISH_GUARD_REFUSAL_SIGNATURE"]) {
      const sig = new RegExp(`export const ${name} = "([^"]+)";`).exec(checks)?.[1];
      expect(sig, name).toBeTruthy();
      expect(GUARD.run).not.toContain(sig);
    }
  });
});

/** Does a step's `if:` let it run after an earlier step failed? */
const runsAfterFailure = (s: YamlDoc) => /always\(\)|failure\(\)|cancelled\(\)/.test(String(s.if));

describe("#957 the guard in every CPU-gated workflow", () => {
  it("is used exactly where the CPU gate is", () => {
    const using = (uses: string) =>
      listWorkflowFiles()
        .flatMap((f) =>
          jobsOf(readWorkflow(f))
            .filter(([, j]) => ((j.steps ?? []) as YamlDoc[]).some((s) => s.uses === uses))
            .map(([id]) => `${f}/${id}`),
        )
        .sort();
    const expected = Object.entries(GATED).map(([f, id]) => `${f}/${id}`);
    expect(using(GUARD_USES)).toEqual(expected.sort());
    expect(using("./.github/actions/cpu-gate")).toEqual(expected);
  });

  for (const [file, id] of Object.entries(GATED)) {
    describe(file, () => {
      const jobs = Object.fromEntries(jobsOf(readWorkflow(file)));
      const gen = jobs[id] as YamlDoc;
      const steps = gen.steps as YamlDoc[];
      const at = steps.findIndex((s) => s.uses === GUARD_USES);

      it("runs unconditionally right after the drift stop, before setup and any restore", () => {
        const s = steps[at]!;
        expect(s.id).toBe("rerun_guard");
        expect(withoutNewOnlyGuard(s.if)).toBeUndefined();
        expect(s["continue-on-error"]).toBeUndefined();
        expect(withoutNewOnlyGuard(steps[at - 1]!.if)).toBe(
          "steps.cpu_gate.outputs.drift == 'true'",
        );
        expect(String(steps[at + 1]!.uses)).toContain("setup-pnpm");
        const before = steps.slice(0, at).map((x) => String(x.uses ?? x.run));
        expect(before.join("\n")).not.toMatch(/actions\/cache|pnpm exec/);
        expect((gen.permissions as Record<string, string>).actions).toBe("read");
      });

      it("no step after it runs when the guard stopped the job", () => {
        for (const s of steps.slice(at + 1)) {
          if (!runsAfterFailure(s)) continue;
          // conjunction only: an `||` outside parentheses could bypass it
          const top = String(s.if).replace(/\([^()]*\)/g, "");
          expect(top, String(s.name)).toContain("&& steps.rerun_guard.outcome == 'success'");
          expect(top, String(s.name)).not.toContain("||");
        }
      });

      it("a stopped job is never treated as generated by the later jobs", () => {
        for (const [name, j] of Object.entries(jobs) as Array<[string, YamlDoc]>) {
          const needs = ([] as string[]).concat((j.needs as string | string[]) ?? []);
          if (!needs.includes(id) || !/always\(\)|failure\(\)|cancelled\(\)/.test(String(j.if))) {
            continue; // implicit success(): skipped after the stop
          }
          if (name === "cpu-retry") {
            // the stop leaves cpu_drift != 'true' (or the drift stop came first)
            expect(j.if).toContain(`needs.${id}.outputs.cpu_drift == 'true'`);
          } else {
            expect(name).toBe("verdict");
            const run = String((j.steps as YamlDoc[])[0]!.run);
            const r = spawnSync("bash", ["-c", run], {
              env: {
                PATH: process.env.PATH ?? "/usr/bin:/bin",
                GENERATE_RESULT: "failure",
                PROMOTE_RESULT: "skipped",
              },
              encoding: "utf8",
            });
            expect(r.status).toBe(1);
          }
        }
      });

      describe("cpu-retry reads every page too", () => {
        const step = ((jobs["cpu-retry"] as YamlDoc).steps as YamlDoc[])[0]!;
        const env: Record<string, string> = {
          REF_NAME: "develop",
          ATTEMPT: "1",
          MAX_ATTEMPTS: "4",
          RUN_ATTEMPT: "2",
          CPU_RETRY_POLL_SECONDS: "0",
          CPU_RETRY_POLL_INTERVAL: "0",
        };
        for (const [k, v] of Object.entries(step.env as Record<string, string>)) {
          const m = /^\$\{\{ inputs\.([a-z_]+) \}\}$/.exec(String(v));
          if (m && !(k in env)) env[k] = `v-${m[1]}`;
        }
        const retry = (attempts: Attempts) => runScript(String(step.run), attempts, env);

        it("an earlier re-dispatch on a later page: no second dispatch", () => {
          const r = retry({ 1: [filler(100), DRIFT_STOP] });
          expect(r.status).toBe(0);
          expect(r.dispatched).toBe("");
          expect(r.out).toContain("::notice::cpu-retry (#948)");
        });
        it("several pages without one: dispatches", () => {
          const r = retry({ 1: [filler(100), [job("cpu-retry", "skipped")]] });
          expect(r.status).toBe(0);
          expect(r.dispatched).toContain("cpu_attempt=2");
        });
        it("unreadable: fails without dispatching", () => {
          const r = retry({ 1: "error" });
          expect(r.status).toBe(1);
          expect(r.dispatched).toBe("");
        });
      });

      it("guard and cpu-retry use the same job query", () => {
        const query = (s: unknown) => /gh api "[^"]+" --paginate --jq '[^']+'/.exec(String(s))?.[0];
        const step = ((jobs["cpu-retry"] as YamlDoc).steps as YamlDoc[])[0]!;
        expect(query(GUARD.run)).toBeTruthy();
        expect(query(step.run)).toBe(query(GUARD.run));
        expect(query(GUARD.run)).toContain("per_page=100");
      });
    });
  }
});
