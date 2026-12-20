/**
 * CLI for {@link measureCommit} (design 57 §12 PR3b, #789): the aggregate
 * reproducibility measurement over develop's data commits.
 *
 *   tsx aggregateReproCli.ts --pr2 <sha> --out <file.jsonl> [--code own|current]
 *                            [--rev origin/develop] [--since 2026-10-09] [--limit N]
 *   tsx aggregateReproCli.ts --summarize <file.jsonl>
 *
 * Resumable: commits already in `--out` are skipped, one JSON line is
 * appended per commit. Read-only on the repository.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliUsageError, parseArgs as parseFlags } from "../../shared/cli/argparse.js";
import { isMain } from "../../shared/cli/isMain.js";
import { type CommitRepro, listDataCommits, measureCommit, summarize } from "./aggregateRepro.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const SHA_RE = /^[0-9a-f]{40}$/;

function readRows(path: string): CommitRepro[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as CommitRepro);
}

export function runAggregateReproCli(argv: readonly string[]): number {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseFlags(argv, {
      rev: { type: "string", default: "origin/develop" },
      since: { type: "string" },
      pr2: { type: "string" },
      out: { type: "string" },
      limit: { type: "string" },
      summarize: { type: "string" },
      repo: { type: "string", default: REPO },
      code: { type: "string", default: "own" },
    });
  } catch (e) {
    if (e instanceof CliUsageError) {
      process.stderr.write(`error: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  if (typeof parsed.summarize === "string") {
    process.stdout.write(`${JSON.stringify(summarize(readRows(parsed.summarize)), null, 2)}\n`);
    return 0;
  }
  const pr2 = parsed.pr2 as string | undefined;
  const out = parsed.out as string | undefined;
  if (!pr2 || !SHA_RE.test(pr2) || !out) {
    process.stderr.write("error: --pr2 <40-hex sha> and --out <file.jsonl> are required\n");
    return 2;
  }
  const repo = parsed.repo as string;
  const code = parsed.code as string;
  if (code !== "own" && code !== "current") {
    process.stderr.write("error: --code must be own or current\n");
    return 2;
  }
  const done = new Set(readRows(out).map((r) => r.sha));
  const limit = parsed.limit === undefined ? Number.POSITIVE_INFINITY : Number(parsed.limit);
  const commits = listDataCommits(repo, parsed.rev as string, parsed.since as string | undefined);
  let measured = 0;
  for (const sha of commits) {
    if (done.has(sha)) continue;
    if (measured >= limit) break;
    const row = measureCommit({ repo, sha, pr2, code, nodeModulesFrom: REPO });
    appendFileSync(out, `${JSON.stringify(row)}\n`);
    measured += 1;
    const verdicts = Object.values(row.files).join(",");
    process.stdout.write(`${sha.slice(0, 8)} ${row.error ? `error: ${row.error}` : verdicts}\n`);
  }
  process.stdout.write(
    `measured ${measured}, total ${done.size + measured} of ${commits.length}\n`,
  );
  return 0;
}

if (isMain(import.meta.url)) {
  process.exit(runAggregateReproCli(process.argv.slice(2)));
}
