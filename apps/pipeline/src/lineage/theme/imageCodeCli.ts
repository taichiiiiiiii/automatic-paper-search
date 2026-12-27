/**
 * #1027 (design 57 §19.6 PR-a, D-57-31): writes the image's record of its
 * own gate code at image build time (docker/pipeline/Dockerfile, as root,
 * before `USER node`): the build's revision and the sha256 of every file of
 * the image's drift set (`containerGateCode.ts` `buildImageCodeRecord`).
 * The image form of the Container gate refuses to gate a tree T whose
 * drift set differs from this record (`code_drift`).
 *
 *   node --import tsx apps/pipeline/src/lineage/theme/imageCodeCli.ts --revision <sha|unknown> [--out <file>]
 *
 * Default `--out`: `<repo root>/.paperpilot-image-code.json`. Prints one line
 * (revision, file and entry-point counts).
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { getRepoRoot } from "@paperpilot/core";
import { isMain } from "../../shared/cli/isMain.js";
import {
  buildImageCodeRecord,
  IMAGE_CODE_FILE,
  serializeImageCodeRecord,
} from "./containerGateCode.js";

export function main(argv: readonly string[], root: string = getRepoRoot()): number {
  let values: { revision?: string; out?: string };
  try {
    values = parseArgs({
      args: [...argv],
      options: { revision: { type: "string" }, out: { type: "string" } },
      strict: true,
    }).values;
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 2;
  }
  if (values.revision === undefined) {
    process.stderr.write("usage: imageCodeCli.ts --revision <sha|unknown> [--out <file>]\n");
    return 2;
  }
  const record = buildImageCodeRecord(root, values.revision);
  const out = values.out ?? join(root, IMAGE_CODE_FILE);
  writeFileSync(out, serializeImageCodeRecord(record));
  process.stdout.write(
    `image code record: revision ${record.revision}, ${record.drift_set.files.length} files, ${record.drift_set.entry_points.length} entry points -> ${out}\n`,
  );
  return 0;
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`imageCodeCli: ${(e as Error).message}\n`);
    process.exitCode = 1;
  }
}
