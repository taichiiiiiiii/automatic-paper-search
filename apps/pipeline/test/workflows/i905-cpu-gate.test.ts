/**
 * #905 (owner decision ★D): published themes are generated only on runners
 * whose CPU runs the q8 topic-embedding model's int8 matmul with the
 * canonical kernel (`x64-vnni`, #902 / PR #903). A runner on the other side
 * (`x64-maddubs`: AVX2 / AVX-512 without VNNI) stops before generating and
 * the workflow re-dispatches itself (bounded) so it lands on another runner.
 *
 * Pins:
 *  - the `.github/actions/cpu-gate` composite's script classifies exactly like
 *    `int8KernelClass()` (the classifier the image check uses) on fake
 *    `/proc/cpuinfo` texts, and reports drift for every non-canonical class
 *    (kill switch `CPU_GATE_MODE=off` = report only);
 *  - every job that runs a theme generator (`lineage/theme/cli.ts`,
 *    `feed/themeFeedsCli.ts`) in a publishing workflow runs the gate right
 *    after checkout, before pnpm install and any generator, stops on drift,
 *    and exposes `cpu_drift`; the non-publishing ones are listed with a reason;
 *  - each such workflow has a `cpu-retry` job that re-dispatches the same
 *    file with every input forwarded and `cpu_attempt` + 1, at most 4 attempts
 *    (run against a fake `gh`);
 *  - the stop annotation carries the watchdog's CPU_DRIFT_SIGNATURE.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { int8KernelClass } from "../../src/lineage/theme/embeddingReferenceCli.js";
import {
  jobsOf,
  listWorkflowFiles,
  readWorkflow,
  withoutNewOnlyGuard,
  type YamlDoc,
} from "./helpers.js";

const root = getRepoRoot();
const ACTION = parse(
  readFileSync(join(root, ".github", "actions", "cpu-gate", "action.yml"), "utf8"),
);
const DETECT = ACTION.runs.steps[0];
const tmp = mkdtempSync(join(tmpdir(), "i905-"));

/** Publishing workflow -> the job that generates. */
const GATED: Readonly<Record<string, string>> = {
  "theme-on-demand.yml": "generate",
  "regen-themes.yml": "generate",
  "theme-feeds.yml": "feeds",
};
/** Run a generator but publish nothing (reason). */
const NOT_PUBLISHING: Readonly<Record<string, string>> = {
  "snapshot-capture.yml":
    "offline capture for the Container parity check; uploads to private R2 only",
  "pacer-measure.yml": "throwaway no-publish Pacer measurement (#755)",
};
const GENERATOR = /lineage\/theme\/(cli|feed\/themeFeedsCli)\.ts/;

const flags = (extra: string) =>
  `fpu vme de pse tsc msr pae mce cx8 apic sep mtrr sse sse2 ht syscall nx lm ${extra}`;
const cpuinfo = (model: string, f: string) =>
  `processor\t: 0\nvendor_id\t: x\nmodel name\t: ${model}\nflags\t\t: ${f}\n\nprocessor\t: 1\nmodel name\t: ${model}\nflags\t\t: ${f}\n`;

