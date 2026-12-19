/**
 * CLI entry point for {@link writeThemeQuality} — TS port of
 * `paperpilot/scripts/compute_theme_quality.py`'s `main()`.
 *
 * `--now <as_of>` (design 57 §3.4, B1, #785) pins `generated_at`: without
 * it `_quality.json` carries the wall clock, so rebuilding the aggregates
 * from the same inputs never gives the same bytes. promote passes its
 * `as_of` (promoteHooks.ts `refreshCommandsFor`), and so does the regen
 * candidate refresh. Without the flag the old wall-clock behaviour stays.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { layoutFor } from "@paperpilot/core/layout";
import { CliUsageError, parseArgs as parseFlags } from "../../shared/cli/argparse.js";
import { isMain } from "../../shared/cli/isMain.js";
import { parseTime } from "../quality/buildLineageQuality.js";
import { writeThemeQuality } from "./computeThemeQuality.js";

const HERE = dirname(fileURLToPath(import.meta.url));
// apps/pipeline/src/lineage/theme -> repo root (5 levels up).
const DEFAULT_REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");

const HIGH_TEMPLATE_RATIO = 0.3;

export interface ComputeThemeQualityCliArgs {
  /** Pinned `generated_at`; undefined = wall clock. */
  now?: Date;
}

/** `--now <ISO time with timezone>`; anything else is a usage error. */
export function parseArgs(argv: readonly string[]): ComputeThemeQualityCliArgs {
  const parsed = parseFlags(argv, { now: { type: "string" } });
  const raw = parsed.now as string | undefined;
  if (raw === undefined) return {};
  let now: Date;
  try {
    now = parseTime(raw);
  } catch (e) {
    throw new CliUsageError(`--now must be an ISO time with a timezone: ${(e as Error).message}`);
  }
  return { now };
}

export function runComputeThemeQualityCli(
  themesDir: string = join(layoutFor(DEFAULT_REPO_ROOT).published, "themes"),
  args: ComputeThemeQualityCliArgs = {},
): number {
  const out = writeThemeQuality({ themesDir, ...(args.now ? { now: args.now } : {}) });
  const rollup = JSON.parse(readFileSync(out, "utf-8")) as {
    summary: {
      theme_count: number;
      themes_with_template_rationale_high: number;
      themes_with_off_topic_seeds: number;
    };
  };
  const {
    theme_count: n,
    themes_with_template_rationale_high: high,
    themes_with_off_topic_seeds: off,
  } = rollup.summary;
  process.stdout.write(`wrote ${out} with ${n} themes\n`);
  process.stdout.write(
    `  themes with template_ratio > ${Math.round(HIGH_TEMPLATE_RATIO * 100)}%: ${high}\n`,
  );
  process.stdout.write(`  themes with off-topic seeds:                    ${off}\n`);
  return 0;
}

export function runCli(argv: readonly string[]): number {
  let args: ComputeThemeQualityCliArgs;
  try {
    args = parseArgs(argv);
  } catch (e) {
    if (e instanceof CliUsageError) {
      process.stderr.write(`${e.message}\n`);
      return 2;
    }
    throw e;
  }
  return runComputeThemeQualityCli(undefined, args);
}

if (isMain(import.meta.url)) {
  process.exitCode = runCli(process.argv.slice(2));
}
