/**
 * #1148 (#570; PUB-73 in docs/migration/safety-contracts.md): the data-only
 * fast path for a push of the Publisher App (themes built on Cloudflare).
 *
 * Nobody attests such a push, so pages-release's fast-publish job proves it:
 *
 *   tsx apps/pipeline/src/release/appRelease.ts prove
 *     (env GITHUB_TOKEN, GITHUB_REPOSITORY, SOURCE_SHA)
 *     prints and appends to $GITHUB_OUTPUT `eligible=true|false` and `base=<sha>`.
 *     Eligible only when EVERY step of develop's first-parent line between
 *     the last known-good release and SOURCE_SHA is one of:
 *      - a single-parent commit that GitHub reports as authored by the App,
 *        committed by GitHub itself and validly signed, and that changes
 *        nothing but theme data (dataOnly.ts);
 *      - a commit or merge of anyone whose whole diff against its FIRST parent
 *        is inert (#1166, isInertPath: documents and tests of api/pipeline).
 *     Any doubt or read error says false and exits 0: the release then takes
 *     the full path in the same run.
 *
 *   tsx apps/pipeline/src/release/appRelease.ts check --base <sha>
 *     the web build and everything the promoter and fast-publish run before a
 *     GitHub-built theme goes out, minus the data tests the Container gate (G8)
 *     already ran on this tree. Exit 1 when anything is red.
 *
 *   tsx apps/pipeline/src/release/appRelease.ts data --base <sha>
 *     one of those checks: dataOnlyCheckCli's, with the inert paths set aside.
 *
 * The text of a commit (message, names) is never read or printed.
 * This file stays outside the Container gate's code (drift-set-v1.json):
 * nothing there may import it.
 */

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isMain } from "../shared/cli/isMain.js";
import {
  classifyDataOnlyRaw,
  dataTestPlace,
  isRecordedRelease,
  type KnownGoodDeps,
  latestKnownGoodSha,
  parseRawDiff,
  type RawDiffEntry,
  selectDataOnlyTests,
} from "./dataOnly.js";
import { checkServedChanges } from "./dataOnlyCheckCli.js";
import {
  AUDIT_LINEAGE_QUALITY_COMMAND,
  AUDIT_THEME_SEEDS_COMMAND,
  type Command,
  dataOnlyTestCommand,
  noSkipGateCommand,
  promoteChildEnv,
  SEARCH_INDEX_CHECK_COMMAND,
  WEB_BUILD_COMMAND,
} from "./promoteHooks.js";

/** The App's bot account. The id as well: a login can be given up and taken again. */
export const PUBLISHER_APP_LOGIN = "paperpilot-publisher-taichiiiiiiii[bot]";
export const PUBLISHER_APP_USER_ID = 373567690;
/** GitHub's own committer, for the commits it makes and signs on behalf of an App. */
export const GITHUB_COMMITTER_LOGIN = "web-flow";
export const GITHUB_COMMITTER_USER_ID = 19864447;
/** A longer range is not the normal case of this path. */
export const MAX_APP_COMMITS = 20;

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** args -> stdout, or null on a non-zero exit. */
export type GitRunner = (args: string[]) => string | null;

export interface AppProof {
  eligible: boolean;
  /** The last known-good release; "" unless eligible. */
  base: string;
  reason: string;
}

/** Why GitHub's record of one commit does not prove an App commit; null when it does. */
export function notAppCommit(raw: unknown, sha: string, parent: string): string | null {
  const c = raw as {
    sha?: unknown;
    author?: { login?: unknown; id?: unknown; type?: unknown } | null;
    committer?: { login?: unknown; id?: unknown } | null;
    commit?: { verification?: { verified?: unknown; reason?: unknown } | null } | null;
    parents?: unknown;
  } | null;
  if (c?.sha !== sha) return "GitHub answered for another commit";
  if (
    c.author?.login !== PUBLISHER_APP_LOGIN ||
    c.author.id !== PUBLISHER_APP_USER_ID ||
    c.author.type !== "Bot"
  )
    return "the author is not the Publisher App";
  if (c.committer?.login !== GITHUB_COMMITTER_LOGIN || c.committer.id !== GITHUB_COMMITTER_USER_ID)
    return "the committer is not GitHub";
  const v = c.commit?.verification;
  if (v?.verified !== true || v.reason !== "valid") return "the signature is not verified";
  const parents = c.parents;
  if (!Array.isArray(parents) || parents.length !== 1 || parents[0]?.sha !== parent)
    return "the parents differ from git's";
  return null;
}

