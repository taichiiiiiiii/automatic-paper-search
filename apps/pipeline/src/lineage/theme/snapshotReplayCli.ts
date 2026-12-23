#!/usr/bin/env node
/**
 * #849 (design 56 §4.1 stage 2, acceptance (1)): replay one offline snapshot
 * ARCHIVE on a runner the way the pipeline Container does
 * (`containerRunCli.ts`): verify the archive's sha256, unpack it strictly
 * (`../shared/snapshotArchive.ts`) into a fresh temp directory, run the
 * theme CLI with `PAPERPILOT_OFFLINE_REPLAY=<dir>` and the given arguments
 * (the capture's, including `--now`), and report the restore time.
 *
 *   node --import tsx apps/pipeline/src/lineage/theme/snapshotReplayCli.ts \
 *     --archive <snapshot.tar.gz> --sha256 <hex> [--report <restore.json>] -- <theme cli args>
 *
 * The theme CLI runs as a child with the wrapper's env minus
 * `PAPERPILOT_RUN_*` / `PAPERPILOT_OFFLINE_*` (like the Container's wrapper)
 * — the replay itself answers every request from the snapshot and fails
 * with exit 7 on anything it lacks; the snapshot-capture workflow also runs
 * this whole command in a network namespace with no interface but loopback
 * (`unshare --net`), so nothing can leave the runner either way.
 *
 * #860: afterwards the wrapper recomputes every vector the replay's topic
 * gate used with this runner's model and adds `embedding_drift` to the
 * report (the same numbers-only block the Container's run summary carries;
 * report only, `embeddingDrift.ts`). #864: in the run's own model batches
 * (CPU difference only), plus `batch_sensitivity` (the same texts one per
 * batch on this runner).
 *
 * Exit: the theme CLI's exit code; 2 for usage or a restore that failed
 * (sha256 mismatch, unsafe archive, …).
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliUsageError, parseArgs } from "../../shared/cli/argparse.js";
import { isMain } from "../../shared/cli/isMain.js";
import { SnapshotArchiveError, unpackSnapshot } from "../shared/snapshotArchive.js";
import { childEnv, childExitCode, themeCliArgv } from "./containerRunCli.js";
import {
  type BatchSensitivity,
  driftAfterReplay,
  EMBEDDING_TRACE_FILE,
  type EmbeddingDrift,
  replayModelCacheDir,
} from "./embeddingDrift.js";

export interface ReplayReport {
  schema: "snapshot-replay-report-v1";
  sha256: string;
  /** Restore time: read + sha256 check + unpack, milliseconds. */
  restoreMs: number;
  files: number;
  bytes: number;
  exitCode: number;
  /** #860: this runner's model vs the frozen vectors (null = not measured). */
  embedding_drift: EmbeddingDrift | null;
  /** #864: one text per batch vs the run's batches, this runner (null = not measured). */
  batch_sensitivity: BatchSensitivity | null;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");

/** Splits `[...own flags, "--", ...theme args]`. */
export function splitArgv(argv: readonly string[]): { own: string[]; theme: string[] } {
  const i = argv.indexOf("--");
  if (i < 0) throw new CliUsageError("missing `--` before the theme CLI arguments");
  return { own: argv.slice(0, i), theme: argv.slice(i + 1) };
}

function runChild(argv: string[], env: Record<string, string>): Promise<number> {
  return new Promise((done) => {
    const child = spawn(process.execPath, argv, { stdio: "inherit", env });
    child.on("error", (e) => {
      process.stderr.write(`snapshot-replay: cannot start the theme CLI: ${e.message}\n`);
      done(127);
    });
    child.on("exit", (code, signal) => done(childExitCode(code, signal)));
  });
}

export async function main(argv: readonly string[]): Promise<number> {
  let own: Record<string, unknown>;
  let theme: string[];
  try {
    const split = splitArgv(argv);
    theme = split.theme;
    own = parseArgs(split.own, {
      archive: { type: "string", required: true },
      sha256: { type: "string", required: true },
      report: { type: "string" },
    });
  } catch (e) {
    if (e instanceof CliUsageError) {
      process.stderr.write(`snapshot-replay: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  const work = mkdtempSync(join(tmpdir(), "paperpilot-replay-"));
  const dir = join(work, "snapshot");
  const sha256 = own.sha256 as string;
  const started = Date.now();
  let restored: { files: number; bytes: number };
  try {
    restored = unpackSnapshot(readFileSync(own.archive as string), dir, { sha256 });
  } catch (e) {
    if (!(e instanceof SnapshotArchiveError) && (e as NodeJS.ErrnoException).code !== "ENOENT")
      throw e;
    process.stderr.write(`snapshot-replay: restore failed: ${(e as Error).message}\n`);
    rmSync(work, { recursive: true, force: true });
    return 2;
  }
  const restoreMs = Date.now() - started;
  process.stdout.write(
    `snapshot-replay: restored ${restored.files} file(s), ${restored.bytes} byte(s) in ${restoreMs} ms\n`,
  );
  // --result-json is appended LAST (the replay's report reads it); the
  // lineage goes wherever the theme args' --output says.
  const cliArgv = themeCliArgv(join(work, "result.json"), theme);
  const tracePath = join(work, EMBEDDING_TRACE_FILE);
  const exitCode = await runChild(cliArgv, childEnv(process.env, dir, tracePath));
  const { embeddingDrift, batchSensitivity } = await driftAfterReplay(tracePath, {
    modelCacheDir: replayModelCacheDir(REPO_ROOT),
  });
  const report: ReplayReport = {
    schema: "snapshot-replay-report-v1",
    sha256,
    restoreMs,
    files: restored.files,
    bytes: restored.bytes,
    exitCode,
    embedding_drift: embeddingDrift,
    batch_sensitivity: batchSensitivity,
  };
  if (typeof own.report === "string") {
    let result: unknown = null;
    try {
      result = JSON.parse(readFileSync(join(work, "result.json"), "utf-8"));
    } catch {
      result = null;
    }
    writeFileSync(own.report, `${JSON.stringify({ ...report, result }, null, 2)}\n`, "utf-8");
  }
  process.stdout.write(`snapshot-replay: ${JSON.stringify(report)}\n`);
  rmSync(work, { recursive: true, force: true });
  return exitCode;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      process.stderr.write(`snapshot-replay: ${String(e)}\n`);
      process.exitCode = 2;
    },
  );
}
