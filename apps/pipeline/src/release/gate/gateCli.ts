/**
 * design 57 §6 (#796, stage 3 PR5): the Container gate CLI.
 *
 *   tsx apps/pipeline/src/release/gate/gateCli.ts \
 *     --repo <git checkout> --tip <T> --base <sha> \
 *     --candidate <dir> --allowed <path> [--allowed <path>...] \
 *     --event-time <YYYY-MM-DDTHH:MM:SSZ> [--out <verdict.json>] [--work-dir <dir>]
 *
 *   tsx apps/pipeline/src/release/gate/gateCli.ts --mode ingest \
 *     --repo <git checkout> --tip <T> --base <sha> [--cursor <sha>] \
 *     [--out <verdict.json>] [--work-dir <dir>]
 *
 * `--mode ingest` (#880, design 57 §5.2): no candidate — T with the
 * aggregates rebuilt at T's as_of; deletions already on T go to `removed`;
 * G4(a) reads `cursor..T` (default cursor = base; base <= cursor <= T, a
 * re-audit counts only when the fixture entry binds T's lineage.json, #881).
 *
 * Writes the verdict JSON (`paperpilot-gate-verdict-v1`, see `gate.ts`) to
 * `--out` (when given) and to stdout; every child command's output goes to
 * stderr. Exit 0 = pass, 1 = a gate failed (the verdict says which, with the
 * slug when attributable), 2 = usage error (nothing was gated).
 *
 * Production behaviour does not change: nothing calls this yet. PR8 runs it
 * in the Container (design 57 §5.1); the GitHub promote keeps publishing.
 */

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isMain } from "../../shared/cli/isMain.js";
import { promoteChildEnv, type SpawnFn } from "../promoteHooks.js";
import { type GateMode, GateUsageError, runGate } from "./gate.js";

export interface GateCliArgs {
  mode: GateMode;
  repo: string;
  tip: string;
  base: string;
  cursor: string | null;
  candidate: string | null;
  allowed: string[];
  eventTime: string | null;
  out: string | null;
  workDir: string | null;
}

const USAGE =
  "usage: gateCli.ts [--mode publish] --repo <dir> --tip <sha> --base <sha> --candidate <dir> " +
  "--allowed <path>... --event-time <iso> [--out <file>] [--work-dir <dir>]\n" +
  "       gateCli.ts --mode ingest --repo <dir> --tip <sha> --base <sha> [--cursor <sha>] " +
  "[--out <file>] [--work-dir <dir>]";

export function parseGateArgs(argv: readonly string[]): GateCliArgs {
  const a: Partial<GateCliArgs> & { allowed: string[] } = {
    allowed: [],
    out: null,
    workDir: null,
    cursor: null,
    candidate: null,
    eventTime: null,
  };
  let mode: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--"))
      throw new GateUsageError(`${flag} needs a value`);
    i += 1;
    if (flag === "--mode") {
      if (mode !== null) throw new GateUsageError("--mode given twice");
      mode = value;
    } else if (flag === "--repo") a.repo = value;
    else if (flag === "--cursor") a.cursor = value;
    else if (flag === "--tip") a.tip = value;
    else if (flag === "--base") a.base = value;
    else if (flag === "--candidate") a.candidate = value;
    else if (flag === "--allowed") a.allowed.push(value);
    else if (flag === "--event-time") a.eventTime = value;
    else if (flag === "--out") a.out = value;
    else if (flag === "--work-dir") a.workDir = value;
    else throw new GateUsageError(`unknown flag ${flag}`);
  }
  if (mode !== null && mode !== "publish" && mode !== "ingest") {
    throw new GateUsageError(`--mode must be publish or ingest, got ${mode}`);
  }
  a.mode = (mode ?? "publish") as GateMode;
  for (const k of ["repo", "tip", "base"] as const) {
    if (!a[k]) throw new GateUsageError(`missing --${k}`);
  }
  if (a.mode === "ingest") {
    if (a.candidate !== null || a.allowed.length > 0 || a.eventTime !== null) {
      throw new GateUsageError(
        "--mode ingest takes no --candidate, --allowed or --event-time (T's as_of, §5.2)",
      );
    }
    return a as GateCliArgs;
  }
  if (a.cursor !== null) throw new GateUsageError("--cursor is for --mode ingest");
  for (const k of ["candidate", "eventTime"] as const) {
    if (!a[k]) throw new GateUsageError(`missing --${k === "eventTime" ? "event-time" : k}`);
  }
  if (a.allowed.length === 0) throw new GateUsageError("missing --allowed");
  return a as GateCliArgs;
}

/** Child commands: never handed a secret; stdout goes to stderr so stdout stays the verdict. */
export function stderrSpawn(): SpawnFn {
  return (argv, { cwd }) => {
    const [command, ...args] = argv;
    if (command === undefined) throw new Error("gate: empty command");
    const r = spawnSync(command, args, {
      cwd,
      stdio: ["ignore", 2, 2],
      env: promoteChildEnv(process.env),
    });
    if (r.error) throw r.error;
    return { exitCode: r.status ?? 1 };
  };
}

export async function main(
  argv: readonly string[],
  spawn: SpawnFn = stderrSpawn(),
): Promise<number> {
  let args: GateCliArgs;
  try {
    args = parseGateArgs(argv);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n${USAGE}\n`);
    return 2;
  }
  try {
    const verdict = await runGate({
      repo: resolve(args.repo),
      tip: args.tip,
      base: args.base,
      ...(args.mode === "ingest"
        ? { mode: "ingest" as const, ...(args.cursor !== null ? { cursor: args.cursor } : {}) }
        : {
            candidateDir: resolve(args.candidate!),
            allowedPaths: args.allowed,
            eventTime: args.eventTime!,
          }),
      spawn,
      workDir: args.workDir ?? undefined,
    });
    const text = `${JSON.stringify(verdict, null, 2)}\n`;
    if (args.out) writeFileSync(args.out, text);
    process.stdout.write(text);
    for (const f of verdict.failures.slice(0, 30)) {
      process.stderr.write(`::error::gate ${f.gate}${f.slug ? ` (${f.slug})` : ""}: ${f.detail}\n`);
    }
    return verdict.verdict === "pass" ? 0 : 1;
  } catch (e) {
    if (e instanceof GateUsageError) {
      process.stderr.write(`${e.message}\n${USAGE}\n`);
      return 2;
    }
    throw e;
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      process.stderr.write(`gate: ${(e as Error).stack ?? String(e)}\n`);
      process.exitCode = 2;
    },
  );
}
