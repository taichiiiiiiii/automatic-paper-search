/**
 * #964 (design 57 §5.6, stage 3 PR8e-3b): the ingest-shadow job of the
 * three GitHub writers. It must never touch the publish path:
 *
 *  - off unless the repo variable PAPERPILOT_INGEST_SHADOW is exactly `on`
 *    (the job's `if` is evaluated here with the variable unset / off / on);
 *  - nothing needs it (directly or through another job), no other job
 *    mentions it, and its failure is `continue-on-error` (job and step);
 *  - least privilege: `contents: read` only, no `secrets: inherit`, no
 *    reusable workflow, a read-only checkout of the pushed commit without
 *    persisted credentials, bounded time;
 *  - the ingest token is referenced exactly once per file, as the env of the
 *    posting step (never in a script, never in argv).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CANCELLABLE_CALLERS, jobsRejection } from "../../src/release/github/rollbackCancel.js";
import { readWorkflow, readWorkflowRawText, type YamlDoc } from "./helpers.js";

const WRITERS: ReadonlyArray<{ file: string; source: string; needs: string; variable: string }> = [
  {
    file: "regen-themes.yml",
    source: "regen-themes",
    needs: "promote",
    variable: "PAPERPILOT_INGEST_SHADOW",
  },
  {
    file: "theme-feeds.yml",
    source: "theme-feeds",
    needs: "feeds",
    variable: "PAPERPILOT_INGEST_SHADOW",
  },
  {
    file: "collect-weekly.yml",
    source: "collect-weekly",
    needs: "promote",
    variable: "PAPERPILOT_INGEST_SHADOW",
  },
  // #992: the promote commits P (theme-on-demand, conference promotes), behind their own variable.
  {
    file: "theme-on-demand.yml",
    source: "theme-on-demand",
    needs: "promote",
    variable: "PAPERPILOT_REPLAY_SHADOW",
  },
  {
    file: "conference-on-demand.yml",
    source: "conference-on-demand",
    needs: "promote",
    variable: "PAPERPILOT_REPLAY_SHADOW",
  },
  {
    file: "conference-lineage-regen.yml",
    source: "conference-lineage-regen",
    needs: "promote",
    variable: "PAPERPILOT_REPLAY_SHADOW",
  },
];
const JOB = "ingest-shadow";
const releaseJob = { name: "release / fast-publish", status: "pending" };

/**
 * A tiny evaluator for the only `if` form the job may have:
 * `<ref> == '<lit>' && <ref> == '<lit>' ...` (an unknown form throws, so a
 * changed condition cannot pass by accident).
 */
function evalIf(expr: string, ctx: Record<string, string | undefined>): boolean {
  return expr.split("&&").every((part) => {
    const m = /^\s*([a-zA-Z0-9_.-]+)\s*==\s*'([^']*)'\s*$/.exec(part);
    if (!m) throw new Error(`unexpected if form: ${part}`);
    return (ctx[m[1]!] ?? "") === m[2];
  });
}

function jobs(file: string): Record<string, YamlDoc> {
  return readWorkflow(file).jobs as Record<string, YamlDoc>;
}

const needsOf = (j: YamlDoc): string[] =>
  j.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs];