/**
 * #1166: paths that change neither the site nor what is checked before the
 * deploy. An allowlist on purpose: "starts no pages run" is not the same
 * (apps/pipeline/src, tsconfig.base.json). Left out as well: apps/web/test
 * (Tailwind scans apps/web) and apps/api/src (built-site tests run it).
 */
const INERT_RE = /^(?:docs\/.+|[A-Za-z0-9_-]+\.md|apps\/(?:api|pipeline)\/test\/.+)$/;
export const isInertPath = (path: string): boolean => INERT_RE.test(path);

const REGULAR = "100644";
const ABSENT = "000000";
/** An inert path, and a regular file before and after (or added, or deleted). */
const isInertEntry = (e: RawDiffEntry): boolean =>
  isInertPath(e.path) &&
  (e.srcMode === REGULAR || (e.status === "A" && e.srcMode === ABSENT)) &&
  (e.dstMode === REGULAR || (e.status === "D" && e.dstMode === ABSENT));

export interface ReleaseDiff {
  /** Changed paths that are not inert: theme data when `offending` is empty. */
  theme: string[];
  inert: string[];
  /** Anything else; "(git diff failed)" when there is no answer. */
  offending: string[];
}

/** What changed from -> to, split by the two rules. */
export function releaseDiff(git: GitRunner, from: string, to: string): ReleaseDiff {
  const raw = git(["diff", "--raw", "--no-abbrev", "--no-renames", from, to]);
  const entries = raw === null ? null : parseRawDiff(raw);
  if (entries === null) return { theme: [], inert: [], offending: ["(git diff failed)"] };
  const verdict = classifyDataOnlyRaw(
    entries.filter((e) => !isInertEntry(e)),
    (blob) => {
      const size = Number(git(["cat-file", "-s", blob])?.trim() || Number.NaN);
      return Number.isSafeInteger(size) ? size : null;
    },
  );
  return {
    theme: verdict.changed,
    inert: entries.filter(isInertEntry).map((e) => e.path),
    offending: verdict.offending,
  };
}

export interface Step {
  sha: string;
  /** The first parent: develop's tip before this step. */
  parent: string;
  merge: boolean;
}

/**
 * develop's own line base -> ... -> head, oldest first; or why there is none.
 * A merge is one step: its diff against the first parent is all it brought.
 */
export function firstParentRange(git: GitRunner, base: string, head: string): Step[] | string {
  const text = git(["rev-list", "--first-parent", "--reverse", "--parents", `${base}..${head}`]);
  if (text === null) return "git can not list the commits since the last known-good release";
  const lines = text.split("\n").filter((l) => l !== "");
  if (lines.length === 0) return "nothing is newer than the last known-good release";
  if (lines.length > MAX_APP_COMMITS) return `more than ${MAX_APP_COMMITS} commits`;
  const chain: Step[] = [];
  let previous = base;
  for (const line of lines) {
    const [sha, parent, ...more] = line.split(" ");
    if (!sha || !SHA_RE.test(sha)) return "unexpected git output";
    if (parent !== previous) return `${sha} does not follow the last known-good release`;
    chain.push({ sha, parent, merge: more.length > 0 });
    previous = sha;
  }
  return previous === head ? chain : "the commits do not end at the release source";
}

export interface ProveDeps {
  git: GitRunner;
  token: string;
  repository: string;
  fetchImpl: KnownGoodDeps["fetchImpl"];
}

