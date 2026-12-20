/**
 * design 57 §5.5 (#796): print, check or rewrite the pinned drift set.
 *
 *   tsx apps/pipeline/src/release/gate/driftSetCli.ts           # print the computed set
 *   tsx apps/pipeline/src/release/gate/driftSetCli.ts --check   # exit 1 when the pin is stale
 *   tsx apps/pipeline/src/release/gate/driftSetCli.ts --write   # rewrite drift-set-v1.json
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { isMain } from "../../shared/cli/isMain.js";
import {
  computeDriftSet,
  DRIFT_SET_FILE,
  readPinnedDriftSet,
  serializeDriftSet,
} from "./driftSet.js";

export function main(argv: readonly string[], root: string = getRepoRoot()): number {
  const mode = argv[0] ?? "--print";
  if (argv.length > 1 || !["--print", "--check", "--write"].includes(mode)) {
    process.stderr.write("usage: driftSetCli.ts [--check|--write]\n");
    return 2;
  }
  const text = serializeDriftSet(computeDriftSet(root));
  if (mode === "--write") {
    writeFileSync(join(root, DRIFT_SET_FILE), text);
    process.stdout.write(`wrote ${DRIFT_SET_FILE}\n`);
    return 0;
  }
  if (mode === "--check") {
    if (serializeDriftSet(readPinnedDriftSet(root)) === text) return 0;
    process.stderr.write(
      `::error::${DRIFT_SET_FILE} is stale; run tsx apps/pipeline/src/release/gate/driftSetCli.ts --write\n`,
    );
    return 1;
  }
  process.stdout.write(text);
  return 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
