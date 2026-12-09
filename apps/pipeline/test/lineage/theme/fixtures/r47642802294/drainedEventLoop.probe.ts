/**
 * Child-process probe for `run47642802294.test.ts`: `guardDrainedEventLoop`
 * with a run that never settles (nothing else on the event loop) must end
 * the process with exit 2 and an `::error::` line; with `settle` the run's
 * own code (0) stands.
 *
 * #697: `drain <result-json> <theme>` also proves the guard writes a
 * `status=error` result JSON (so `regenPendingCli` records the theme), and
 * `reject <result-json> <theme>` proves the rejection path prints the stack
 * to stderr and writes the same error result. With no result path the guard
 * writes nothing (the original behaviour the first tests pin).
 */
import { guardDrainedEventLoop } from "../../../../../src/lineage/theme/cli.js";

const mode = process.argv[2] ?? "drain";
const resultJson = process.argv[3] ?? null;
const theme = process.argv[4] ?? "Probe Theme";
const fallback =
  resultJson === null ? null : { resultJson, theme, lineageLlm: "off" as const };
const run =
  mode === "settle"
    ? Promise.resolve(0)
    : mode === "reject"
      ? Promise.reject(new Error("probe rejection"))
      : new Promise<number>(() => {});
guardDrainedEventLoop(run, process, fallback);