async function prove(deps: ProveDeps, sourceSha: string): Promise<AppProof> {
  const no = (reason: string): AppProof => ({ eligible: false, base: "", reason });
  const { git, token, repository, fetchImpl } = deps;
  if (!SHA_RE.test(sourceSha) || !REPO_RE.test(repository)) return no("odd input");
  if (git(["rev-parse", "HEAD"])?.trim() !== sourceSha) return no("the checkout is another commit");

  const read = async (path: string): Promise<unknown> => {
    const r = await fetchImpl(`https://api.github.com/repos/${repository}${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (r.status !== 200) throw new Error(`GitHub answered ${r.status}`);
    return r.json();
  };

  const base = await latestKnownGoodSha({ token, repository, fetchImpl });
  if (base === null) return no("no known-good release");
  // After a rollback a person decides what goes out next; and the newest record
  // must be the one that counted, not one that is unfinished or failed.
  const listed = await read("/deployments?environment=cloudflare-pages-production&per_page=30");
  if (!Array.isArray(listed)) return no("the release records are unreadable");
  const newest = (listed as Array<Record<string, unknown> | null>).find(
    (d) => d !== null && typeof d === "object" && isRecordedRelease(d) !== null,
  );
  if (!newest || isRecordedRelease(newest) !== base)
    return no("the newest release record is not the last known-good release");
  if ((newest.payload as { release_kind?: unknown }).release_kind !== "normal")
    return no("the last release was a rollback");

  const chain = firstParentRange(git, base, sourceSha);
  if (typeof chain === "string") return no(chain);
  const app: Step[] = [];
  for (const step of chain) {
    const { theme, inert, offending } = releaseDiff(git, step.parent, step.sha);
    if (offending.length > 0)
      return no(`${step.sha} is not theme data only: ${offending.slice(0, 3).join(", ")}`);
    if (theme.length === 0) {
      if (inert.length === 0) return no(`${step.sha} changes nothing`);
      continue;
    }
    if (step.merge) return no(`${step.sha} is a merge that brings theme data`);
    if (inert.length > 0) return no(`${step.sha} changes theme data and other files`);
    app.push(step);
  }
  // The steps add up to theme data and inert paths; one theme path must be left.
  if (releaseDiff(git, base, sourceSha).theme.length === 0) return no("no theme data changed");
  for (const { sha, parent } of app) {
    const why = notAppCommit(await read(`/commits/${sha}`), sha, parent);
    if (why !== null) return no(`${sha}: ${why}`);
  }
  const others = chain.length - app.length;
  return {
    eligible: true,
    base,
    reason: `${app.length} App commit(s) and ${others} of documents or tests since ${base}`,
  };
}

/** Never throws: whatever can not be read is "not eligible". */
export async function proveAppRelease(deps: ProveDeps, sourceSha: string): Promise<AppProof> {
  try {
    return await prove(deps, sourceSha);
  } catch (e) {
    return { eligible: false, base: "", reason: `unreadable: ${String(e).slice(0, 200)}` };
  }
}

/** dataOnlyCheckCli's check on HEAD, with the inert paths set aside. Problems; empty = fine. */
export function checkAppData(
  repoRoot: string,
  base: string,
  git: GitRunner,
  warn: (message: string) => void,
  now?: () => Date,
): string[] {
  if (git(["merge-base", "--is-ancestor", base, "HEAD"]) === null)
    return [`base ${base} is not an ancestor of HEAD`];
  const { theme, offending } = releaseDiff(git, base, "HEAD");
  if (offending.length > 0) return offending.map((o) => `not theme data: ${o}`);
  if (theme.length === 0) return ["no theme data changed since the base"];
  return checkServedChanges({ repoRoot, base, changed: theme, warn, now }).map((f) => f.detail);
}

/** The data tests that need the built site (PUB-CF-2); G8 ran the other half. */
export function builtSiteTests(tree: string): Array<{ pkg: string; files: string[] }> {
  return selectDataOnlyTests(tree)
    .map(({ pkg, files }) => ({
      pkg,
      files: files.filter(
        (f) => dataTestPlace(readFileSync(join(tree, pkg, f), "utf-8")) === "pages-predeploy",
      ),
    }))
    .filter(({ files }) => files.length > 0);
}

/** What must be green before the deploy: each stage side by side, one stage after the other. */
export function appCheckStages(tree: string, base: string): Command[][] {
  const tests = builtSiteTests(tree);
  if (tests.length === 0) throw new Error("no test reads the built site: the selection is broken");
  return [
    [WEB_BUILD_COMMAND],
    [
      ["pnpm", "exec", "tsx", "apps/pipeline/src/release/appRelease.ts", "data", "--base", base],
      AUDIT_THEME_SEEDS_COMMAND,
      AUDIT_LINEAGE_QUALITY_COMMAND,
      SEARCH_INDEX_CHECK_COMMAND,
      ...tests.map(({ pkg, files }) => dataOnlyTestCommand(pkg, files)),
    ],
    [noSkipGateCommand(tests.map(({ pkg }) => pkg))],
  ];
}

export type CommandRunner = (argv: Command) => Promise<{ code: number; output: string }>;

/** Runs the stages; stops after the first one with a red command. */
export async function runAppChecks(
  stages: readonly Command[][],
  run: CommandRunner,
  log: (text: string) => void,
): Promise<boolean> {
  for (const stage of stages) {
    const results = await Promise.all(
      stage.map(async (argv) => {
        const started = Date.now();
        const r = await run(argv).catch((e) => ({ code: 1, output: String(e) }));
        return { argv, ...r, seconds: Math.round((Date.now() - started) / 1000) };
      }),
    );
    for (const { argv, code, output, seconds } of results) {
      const name = argv.slice(0, 6).join(" ");
      log(`::group::${code === 0 ? "ok" : `FAILED (exit ${code})`} ${seconds}s: ${name}\n`);
      log(`${output}\n::endgroup::\n`);
      if (code !== 0) log(`::warning::App release check failed: ${name}\n`);
    }
    if (results.some((r) => r.code !== 0)) return false;
  }
  return true;
}

const spawnCommand: CommandRunner = ([command, ...args]) =>
  new Promise((resolve, reject) => {
    // The step's own control variables (GITHUB_OUTPUT, ...) stay out of the tests.
    const child = spawn(command as string, args, { env: promoteChildEnv(process.env) });
    let output = "";
    const keep = (chunk: Buffer) => {
      output += chunk.toString("utf-8");
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });

const runGit: GitRunner = (args) => {
  const r = spawnSync("git", args, { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};

async function main(argv: string[]): Promise<number> {
  const [command, flag, base] = argv;
  if (command === "prove" && argv.length === 1) {
    const proof = await proveAppRelease(
      {
        git: runGit,
        token: process.env.GITHUB_TOKEN ?? "",
        repository: process.env.GITHUB_REPOSITORY ?? "",
        fetchImpl: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }),
      },
      process.env.SOURCE_SHA ?? "",
    );
    process.stdout.write(
      `::notice::App release: ${proof.eligible ? "data only" : "full path"} (${proof.reason})\n`,
    );
    const text = `eligible=${proof.eligible}\nbase=${proof.base}\n`;
    process.stdout.write(text);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
    return 0;
  }
  if (command === "check" && flag === "--base" && base && SHA_RE.test(base) && argv.length === 3) {
    const stages = appCheckStages(process.cwd(), base);
    return (await runAppChecks(stages, spawnCommand, (t) => process.stdout.write(t))) ? 0 : 1;
  }
  if (command === "data" && flag === "--base" && base && SHA_RE.test(base) && argv.length === 3) {
    const problems = checkAppData(process.cwd(), base, runGit, (m) =>
      process.stdout.write(`::warning::App release data: ${m}\n`),
    );
    for (const p of problems.slice(0, 30))
      process.stdout.write(`::error::App release data: ${p}\n`);
    return problems.length > 0 ? 1 : 0;
  }
  process.stderr.write("usage: appRelease.ts prove | check --base <sha> | data --base <sha>\n");
  return 2;
}

if (isMain(import.meta.url)) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