/** Measured classes (#903, run 51377072864) plus edge shapes. */
const CASES: ReadonlyArray<{ name: string; text: string | null; arch: string }> = [
  {
    name: "Xeon 8370C (avx512_vnni)",
    text: cpuinfo(
      "Intel(R) Xeon(R) Platinum 8370C CPU @ 2.80GHz",
      flags("avx2 avx512f avx512_vnni"),
    ),
    arch: "x86_64",
  },
  {
    name: "Xeon 6975P-C (amx_int8)",
    text: cpuinfo("INTEL(R) XEON(R) PLATINUM 6975P-C", flags("avx2 avx512f amx_bf16 amx_int8")),
    arch: "x86_64",
  },
  { name: "avx_vnni only", text: cpuinfo("Some Core", flags("avx2 avx_vnni")), arch: "x86_64" },
  {
    name: "EPYC 7763 (avx2, no VNNI)",
    text: cpuinfo("AMD EPYC 7763 64-Core Processor", flags("avx avx2 fma")),
    arch: "x86_64",
  },
  {
    name: "EPYC 9V74 with VNNI masked (avx512f, no vnni)",
    text: cpuinfo("AMD EPYC 9V74 80-Core Processor", flags("avx2 avx512f avx512bw")),
    arch: "x86_64",
  },
  { name: "no avx2", text: cpuinfo("Old", flags("sse4_2 avx")), arch: "x86_64" },
  { name: "no flags line", text: "processor\t: 0\nmodel name\t: X\n", arch: "x86_64" },
  { name: "a near-miss flag name", text: cpuinfo("X", flags("avx2 avx512_vnnix")), arch: "x86_64" },
  {
    name: "arm64 (Mac / Graviton)",
    text: "processor\t: 0\nFeatures\t: fp asimd\n",
    arch: "aarch64",
  },
];

function runGate(text: string | null, arch: string, mode?: string) {
  const info = join(tmp, `cpuinfo-${Math.random().toString(36).slice(2)}`);
  if (text !== null) writeFileSync(info, text);
  const out = join(tmp, `out-${Math.random().toString(36).slice(2)}`);
  writeFileSync(out, "");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    CPU_GATE_CPUINFO: info,
    CPU_GATE_ARCH: arch,
    GITHUB_OUTPUT: out,
  };
  if (mode !== undefined) env.CPU_GATE_MODE = mode;
  const r = spawnSync("bash", ["-c", DETECT.run], { env, encoding: "utf8" });
  const outputs = Object.fromEntries(
    readFileSync(out, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  return { status: r.status, stdout: r.stdout, outputs };
}

describe("#905: the cpu-gate action's shape", () => {
  it("is a composite with one bash step whose outputs are the action's, mode via env only", () => {
    expect(ACTION.runs.using).toBe("composite");
    expect(ACTION.runs.steps).toHaveLength(1);
    expect(DETECT).toMatchObject({ id: "detect", shell: "bash" });
    expect(DETECT.env).toEqual({ CPU_GATE_MODE: "${{ inputs.mode }}" });
    expect(DETECT.run).not.toContain("${{");
    for (const k of ["kernel", "cpu", "drift"])
      expect(ACTION.outputs[k].value).toBe(`\${{ steps.detect.outputs.${k} }}`);
  });
});

describe("#905: cpu-gate classifies like int8KernelClass", () => {
  for (const c of CASES) {
    it(c.name, () => {
      const expected = int8KernelClass(c.text, c.arch === "x86_64" ? "x64" : "arm64") ?? "unknown";
      const r = runGate(c.text, c.arch);
      expect(r.status).toBe(0);
      expect(r.outputs.kernel).toBe(expected);
      expect(r.outputs.drift).toBe(expected === "x64-vnni" ? "false" : "true");
    });
  }

  it("measured runners land on the expected side (VNNI/AMX canonical, EPYC 7763 and masked 9V74 drift)", () => {
    const side = (i: number) => runGate(CASES[i]!.text, CASES[i]!.arch).outputs;
    expect([0, 1, 2].map((i) => side(i).kernel)).toEqual(["x64-vnni", "x64-vnni", "x64-vnni"]);
    expect([3, 4].map((i) => side(i).kernel)).toEqual(["x64-maddubs", "x64-maddubs"]);
    expect(side(3).cpu).toBe("AMD EPYC 7763 64-Core Processor");
  });

  it("a missing /proc/cpuinfo is not the canonical side", () => {
    const r = runGate(null, "x86_64");
    expect(r.outputs).toMatchObject({ kernel: "unknown", drift: "true" });
  });

  it("CPU_GATE_MODE=off reports only (never drift), with a warning", () => {
    const r = runGate(CASES[3]!.text, "x86_64", "off");
    expect(r.outputs).toMatchObject({ kernel: "x64-maddubs", drift: "false" });
    expect(r.stdout).toContain("::warning::");
  });

  it("an unknown CPU_GATE_MODE value fails safe (enforce) and an empty one is enforce", () => {
    expect(runGate(CASES[3]!.text, "x86_64", "maybe").outputs.drift).toBe("true");
    expect(runGate(CASES[3]!.text, "x86_64", "").outputs.drift).toBe("true");
    expect(runGate(CASES[0]!.text, "x86_64", "").outputs.drift).toBe("false");
  });
});

function steps(job: YamlDoc): YamlDoc[] {
  return Array.isArray(job?.steps) ? job.steps : [];
}
function jobOf(file: string, id: string): YamlDoc {
  const j = jobsOf(readWorkflow(file)).find(([k]) => k === id);
  expect(j, `${file} has job ${id}`).toBeTruthy();
  return j![1];
}
function inputsOf(file: string): Record<string, YamlDoc> {
  const doc = readWorkflow(file);
  const on = doc.on ?? doc[true as unknown as string];
  return on.workflow_dispatch.inputs ?? {};
}

const checks = readFileSync(join(root, "apps/api/src/watchdog/checks.ts"), "utf-8");
const SIGNATURE = checks.match(/export const CPU_DRIFT_SIGNATURE = "([^"]+)";/)?.[1];

