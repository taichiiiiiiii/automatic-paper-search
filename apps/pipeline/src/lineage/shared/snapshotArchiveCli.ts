#!/usr/bin/env node
/**
 * #849: pack / verify / unpack one offline snapshot archive
 * (`snapshotArchive.ts`) — used by the dispatch-only `snapshot-capture.yml`
 * workflow and by operators. The pipeline Container uses the module itself
 * (`containerRunCli.ts`).
 *
 *   pnpm exec tsx apps/pipeline/src/lineage/shared/snapshotArchiveCli.ts pack --dir <snapshot dir> --out <file.tar.gz>
 *   pnpm exec tsx apps/pipeline/src/lineage/shared/snapshotArchiveCli.ts unpack --archive <file.tar.gz> --dest <new dir> --sha256 <hex>
 *
 * `pack` refuses a snapshot whose `manifest.json` is not `complete: true`
 * (an incomplete capture — a leaked credential, an unusable model, a run
 * that did not finish — must never be shipped) and prints one JSON line
 * `{"sha256":…,"bytes":…,"files":…}`. `unpack` checks the sha256 first.
 * Exit: 0 ok, 1 refused / check failed, 2 usage.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliUsageError, parseArgs } from "../../shared/cli/argparse.js";
import { isMain } from "../../shared/cli/isMain.js";
import { SNAPSHOT_SCHEMA } from "./offlineReplay.js";
import { packSnapshot, SnapshotArchiveError, unpackSnapshot } from "./snapshotArchive.js";

/** The snapshot's manifest says the capture finished cleanly. */
export function assertCompleteSnapshot(dir: string): void {
  let m: unknown;
  try {
    m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf-8"));
  } catch {
    throw new SnapshotArchiveError(`${dir}/manifest.json is missing or not JSON`);
  }
  const rec = (m ?? {}) as Record<string, unknown>;
  if (rec.schema !== SNAPSHOT_SCHEMA)
    throw new SnapshotArchiveError(`${dir} is not a ${SNAPSHOT_SCHEMA} snapshot`);
  if (rec.complete !== true)
    throw new SnapshotArchiveError(`${dir} is incomplete (manifest complete != true); not packed`);
}

export function main(
  argv: readonly string[],
  io: { out: (s: string) => void; err: (s: string) => void } = {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  },
): number {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "pack") {
      const a = parseArgs(rest, {
        dir: { type: "string", required: true },
        out: { type: "string", required: true },
      });
      const dir = a.dir as string;
      assertCompleteSnapshot(dir);
      const packed = packSnapshot(dir);
      writeFileSync(a.out as string, packed.bytes, { flag: "wx" });
      io.out(
        `${JSON.stringify({ sha256: packed.sha256, bytes: packed.bytes.length, files: packed.files })}\n`,
      );
      return 0;
    }
    if (cmd === "unpack") {
      const a = parseArgs(rest, {
        archive: { type: "string", required: true },
        dest: { type: "string", required: true },
        sha256: { type: "string", required: true },
      });
      const r = unpackSnapshot(readFileSync(a.archive as string), a.dest as string, {
        sha256: a.sha256 as string,
      });
      io.out(`${JSON.stringify(r)}\n`);
      return 0;
    }
    io.err(
      "usage: snapshotArchiveCli.ts pack --dir D --out F | unpack --archive F --dest D --sha256 X\n",
    );
    return 2;
  } catch (e) {
    if (e instanceof CliUsageError) {
      io.err(`snapshot-archive: ${e.message}\n`);
      return 2;
    }
    if (e instanceof SnapshotArchiveError) {
      io.err(`snapshot-archive: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
