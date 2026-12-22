#!/usr/bin/env node
/**
 * #845: shadow parity — Container (R2) output vs a GitHub build.
 *
 *   pnpm exec tsx apps/pipeline/src/parity/shadowParityCli.ts \
 *     --container <dir|lineage.json> --github <dir|lineage.json> \
 *     [--manifest <manifest.json>] [--report <out.json>]
 *     [--policy <policy.json>] [--fixtures <audit-fixtures.json> | --no-fixtures]
 *     [--require-identical]
 *
 * `--container`: the files downloaded from R2 `shadow/<slot>/<runId>/`
 * (lineage.json, result.json, manifest.json, …). `--github`: the unzipped
 * `pacer-measure` artifact (lineage.json, result.json) or any lineage.
 * The manifest defaults to `<container dir>/manifest.json` when present.
 *
 * (from the repo root; relative paths are resolved from the working directory)
 *
 * Exit: 0 = identical, or equal except `meta.generated_at` (and the side
 * files equal); 1 = differs; 2 = usage / unreadable input; 3 = a
 * downloaded file does not match the manifest's sha256, or (#847) the
 * manifest does not list the lineage / a downloaded allow-listed file
 * (wrong or unverifiable download: nothing was compared on trust).
 *
 * #849 `--require-identical`: the offline-replay acceptance (design 56 §4.1
 * stage 2 (1)) needs BYTE parity, so `equal_except_generated_at` is a
 * failure too (exit 1): only the verdict `identical` exits 0.
 */
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditFixtures, layoutFor, qualityPolicy } from "@paperpilot/core/layout";
import { CliUsageError, parseArgs } from "../shared/cli/argparse.js";
import { isMain } from "../shared/cli/isMain.js";
import {
  compareShadowBuild,
  formatShadowParity,
  ShadowParityInputError,
  type ShadowParityReport,
} from "./shadowParity.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

const SPEC = {
  container: { type: "string" as const, required: true },
  github: { type: "string" as const, required: true },
  manifest: { type: "string" as const },
  report: { type: "string" as const },
  /** Quality policy / audit fixtures (default: the repo's data/config). */
  policy: { type: "string" as const },
  fixtures: { type: "string" as const },
  "no-fixtures": { type: "boolean" as const },
  "require-identical": { type: "boolean" as const },
};

export function exitCodeFor(r: ShadowParityReport, requireIdentical = false): number {
  if (r.manifest !== null && (r.manifest.mismatched.length > 0 || r.manifest.unlisted.length > 0))
    return 3;
  if (requireIdentical) return r.verdict === "identical" ? 0 : 1;
  return r.verdict === "differs" ? 1 : 0;
}

export function main(
  argv: readonly string[],
  io: { out: (s: string) => void; err: (s: string) => void } = {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  },
  repoRoot: string = REPO_ROOT,
): number {
  let args: Record<string, unknown>;
  try {
    args = parseArgs(argv, SPEC);
  } catch (e) {
    if (e instanceof CliUsageError) {
      io.err(`shadow-parity: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  const layout = layoutFor(repoRoot);
  let report: ShadowParityReport;
  try {
    report = compareShadowBuild({
      container: args.container as string,
      github: args.github as string,
      ...(typeof args.manifest === "string" ? { manifest: args.manifest } : {}),
      policyPath: typeof args.policy === "string" ? args.policy : qualityPolicy(layout),
      fixturesPath:
        args["no-fixtures"] === true
          ? null
          : typeof args.fixtures === "string"
            ? args.fixtures
            : auditFixtures(layout),
    });
  } catch (e) {
    if (e instanceof ShadowParityInputError) {
      io.err(`shadow-parity: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  io.out(formatShadowParity(report));
  if (typeof args.report === "string")
    writeFileSync(args.report, `${JSON.stringify(report, null, 2)}\n`, "utf-8");
  return exitCodeFor(report, args["require-identical"] === true);
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