describe("#905: every generator job in a publishing workflow is gated", () => {
  it("covers exactly the workflows that run a theme generator", () => {
    const running = listWorkflowFiles().filter((f) =>
      jobsOf(readWorkflow(f)).some(([, job]) =>
        steps(job).some((s) => typeof s.run === "string" && GENERATOR.test(s.run)),
      ),
    );
    expect(running.sort()).toEqual([...Object.keys(GATED), ...Object.keys(NOT_PUBLISHING)].sort());
    // collect-weekly / conference-* build conference lineages without the
    // topic embedding, so they need no gate.
    for (const f of running) expect(f).not.toMatch(/^(collect|conference)-/);
  });

  for (const [file, id] of Object.entries(GATED)) {
    describe(file, () => {
      const job = jobOf(file, id);
      const s = steps(job);
      const at = (pred: (x: YamlDoc) => boolean) => s.findIndex(pred);
      const gate = at((x) => x.id === "cpu_gate");
      const checkout = at(
        (x) => typeof x.uses === "string" && x.uses.startsWith("actions/checkout@"),
      );
      const setup = at((x) => typeof x.uses === "string" && x.uses.includes("setup-pnpm"));
      const firstGenerator = at((x) => typeof x.run === "string" && GENERATOR.test(x.run));

      it("runs the gate right after checkout, before pnpm install and any generator", () => {
        expect(gate).toBeGreaterThan(-1);
        expect(s[gate].uses).toBe("./.github/actions/cpu-gate");
        expect(s[gate].with).toEqual({ mode: "${{ vars.CPU_GATE_MODE }}" });
        // #1108: on demand, only the new_only stop is between them.
        const between = s.slice(checkout + 1, gate).map((x) => x.id);
        expect(between).toEqual(file === "theme-on-demand.yml" ? ["new_only"] : []);
        expect(gate).toBeLessThan(setup);
        expect(gate).toBeLessThan(firstGenerator);
      });

      it("stops the job on drift with the watchdog's signature", () => {
        const stop = s[gate + 1];
        expect(withoutNewOnlyGuard(stop.if)).toBe("steps.cpu_gate.outputs.drift == 'true'");
        expect(SIGNATURE).toBe("cpu-drift-side (#905)");
        expect(stop.run).toContain(`::error title=CPU drift side (#905)::${SIGNATURE}`);
        expect(stop.run).toMatch(/\bexit 1\s*$/);
        // inputs reach the shell only through env
        expect(stop.run).not.toContain("${{");
      });

      it("exposes cpu_drift and declares the cpu_attempt input (default 1)", () => {
        expect(job.outputs?.cpu_drift).toBe("${{ steps.cpu_gate.outputs.drift }}");
        expect(inputsOf(file).cpu_attempt).toMatchObject({
          required: false,
          default: "1",
          type: "string",
        });
      });

      it("has a cpu-retry job that runs only after a drift stop, with actions: write only", () => {
        const retry = jobOf(file, "cpu-retry");
        expect(retry.needs).toBe(id);
        expect(retry.if).toBe(
          `always() && needs.${id}.result == 'failure' && needs.${id}.outputs.cpu_drift == 'true'`,
        );
        expect(retry.permissions).toEqual({ actions: "write" });
        expect(steps(retry)).toHaveLength(1);
        expect(steps(retry)[0].run).not.toContain("${{");
      });

      it("re-dispatches the same workflow with every input and cpu_attempt + 1, at most 4 attempts (fake gh)", () => {
        const step = steps(jobOf(file, "cpu-retry"))[0];
        const bin = mkdtempSync(join(tmp, "bin-"));
        const log = join(bin, "gh.log");
        writeFileSync(
          join(bin, "gh"),
          `#!/usr/bin/env bash
if [ "$1 $2" = "run list" ]; then
  printf '%s\\n' "$@" > "${log}.list"
  [ -n "\${FAKE_RUN_LIST:-}" ] && printf '%s' "$FAKE_RUN_LIST"
  exit 0
fi
printf '%s\\n' "$@" > "${log}"
`,
        );
        chmodSync(join(bin, "gh"), 0o755);
        const inputs = Object.keys(inputsOf(file));
        const run = (attempt: string, extraEnv: Record<string, string> = {}) => {
          writeFileSync(log, "");
          const env: Record<string, string> = {
            PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            GH_TOKEN: "x",
            GH_REPO_FULL: "o/r",
            REF_NAME: "develop",
            ATTEMPT: attempt,
            GITHUB_RUN_ID: "100",
            CPU_RETRY_POLL_SECONDS: "1",
            CPU_RETRY_POLL_INTERVAL: "0",
            FAKE_RUN_LIST: JSON.stringify([
              { databaseId: 101, displayTitle: "t", createdAt: "2026-01-01T00:00:00Z" },
              { databaseId: 100, displayTitle: "t", createdAt: "2026-01-01T00:00:00Z" },
            ]),
            ...extraEnv,
          };
          for (const [k, v] of Object.entries(step.env as Record<string, string>)) {
            if (!(k in env) && !String(v).includes("${{")) env[k] = String(v);
            const m = /^\$\{\{ inputs\.([a-z_]+) \}\}$/.exec(String(v));
            if (m && m[1] !== "cpu_attempt") env[k] = `v-${m[1]}`;
          }
          const r = spawnSync("bash", ["-c", step.run], { env, encoding: "utf8" });
          return { status: r.status, out: r.stdout, args: readFileSync(log, "utf8").split("\n") };
        };
        const first = run("1");
        expect(first.status).toBe(0);
        expect(first.args.slice(0, 2)).toEqual(["workflow", "run"]);
        expect(first.args[2]).toBe(file);
        expect(first.args).toContain("--ref");
        expect(first.args[first.args.indexOf("--ref") + 1]).toBe("develop");
        const passed = first.args.filter((_, i) => first.args[i - 1] === "-f");
        expect(passed.map((p) => p.slice(0, p.indexOf("="))).sort()).toEqual([...inputs].sort());
        expect(passed).toContain("cpu_attempt=2");
        for (const name of inputs.filter((n) => n !== "cpu_attempt"))
          expect(passed).toContain(`${name}=v-${name}`);
        expect(run("").args).toContain("cpu_attempt=2");
        expect(run("3").args).toContain("cpu_attempt=4");
        const last = run("4");
        expect(last.status).toBe(1);
        expect(last.args).toEqual([""]);
        expect(last.out).toContain("giving up");
        expect(run("x;echo").status).toBe(1);
        // C3: it polls `gh run list` for a newer run with the same title
        expect(first.out).not.toContain("::warning::");
        const listArgs = readFileSync(`${log}.list`, "utf8").split("\n");
        expect(listArgs.slice(0, 2)).toEqual(["run", "list"]);
        expect(listArgs[listArgs.indexOf("-w") + 1]).toBe(file);
        expect(listArgs[listArgs.indexOf("-e") + 1]).toBe("workflow_dispatch");
        expect(listArgs).toContain("displayTitle,databaseId,createdAt");
        expect(listArgs[listArgs.indexOf("-L") + 1]).toBe("20");
        // never seen (only older runs / another title): warn, but still succeed
        const lost = run("1", {
          FAKE_RUN_LIST: JSON.stringify([
            { databaseId: 99, displayTitle: "t", createdAt: "x" },
            { databaseId: 100, displayTitle: "t", createdAt: "x" },
            { databaseId: 102, displayTitle: "other", createdAt: "x" },
          ]),
        });
        expect(lost.status).toBe(0);
        expect(lost.out).toContain("::warning::cpu-retry (#905)");
        expect(run("1", { FAKE_RUN_LIST: "" }).out).toContain("::warning::");
      });
    });
  }

  it("C1: every always()-conditioned cache save in a gated job skips a drift stop", () => {
    // A drift stop leaves a stripped checkout behind (no pnpm install, no
    // fetch); saving the upstream-fetch cache from it would publish that
    // as the newest cache.
    let saves = 0;
    for (const [file, id] of Object.entries(GATED)) {
      for (const s of steps(jobOf(file, id))) {
        const uses = typeof s.uses === "string" ? s.uses : "";
        const cond = typeof s.if === "string" ? s.if : "";
        const alwaysStep = /\balways\(\)/.test(cond);
        if (uses.startsWith("actions/cache/save@") && alwaysStep) {
          saves++;
          expect(cond, `${file}: ${s.name}`).toContain("steps.cpu_gate.outputs.drift != 'true'");
        }
        // the fingerprint step feeding the save is guarded the same way
        if (alwaysStep && s.id === "cache_after")
          expect(cond, `${file}: ${s.id}`).toContain("steps.cpu_gate.outputs.drift != 'true'");
        // a combined actions/cache saves in its post step only on success,
        // which a drift stop is not; it must never be made always().
        if (uses.startsWith("actions/cache@")) expect(alwaysStep, `${file}: ${s.name}`).toBe(false);
      }
    }
    expect(saves).toBeGreaterThanOrEqual(2);
    const tod = steps(jobOf("theme-on-demand.yml", "generate")).find(
      (x) => x.name === "Save upstream fetch cache",
    );
    expect(withoutNewOnlyGuard(tod?.if)).toBe(
      "always() && steps.cpu_gate.outputs.drift != 'true' && steps.rerun_guard.outcome == 'success' && (steps.cache_after.outputs.fetch == '' || steps.cache_after.outputs.fetch != steps.cache_before.outputs.fetch)",
    );
    const regen = steps(jobOf("regen-themes.yml", "generate")).find(
      (x) => x.name === "Save upstream fetch cache",
    );
    expect(regen?.if).toBe(
      "always() && steps.cpu_gate.outputs.drift != 'true' && steps.rerun_guard.outcome == 'success'",
    );
  });

  it("C2: the regen-themes concurrency group queues (queue: max), so a cpu-retry dispatch is not displaced", () => {
    for (const f of ["regen-themes.yml", "regen-retry.yml"])
      expect(readWorkflow(f).concurrency, f).toEqual({
        group: "regen-themes",
        "cancel-in-progress": false,
        queue: "max",
      });
    expect(readWorkflow("theme-feeds.yml").concurrency).toEqual({
      group: "theme-feeds",
      "cancel-in-progress": false,
      queue: "max",
    });
  });
});