describe("#964 the ingest-shadow job (observe-only, default off)", () => {
  for (const { file, source, needs, variable } of WRITERS) {
    describe(file, () => {
      const all = jobs(file);
      const job = all[JOB];

      it("exists, needs only the job that pushed, and is skipped unless the variable is exactly 'on'", () => {
        expect(job, `${file} has no ${JOB} job`).toBeDefined();
        expect(needsOf(job)).toEqual([needs]);
        const cond = String(job.if);
        expect(cond.startsWith(`vars.${variable} == 'on' &&`)).toBe(true);
        const changed = `needs.${needs}.outputs.changed`;
        const other =
          variable === "PAPERPILOT_INGEST_SHADOW"
            ? "PAPERPILOT_REPLAY_SHADOW"
            : "PAPERPILOT_INGEST_SHADOW";
        for (const v of [undefined, "", "off", "ON", "true", "1"]) {
          expect(
            evalIf(cond, { [`vars.${variable}`]: v, [`vars.${other}`]: "on", [changed]: "true" }),
            v,
          ).toBe(false);
        }
        expect(evalIf(cond, { [`vars.${variable}`]: "on", [changed]: "true" })).toBe(true);
        expect(evalIf(cond, { [`vars.${variable}`]: "on", [changed]: "false" })).toBe(false);
      });

      it("the publish path does not depend on it: no job needs it, no other job mentions the ingest names", () => {
        const dependsOn = (name: string, seen = new Set<string>()): boolean => {
          if (seen.has(name)) return false;
          seen.add(name);
          return needsOf(all[name]).some((n) => n === JOB || dependsOn(n, seen));
        };
        for (const name of Object.keys(all)) {
          if (name === JOB) continue;
          expect(dependsOn(name), `${name} depends on ${JOB}`).toBe(false);
          expect(JSON.stringify(all[name])).not.toMatch(
            /PAPERPILOT_INGEST|ingest-shadow|ingestShadow/,
          );
        }
      });

      it("least privilege and bounded: contents: read, continue-on-error, timeouts, no inherit, read-only checkout", () => {
        expect(job.permissions).toEqual({ contents: "read" });
        expect(job["continue-on-error"]).toBe(true);
        expect(job["timeout-minutes"]).toBeGreaterThan(0);
        expect(job["timeout-minutes"]).toBeLessThanOrEqual(15);
        expect(job.uses).toBeUndefined();
        expect(job.secrets).toBeUndefined();
        const steps = job.steps as YamlDoc[];
        const checkout = steps.find((s) => String(s.uses).startsWith("actions/checkout@"));
        expect(checkout.with).toEqual({
          ref: `\${{ needs.${needs}.outputs.source_sha }}`,
          "persist-credentials": false,
        });
        // #966: a hung setup-pnpm download must not hold the job for the default 6 hours.
        const setup = steps.find((s) => String(s.uses).endsWith("/setup-pnpm"));
        expect(setup?.["timeout-minutes"]).toBe(8);
        const post = steps.find((s) => /Post the ingest shadow/.test(String(s.name)));
        expect(post["continue-on-error"]).toBe(true);
        expect(post["timeout-minutes"]).toBeLessThanOrEqual(5);
        expect(post.env).toEqual({
          PAPERPILOT_INGEST_TOKEN: "${{ secrets.PAPERPILOT_INGEST_TOKEN }}",
          INGEST_COMMIT: `\${{ needs.${needs}.outputs.source_sha }}`,
        });
        // No expression inside any script; no push, no gh, no curl with the token.
        for (const s of steps) {
          if (typeof s.run !== "string") continue;
          expect(s.run).not.toContain("${{");
          expect(s.run).not.toMatch(/git push|gh |curl /);
        }
        expect(String(post.run)).toContain(`--source ${source}`);
      });

      it("the ingest token appears exactly once in the file: the posting step's env", () => {
        const raw = readWorkflowRawText(file);
        expect(raw.match(/secrets\.PAPERPILOT_INGEST_TOKEN/g)).toHaveLength(1);
      });

      it("the posting script: refuses a non-sha commit, passes the token by env only", () => {
        const tmp = mkdtempSync(join(tmpdir(), "i964-"));
        const log = join(tmp, "pnpm.log");
        writeFileSync(log, "");
        writeFileSync(
          join(tmp, "pnpm"),
          `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\nprintf 'env:%s\\n' "\${PAPERPILOT_INGEST_TOKEN:+set}" >> "${log}"\n`,
        );
        chmodSync(join(tmp, "pnpm"), 0o755);
        const post = (job.steps as YamlDoc[]).find((s) =>
          /Post the ingest shadow/.test(String(s.name)),
        );
        const run = (commit: string) =>
          spawnSync("bash", ["-c", String(post.run)], {
            env: {
              PATH: `${tmp}:${process.env.PATH}`,
              PAPERPILOT_INGEST_TOKEN: "tok-0123456789abcdef",
              INGEST_COMMIT: commit,
            },
            encoding: "utf8",
          });
        const bad = run("main; echo x");
        expect(bad.status).toBe(1);
        expect(readFileSync(log, "utf8")).toBe("");
        const sha = "a".repeat(40);
        const good = run(sha);
        expect(good.status).toBe(0);
        const lines = readFileSync(log, "utf8");
        expect(lines).toContain(
          `exec tsx apps/pipeline/src/release/ingestShadowCli.ts --source ${source} --commit ${sha}`,
        );
        expect(lines).toContain("env:set");
        expect(lines).not.toContain("tok-0123456789abcdef");
      });
    });
  }

  it("#966: rollbackCancel treats ingest-shadow as a side job (any status) for exactly these writers", () => {
    // theme-on-demand is never a cancel target (a visitor's request, rollbackCancel.ts).
    expect(CANCELLABLE_CALLERS.some((x) => x.file === "theme-on-demand.yml")).toBe(false);
    for (const { file } of WRITERS) {
      if (file === "theme-on-demand.yml") continue;
      const c = CANCELLABLE_CALLERS.find((x) => x.file === file);
      expect(c?.sideJobs, file).toEqual([JOB]);
      expect(
        jobsRejection(c!, [
          releaseJob,
          ...["pending", "queued", "in_progress", "completed"].flatMap((status) => [
            { name: JOB, status },
          ]),
        ]),
        file,
      ).toBeNull();
    }
    for (const c of CANCELLABLE_CALLERS) {
      if (!WRITERS.some((w) => w.file === c.file)) expect(c.sideJobs, c.file).toEqual([]);
    }
  });
});
