/**
 * #884 (design 57 §12 PR8c, §5.1 steps 4–6): the Container gate on a shadow
 * build's output. After the theme CLI wrote a lineage, the run wrapper
 * (`containerRunCli.ts`) runs `release/gate` on it — the publish form,
 * candidate = the written theme directory, base = T — inside the Container,
 * and reports the verdict in the run summary, `/status` and R2 (`gate.json`).
 * Report only: nothing is committed or published.
 *
 * T's tree in the Container: the image has no git history and no
 * `data/published` (design 56 §1.3), so the wrapper fetches T's source
 * tarball from `codeload.github.com` (the public repository; the egress
 * intercept allows exactly this repository's `tar.gz/` paths, GET only, and
 * only for a run started with `gate`), unpacks it into a fresh repository
 * and requires `git write-tree` to equal the tree id the operator gave in
 * the start body (`gate.tree` = `git rev-parse <T>^{tree}`): a tarball that
 * is not T's tree is never gated. It then makes ONE commit S with that tree
 * (no parents, fixed metadata) and gates with tip = base = S; since S's
 * tree is T's tree byte for byte and the publish form with base = tip reads
 * only that tree (no history), the verdict is T's, and its `tip`/`base` are
 * reported as T.
 *
 * The gate's commands run from the gated tree exactly like promote's
 * (`pnpm exec tsx <tree>/apps/...`, cwd = tree), with two Container
 * adaptations (`containerGateSpawn`):
 *  - `pnpm` is never run (the image's pnpm is corepack's shim, which would
 *    try to download pnpm with no internet, #817): `pnpm exec tsx X` runs as
 *    `node --import tsx X`, the data tests' `pnpm --dir P exec vitest ...`
 *    as `node <image>/node_modules/vitest/vitest.mjs ...` in `<tree>/P`, and
 *    `pnpm install --offline` is skipped — the image's install is linked
 *    into the tree instead (`linkWorkspaceDeps`: every dependency of each
 *    workspace package is linked to the image's copy, except the workspace
 *    packages themselves, which point at the TREE's copy, so the CLIs and
 *    tests run T's code and `getRepoRoot()` is the tree). Any other command
 *    is refused (exit 127, the gate fails closed).
 *  - `node_modules` is excluded in the repository's `info/exclude` (the
 *    links would otherwise be untracked files, G5/G10).
 *
 * #1027 (design 57 §19.6 PR-a, D-57-31): the start body's `gate.code:
 * "image"` (env RUN_GATE_CODE_ENV, from the pipeline DO) runs the same
 * commands from a copy of the IMAGE's code instead, with only T's `data/`
 * and `schemas/` linked in (`containerGateCode.ts`); T's code is only read
 * (its drift set against the image's record) and never run. Any difference
 * is no verdict (`code_drift` / `unsafe_tree`). Absent = the form above.
 *
 * #918: fetching and restoring T depend on T only, never on the CLI's
 * output, so the run wrapper starts them (`startTipPreparation`) when it
 * starts the theme CLI and hands the running preparation to
 * `runContainerGate`, which only waits for it after the CLI. The checks are
 * the same ones in the same order (candidate → T's tree must equal the
 * start body's tree → egress lock → runGate); the lock is still taken only
 * after the preparation finished, so nothing of the gated tree runs with
 * the egress open. An overlapped preparation that failed with
 * `fetch_failed` / `timed_out` is retried once after the CLI (the old,
 * sequential path), so overlapping is never worse than before; a CLI that
 * wrote no lineage aborts it (`no_output`, as before).
 */

import { spawn as spawnChild, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  cpSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createGunzip } from "node:zlib";
import type { GateStages } from "@paperpilot/core/run-timing";
import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  SERVED_MAX_FILE_BYTES,
  servedThemeSlug,
} from "@paperpilot/core/served-paths";
import type { BesideSpawnFn, GateMode, GateVerdict } from "../../release/gate/gate.js";
import { GateUsageError, runGate } from "../../release/gate/gate.js";
import {
  isDataOnlyTestCommand,
  promoteChildEnv,
  type SpawnFn,
} from "../../release/promoteHooks.js";
// #1027 S4: containerGateCode.ts (and the TypeScript scanner it loads) is
// imported only by the image form (execRootFor); the tree form never loads it.
import type { GateCodeReason } from "./containerGateCode.js";
import {
  GATE_PREPARATION_DELAY_MS,
  GATE_PREPARATION_NICE,
  GATE_REPOSITORY,
  GATE_RESTORE_TIMEOUT_MS,
  GATE_RUN_TIMEOUT_MS,
  GATE_TARBALL_MAX_BYTES,
  GATE_TARBALL_ORIGIN,
  GATE_TARBALL_TIMEOUT_MS,
  GATE_TREE_MAX_BYTES,
  type GateCodeRequest,
  type IngestGateRequest,
  type ReplayGateRequest,
  RUN_VERIFY_MANIFEST_PATH,
  RUN_VERIFY_OBJECT_PREFIX,
  type VerifyGateRequest,
} from "./containerGateEnv.js";

export {
  GATE_PREPARATION_DELAY_MS,
  GATE_PREPARATION_NICE,
  GATE_REPOSITORY,
  GATE_RESTORE_TIMEOUT_MS,
  GATE_RUN_TIMEOUT_MS,
  GATE_TARBALL_MAX_BYTES,
  GATE_TARBALL_ORIGIN,
  GATE_TREE_MAX_BYTES,
  type GateCodeRequest,
  gateCodeRequest,
  gateOverlapEnabled,
  gateRequest,
  type IngestGateRequest,
  ingestGateRequest,
  type ReplayGateRequest,
  RUN_GATE_CODE_ENV,
  RUN_GATE_CODE_IMAGE,
  RUN_GATE_CURSOR_ENV,
  RUN_GATE_CURSOR_TREE_ENV,
  RUN_GATE_LINE_PREFIX,
  RUN_GATE_MODE_ENV,
  RUN_GATE_MODE_INGEST,
  RUN_GATE_MODE_REPLAY,
  RUN_GATE_MODE_VERIFY,
  RUN_GATE_OVERLAP_ENV,
  RUN_GATE_OVERLAP_OFF,
  RUN_GATE_PHASE_PATH,
  RUN_GATE_PROMOTED_ENV,
  RUN_GATE_PROMOTED_TREE_ENV,
  RUN_GATE_TIP_ENV,
  RUN_GATE_TREE_ENV,
  RUN_GATE_VERIFY_PREFETCH_ENV,
  RUN_GATE_VERIFY_PREFETCH_ON,
  RUN_OUTPUT_GATE_FILE,
  RUN_VERIFY_LINE_PREFIX,
  RUN_VERIFY_MANIFEST_PATH,
  RUN_VERIFY_OBJECT_PREFIX,
  replayGateRequest,
  type VerifyGateRequest,
  verifyGateRequest,
} from "./containerGateEnv.js";

/** The side files next to a written lineage that go into the candidate (P). */
const CANDIDATE_SIDE_FILES = ["new-papers.json", "code-links.json", "feed.xml"] as const;

const SHA1_RE = /^[0-9a-f]{40}$/;
const THEME_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const PKG_DIR_RE = /^(?:apps|packages)\/[a-z0-9][a-z0-9-]*$/;

/** Why a gate did not produce a verdict (fixed values only, for the summary). */
export const GATE_ERROR_REASONS = [
  "no_output",
  "fetch_failed",
  "tree_mismatch",
  "usage",
  "crashed",
  // #886 review: the unpacked tree is over GATE_TREE_MAX_BYTES
  "too_large",
  // #886 review: restore or a gate command ran past its budget
  "timed_out",
  // #895: the run's egress was not locked before the gate (gate not run)
  "egress_lock_failed",
  // #992: P^..P is not a theme promote (a path outside the theme dirs and the
  // three aggregates, a deletion, no theme file, no readable as_of in P)
  "not_a_promote",
  // #1027: the image form: T's gate code (its drift set) is not the image's,
  // or the image has no valid record of its own code (nothing ran)
  "code_drift",
  // #1027: the image form: T's data/ or schemas/ is not plain files (nothing ran)
  "unsafe_tree",
  // #1044: a verify run: the source release is not a theme candidate on T (a
  // deletion, a path outside the theme dirs and the aggregates, another T, no
  // changed theme file); nothing ran
  "not_a_candidate",
  // #1044: a verify run: a candidate object's bytes are not the ones the
  // source release names (sha256, git blob, size), or the Worker refused one
  "candidate_mismatch",
  // #1044: a verify run: the source release could not be read from the run-result host
  "verify_source_failed",
] as const;
export type GateErrorReason = (typeof GATE_ERROR_REASONS)[number];

/** The gate ids a failure can name (release/gate GateId). */
export const GATE_SUMMARY_IDS = [
  "input",
  "G1",
  "G2",
  "G3",
  "G4",
  "G5",
  "G6",
  "G7",
  "G8",
  "G9",
  "G10",
] as const;

/**
 * Numbers, fixed enums and hex ids only (apps/api run-result.ts
 * `parseGateVerdictSummary` accepts exactly these keys).
 */
export interface GateVerdictSummary {
  verdict: "pass" | "fail" | "error";
  /** #968: the gate's form (`ingest`: T as it is, base = the Publisher's cursor). */
  mode: GateMode;
  /** Number of failures (0 on pass / error). */
  failures: number;
  /** How many of them name a theme (I5). */
  attributed: number;
  /** The first failure's gate, or null. */
  first_failed: (typeof GATE_SUMMARY_IDS)[number] | null;
  changed: boolean | null;
  tree: string | null;
  files_sha256: string | null;
  /**
   * Wall time of the gate after the CLI, ms: fetch + restore + gate when they
   * run in sequence; #918: with an overlapped preparation, the wait for it
   * (0 when it finished during the CLI) + gate.
   */
  ms: number;
  reason: GateErrorReason | null;
  /** #889: T's tarball size (bytes); null when it was not fetched. */
  tarball_bytes: number | null;
  /** #889: the gunzipped tar stream (bytes); null when not counted. */
  unpacked_bytes: number | null;
  /** #889: the tarball download, ms; null when it did not finish. */
  fetch_ms: number | null;
  /** #889: size check + unpack + git add/write-tree/commit-tree, ms. */
  restore_ms: number | null;
  /** #889: release/gate itself, ms; null when it did not run to a verdict. */
  gate_ms: number | null;
  /**
   * #921: T's fetch + restore ran alongside the CLI (false = the sequential
   * path: the start's `overlap: false`, or no preparation could start).
   */
  overlap: boolean;
  /**
   * #921: the overlapped fetch/restore failed (`fetch_failed` / `timed_out`)
   * and ran once more after the CLI; the phase numbers are that second
   * attempt's, and `ms` includes it.
   */
  retried: boolean;
  /**
   * #921: how long the gate waited after the CLI for the overlapped
   * preparation (its first attempt), ms; null on the sequential path, and on
   * any stop before the wait (e.g. `no_output`). So
   * `ms ≈ wait_ms + (retried ? fetch_ms + restore_ms : 0) + gate_ms`, and
   * the overlap saved `fetch_ms + restore_ms - wait_ms` (when not retried).
   */
  wait_ms: number | null;
}

/** #921: how the gate's preparation ran (see GateVerdictSummary). */
export type GateRunShape = Pick<GateVerdictSummary, "overlap" | "retried" | "wait_ms">;

export const SEQUENTIAL_RUN: Readonly<GateRunShape> = Object.freeze({
  overlap: false,
  retried: false,
  wait_ms: null,
});

/** #889: the phases a gate went through (null = not reached / not finished). */
export type GatePhases = Pick<
  GateVerdictSummary,
  "tarball_bytes" | "unpacked_bytes" | "fetch_ms" | "restore_ms" | "gate_ms"
>;

export const NO_PHASES: Readonly<GatePhases> = Object.freeze({
  tarball_bytes: null,
  unpacked_bytes: null,
  fetch_ms: null,
  restore_ms: null,
  gate_ms: null,
});

export class GateInputError extends Error {
  constructor(
    readonly reason: GateErrorReason,
    message: string,
  ) {
    super(message);
  }
}

export function tarballUrl(tip: string): string {
  if (!SHA1_RE.test(tip)) throw new GateInputError("usage", "tip must be 40 hex");
  return `${GATE_TARBALL_ORIGIN}${GATE_REPOSITORY}/tar.gz/${tip}`;
}

/** Streams the tarball to `dest` (no redirect, 200 only, size-capped). Returns its size. */
export async function downloadTarball(
  url: string,
  dest: string,
  fetchImpl: typeof fetch = fetch,
  opts: { maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<number> {
  const max = opts.maxBytes ?? GATE_TARBALL_MAX_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? GATE_TARBALL_TIMEOUT_MS);
  // #918: the caller can abandon the download (the CLI wrote nothing).
  let cancelled = false;
  const onCancel = () => {
    cancelled = true;
    controller.abort();
  };
  if (opts.signal?.aborted) onCancel();
  else opts.signal?.addEventListener("abort", onCancel, { once: true });
  const fd = openSync(dest, "w", 0o600);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    if (res.status !== 200 || res.body === null) {
      await res.body?.cancel().catch(() => undefined);
      throw new GateInputError("fetch_failed", `tarball GET answered ${res.status}`);
    }
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        throw new GateInputError("fetch_failed", "tarball larger than the cap");
      }
      writeSync(fd, value);
    }
    return total;
  } catch (e) {
    if (e instanceof GateInputError) throw e;
    throw new GateInputError(
      "fetch_failed",
      `tarball GET failed (${cancelled ? "cancelled" : controller.signal.aborted ? "timed out" : (e as Error).name})`,
    );
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onCancel);
    closeSync(fd);
  }
}

const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "paperpilot-gate",
  GIT_AUTHOR_EMAIL: "gate@paperpilot.invalid",
  GIT_COMMITTER_NAME: "paperpilot-gate",
  GIT_COMMITTER_EMAIL: "gate@paperpilot.invalid",
  GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
};

/** Milliseconds left until `deadline` (at least 1: spawnSync treats 0 as "no timeout"). */
function remaining(deadline: number, now: () => number = Date.now): number {
  return Math.max(1, deadline - now());
}

/** At most this much stdout / stderr of a restore command is kept. */
const RESTORE_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Runs one restore command until `deadline`. #918: asynchronous (the
 * restore runs while the theme CLI does, and the wrapper's event loop must
 * keep forwarding signals); killed at the deadline (`timed_out`) or when
 * `signal` aborts (`fetch_failed`, the preparation was abandoned). #921:
 * `nice` > 0 runs it as `nice -n <nice> <cmd>` (`nice` execs the command, so
 * the killed pid is the command's own).
 */
function run(
  cmd: string,
  args: readonly string[],
  cwd: string,
  deadline: number,
  signal?: AbortSignal,
  nice = 0,
): Promise<{ code: number; out: string; err: string }> {
  if (Date.now() >= deadline) {
    return Promise.reject(
      new GateInputError("timed_out", `${cmd} ${args[0] ?? ""}: the restore budget is spent`),
    );
  }
  if (signal?.aborted) {
    return Promise.reject(new GateInputError("fetch_failed", `${cmd} ${args[0] ?? ""}: cancelled`));
  }
  return new Promise((done, reject) => {
    const argv = nice > 0 ? ["-n", String(nice), cmd, ...args] : [...args];
    const child = spawnChild(nice > 0 ? "nice" : cmd, argv, {
      cwd,
      env: { ...process.env, ...GIT_ENV },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let kept = 0;
    let overflow = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    const kill = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, remaining(deadline));
    const onCancel = () => {
      cancelled = true;
      kill();
    };
    signal?.addEventListener("abort", onCancel, { once: true });
    const keep = (into: Buffer[]) => (chunk: Buffer) => {
      kept += chunk.byteLength;
      if (kept > RESTORE_OUTPUT_MAX_BYTES) {
        overflow = true;
        kill();
      } else into.push(chunk);
    };
    child.stdout?.on("data", keep(out));
    child.stderr?.on("data", keep(err));
    const finish = (code: number, spawnError: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCancel);
      if (timedOut) {
        reject(
          new GateInputError("timed_out", `${cmd} ${args[0] ?? ""} ran past the restore budget`),
        );
      } else if (cancelled) {
        reject(new GateInputError("fetch_failed", `${cmd} ${args[0] ?? ""}: cancelled`));
      } else {
        done({
          code: overflow || spawnError !== null ? 1 : code,
          out: Buffer.concat(out).toString("utf-8").trim(),
          err: spawnError ?? Buffer.concat(err).toString("utf-8").trim(),
        });
      }
    };
    child.on("error", (e) => finish(1, e.message));
    child.on("close", (code) => finish(code ?? 1, null));
  });
}

/**
 * #886 review: gunzips the tarball without writing it, counting the tar
 * stream's bytes (an upper bound of what `tar` extracts); refuses it once
 * the count passes `maxBytes` (`too_large`), or at `deadline` (`timed_out`),
 * before anything is unpacked. Returns the count.
 */
export async function checkUnpackedSize(
  tarball: string,
  maxBytes: number = GATE_TREE_MAX_BYTES,
  deadline: number = Date.now() + GATE_RESTORE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<number> {
  return await new Promise<number>((resolveSize, reject) => {
    let total = 0;
    let settled = false;
    const src = createReadStream(tarball);
    const gunzip = createGunzip();
    const onCancel = () => finish(new GateInputError("fetch_failed", "unpacking cancelled"));
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCancel);
      src.destroy();
      gunzip.destroy();
      if (err) reject(err);
      else resolveSize(total);
    };
    const timer = setTimeout(
      () => finish(new GateInputError("timed_out", "unpacking the tarball ran past the budget")),
      remaining(deadline),
    );
    gunzip.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        finish(new GateInputError("too_large", `the unpacked tree is over ${maxBytes} bytes`));
      }
    });
    gunzip.on("end", () => finish(null));
    gunzip.on("error", (e) =>
      finish(new GateInputError("fetch_failed", `tarball is not gzip: ${e.message}`)),
    );
    src.on("error", (e) => finish(new GateInputError("fetch_failed", e.message)));
    // #918: an abandoned preparation stops here too.
    if (signal?.aborted) onCancel();
    else signal?.addEventListener("abort", onCancel, { once: true });
    src.pipe(gunzip);
  });
}

/**
 * Unpacks T's tarball into `<parent>/repo`, requires its git tree id to be
 * `expectedTree`, and commits it once (no parent). Returns the repository
 * and the commit S. The unpacked files are removed afterwards (the gate
 * works in its own worktree of S). #886 review: every step runs before
 * `deadline` (`timed_out`); call `checkUnpackedSize` first. #918:
 * asynchronous, and abandoned when `signal` aborts.
 *
 * #918: the repository writes its loose objects uncompressed
 * (`core.looseCompression 0`, zlib level 0): `git add` of the ~350 MB tree
 * spent most of its time compressing (Mac, develop's tarball: 4.1 s → 2.3 s),
 * and the gate's worktree checkout no longer inflates. An object's id is the
 * SHA-1 of its uncompressed content, so `write-tree` (and the tree check) is
 * unchanged. `gc.auto 0`: no automatic repack during the gate.
 *
 * #921: `nice` > 0 runs every tar / git command at that niceness (the
 * overlapped preparation, so it does not take CPU from the theme CLI).
 */
export async function restoreTipRepo(
  parent: string,
  tarball: string,
  expectedTree: string,
  tip: string,
  deadline: number = Date.now() + GATE_RESTORE_TIMEOUT_MS,
  signal?: AbortSignal,
  nice = 0,
  /**
   * #968: unpack into the repository an earlier call made under the same
   * `parent` (its objects stay; the index is replaced by this tree). The
   * ingest gate restores the cursor's tree and then T's into one repository.
   */
  reuse = false,
): Promise<{ repo: string; commit: string }> {
  const repo = join(parent, "repo");
  if (reuse !== existsSync(join(repo, ".git"))) {
    throw new Error(reuse ? "no repository to reuse" : "the repository already exists");
  }
  mkdirSync(repo, { recursive: true });
  const untar = await run(
    "tar",
    ["-xzf", tarball, "-C", repo, "--strip-components=1", "--no-same-owner"],
    parent,
    deadline,
    signal,
    nice,
  );
  if (untar.code !== 0) throw new GateInputError("fetch_failed", `tar: ${untar.err.slice(0, 200)}`);
  for (const args of [
    ...(reuse
      ? []
      : [
          ["init", "-q"],
          ["config", "core.autocrlf", "false"],
          ["config", "core.fileMode", "true"],
          ["config", "core.symlinks", "true"],
          ["config", "commit.gpgsign", "false"],
          ["config", "core.looseCompression", "0"],
          ["config", "gc.auto", "0"],
        ]),
    ["add", "-A", "-f", "."],
  ]) {
    const r = await run("git", args, repo, deadline, signal, nice);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  }
  const tree = (await run("git", ["write-tree"], repo, deadline, signal, nice)).out;
  if (tree !== expectedTree) {
    throw new GateInputError(
      "tree_mismatch",
      `the tarball's tree ${tree} is not the start body's tree ${expectedTree}`,
    );
  }
  const commit = (
    await run(
      "git",
      ["commit-tree", tree, "-m", `paperpilot gate input: the tree of ${tip}`],
      repo,
      deadline,
      signal,
      nice,
    )
  ).out;
  if (!SHA1_RE.test(commit)) throw new Error("git commit-tree gave no commit");
  // The links of linkWorkspaceDeps (worktrees read the common info/exclude).
  if (!reuse) appendFileSync(join(repo, ".git", "info", "exclude"), "\nnode_modules\n");
  // Free the disk: only the objects are needed from here on.
  for (const name of readdirSync(repo)) {
    if (name !== ".git") rmSync(join(repo, name), { recursive: true, force: true });
  }
  await run("git", ["update-ref", "refs/heads/gate-input", commit], repo, deadline, signal, nice);
  return { repo, commit };
}

/** Workspace package dirs (`apps/x`, `packages/y`) of `root` that have a package.json. */
function workspaceDirs(root: string): string[] {
  const out: string[] = [];
  for (const top of ["apps", "packages"]) {
    const base = join(root, top);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base)) {
      if (existsSync(join(base, name, "package.json"))) out.push(`${top}/${name}`);
    }
  }
  return out.sort();
}

function packageName(dir: string): string | null {
  try {
    const name = (
      JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")) as { name?: unknown }
    ).name;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

/**
 * Links the image's install (`appRoot`) into a gated tree, like the system
 * tests' sandbox: `<tree>/node_modules` → the image's root `node_modules`;
 * each workspace package gets a real `node_modules` directory whose entries
 * link to the image's copies, except the workspace packages, which link to
 * the TREE's own package directory. Idempotent (an existing
 * `node_modules` is left alone).
 */
export function linkWorkspaceDeps(appRoot: string, tree: string): void {
  if (!existsSync(join(tree, "package.json"))) return;
  const rootNm = join(tree, "node_modules");
  if (!existsSync(rootNm) && existsSync(join(appRoot, "node_modules"))) {
    symlinkSync(realpathSync(join(appRoot, "node_modules")), rootNm);
  }
  const local = new Map<string, string>();
  for (const dir of workspaceDirs(tree)) {
    const name = packageName(join(tree, dir));
    if (name !== null) local.set(name, join(tree, dir));
  }
  for (const dir of workspaceDirs(tree)) {
    const real = join(appRoot, dir, "node_modules");
    const nm = join(tree, dir, "node_modules");
    if (!existsSync(real) || existsSync(nm)) continue;
    mkdirSync(nm, { recursive: true });
    for (const name of readdirSync(real)) {
      if (name.startsWith(".")) continue;
      if (name.startsWith("@")) {
        mkdirSync(join(nm, name), { recursive: true });
        for (const sub of readdirSync(join(real, name))) {
          const full = `${name}/${sub}`;
          symlinkSync(local.get(full) ?? realpathSync(join(real, name, sub)), join(nm, name, sub));
        }
      } else {
        symlinkSync(local.get(name) ?? realpathSync(join(real, name)), join(nm, name));
      }
    }
  }
}

/** #1061: the most vitest workers G8 gets in the Container (memory bound, see design 57 §19.7.6). */
export const GATE_VITEST_MAX_WORKERS = 4;

const readCgroupFile = (read: (path: string) => string, path: string): string | null => {
  try {
    const text = read(path).trim();
    return /^[0-9a-z -]{1,40}$/.test(text) ? text : null;
  } catch {
    return null;
  }
};

/**
 * #1061: the CPUs the cgroup lets this process use, in whole CPUs (floor):
 * v2 `cpu.max` (`<quota|max> <period>`), else v1 `cfs_quota_us` /
 * `cfs_period_us` (-1 = no quota). `Infinity` = readable, no quota; null =
 * neither file is readable or the content is not that shape.
 */
export function cgroupCpuLimit(
  read: (path: string) => string = (p) => readFileSync(p, "utf-8"),
): number | null {
  const whole = (quota: string, period: string): number | null => {
    if (!/^[1-9][0-9]{0,12}$/.test(period)) return null;
    if (quota === "max" || quota === "-1") return Number.POSITIVE_INFINITY;
    if (!/^[1-9][0-9]{0,12}$/.test(quota)) return null;
    return Math.floor(Number(quota) / Number(period));
  };
  const v2 = readCgroupFile(read, "/sys/fs/cgroup/cpu.max");
  if (v2 !== null) {
    const m = /^(max|[0-9]+) ([0-9]+)$/.exec(v2);
    return m === null ? null : whole(m[1]!, m[2]!);
  }
  const quota = readCgroupFile(read, "/sys/fs/cgroup/cpu/cpu.cfs_quota_us");
  const period = readCgroupFile(read, "/sys/fs/cgroup/cpu/cpu.cfs_period_us");
  return quota === null || period === null ? null : whole(quota, period);
}

/**
 * #1061: how many vitest workers the Container gate gives G8: the usable
 * CPUs — the smaller of what node may run on (`os.availableParallelism`:
 * the affinity mask; node 24 also folds the cgroup quota in) and the cgroup
 * quota — at most {@link GATE_VITEST_MAX_WORKERS}. null = leave vitest's own
 * default (`max(cpus - 1, 1)`, what every gate used before #1061): when the
 * cgroup cannot be read, node's count is not a positive integer, or fewer
 * than 2 CPUs are usable.
 */
export function gateVitestWorkers(
  read: (path: string) => string = (p) => readFileSync(p, "utf-8"),
  cpusOf: () => number = availableParallelism,
): number | null {
  const limit = cgroupCpuLimit(read);
  if (limit === null) return null;
  let cpus: number;
  try {
    cpus = cpusOf();
  } catch {
    return null;
  }
  if (!Number.isInteger(cpus) || cpus < 1) return null;
  const n = Math.min(cpus, limit, GATE_VITEST_MAX_WORKERS);
  return n >= 2 ? n : null;
}

/** #1061: the worker count G8's vitest uses: ours, else vitest's own rule; null = unknown. */
export function effectiveVitestWorkers(
  workers: number | null,
  cpusOf: () => number = availableParallelism,
): number | null {
  if (workers !== null) return workers;
  try {
    const n = cpusOf();
    return Number.isInteger(n) && n > 0 ? Math.max(n - 1, 1) : null;
  } catch {
    return null;
  }
}

/**
 * #1033: one log line naming the compute the gate phase sees, to compare
 * Container instance sizes (standard-1 vs standard-3). `cpus` is what node
 * reports (`os.availableParallelism`), `cpu.max` the cgroup quota as the
 * kernel wrote it (v2 `cpu.max`, v1 `cfs_quota_us cfs_period_us`; `n/a` when
 * unreadable), `vitest_workers` the worker count G8's `vitest run` uses
 * (#1061: {@link gateVitestWorkers}, `from=cgroup`; else vitest 4's default
 * `max(cpus - 1, 1)`, `from=vitest` — no `maxWorkers` is configured
 * anywhere). Numbers only, no env dump, and it never throws: a failed read
 * prints `n/a`.
 */
export function gateComputeLine(
  read: (path: string) => string = (p) => readFileSync(p, "utf-8"),
  cpusOf: () => number = availableParallelism,
  workers: number | null = gateVitestWorkers(read, cpusOf),
): string {
  let cpus: number | null = null;
  try {
    const n = cpusOf();
    if (Number.isInteger(n) && n > 0) cpus = n;
  } catch {
    cpus = null;
  }
  let cpuMax = readCgroupFile(read, "/sys/fs/cgroup/cpu.max");
  if (cpuMax === null) {
    const quota = readCgroupFile(read, "/sys/fs/cgroup/cpu/cpu.cfs_quota_us");
    const period = readCgroupFile(read, "/sys/fs/cgroup/cpu/cpu.cfs_period_us");
    cpuMax = quota !== null && period !== null ? `${quota} ${period}` : null;
  }
  const used = effectiveVitestWorkers(workers, () => cpus ?? Number.NaN);
  const from = workers !== null ? "cgroup" : "vitest";
  return `container-gate: compute cpus=${cpus ?? "n/a"} cpu.max=${cpuMax ?? "n/a"} vitest_workers=${used ?? "n/a"} from=${from}\n`;
}

/** How the Container runs one gate command (see the module comment); null = refused. */
export function mapGateCommand(
  argv: readonly string[],
  cwd: string,
  appRoot: string,
  nodePath: string = process.execPath,
): { bin: string; args: string[]; cwd: string } | "skip" | null {
  const a = [...argv];
  if (a.join(" ") === "pnpm install --frozen-lockfile --offline") return "skip";
  if (a[0] === "pnpm" && a[1] === "exec" && a[2] === "tsx" && a.length >= 4) {
    return { bin: nodePath, args: ["--import", "tsx", ...a.slice(3)], cwd };
  }
  if (
    a[0] === "pnpm" &&
    a[1] === "--dir" &&
    typeof a[2] === "string" &&
    PKG_DIR_RE.test(a[2]) &&
    a[3] === "exec" &&
    a[4] === "vitest"
  ) {
    return {
      bin: nodePath,
      args: [join(appRoot, "node_modules", "vitest", "vitest.mjs"), ...a.slice(5)],
      cwd: join(cwd, a[2]),
    };
  }
  return null;
}

/**
 * #886 re-review (low): the supervisor each gate command runs under. It
 * starts the command DETACHED (its own process group) and, at the budget,
 * kills the whole group (`kill(-pid)`), so the vitest/tsc workers a command
 * forked die with it; once the command exits it kills the group too (no
 * orphan outlives its command). It reports on fd 3: `timeout`, `exit` or
 * `error:<message>`. argv: `<ms> <bin> <args…>`.
 */
export const GATE_GROUP_SUPERVISOR = `
const { spawn } = require("node:child_process");
const { writeSync } = require("node:fs");
const [ms, bin, ...args] = process.argv.slice(1);
const say = (s) => { try { writeSync(3, s); } catch {} };
let timedOut = false;
let child;
const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
try {
  child = spawn(bin, args, { detached: true, stdio: ["ignore", 2, 2] });
} catch (e) { say("error:" + e.message); process.exit(127); }
const timer = setTimeout(() => { timedOut = true; killGroup(); }, Number(ms));
child.on("error", (e) => { clearTimeout(timer); say("error:" + e.message); process.exit(127); });
child.on("exit", (code) => {
  clearTimeout(timer);
  killGroup();
  say(timedOut ? "timeout" : "exit");
  process.exit(timedOut ? 124 : code === null ? 1 : code);
});
`;

/** Extra time the supervisor itself gets past the budget before spawnSync kills it. */
const SUPERVISOR_GRACE_MS = 10_000;

/**
 * Runs `bin args` under `GATE_GROUP_SUPERVISOR` until `deadline`: the
 * command's whole process group is killed at the deadline.
 */
export function runGroupKilled(
  bin: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; deadline: number; nodePath?: string },
): { exitCode: number; timedOut: boolean; error: string | null } {
  const ms = remaining(opts.deadline);
  const r = spawnSync(
    opts.nodePath ?? process.execPath,
    ["-e", GATE_GROUP_SUPERVISOR, "--", String(ms), bin, ...args],
    {
      cwd: opts.cwd,
      stdio: ["ignore", 2, 2, "pipe"],
      env: opts.env,
      timeout: ms + SUPERVISOR_GRACE_MS,
      killSignal: "SIGKILL",
    },
  );
  const said = String(r.output?.[3] ?? "");
  if (said === "timeout" || (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    return { exitCode: 124, timedOut: true, error: null };
  }
  if (r.error) return { exitCode: 127, timedOut: false, error: r.error.message };
  if (said.startsWith("error:")) return { exitCode: 127, timedOut: false, error: said.slice(6) };
  return { exitCode: r.status ?? 1, timedOut: false, error: null };
}

/**
 * #1202: {@link runGroupKilled} without blocking the wrapper (the private form
 * runs G6 beside G8): the same supervisor, budget, process group and answers.
 */
export function runGroupKilledAsync(
  bin: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; deadline: number; nodePath?: string },
): Promise<{ exitCode: number; timedOut: boolean; error: string | null }> {
  const ms = remaining(opts.deadline);
  return new Promise((done) => {
    const child = spawnChild(
      opts.nodePath ?? process.execPath,
      ["-e", GATE_GROUP_SUPERVISOR, "--", String(ms), bin, ...args],
      { cwd: opts.cwd, stdio: ["ignore", 2, 2, "pipe"], env: opts.env },
    );
    let said = "";
    let late = false;
    child.stdio[3]?.on("data", (b: Buffer) => {
      if (said.length < 4096) said += b.toString("utf-8");
    });
    const timer = setTimeout(() => {
      late = true;
      child.kill("SIGKILL");
    }, ms + SUPERVISOR_GRACE_MS);
    let settled = false;
    const finish = (r: { exitCode: number; timedOut: boolean; error: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(r);
    };
    child.on("error", (e) => finish({ exitCode: 127, timedOut: false, error: e.message }));
    child.on("close", (code) => {
      if (late || said === "timeout") finish({ exitCode: 124, timedOut: true, error: null });
      else if (said.startsWith("error:"))
        finish({ exitCode: 127, timedOut: false, error: said.slice(6) });
      else finish({ exitCode: code ?? 1, timedOut: false, error: null });
    });
  });
}

/**
 * #895: the env of a gate command in the Container: promote's child env
 * minus every `PAPERPILOT_*` name. The wrapper's env is a RUN's env
 * (apps/api container-env.ts: the global Pacer URL + token, key
 * placeholders, feature switches, `PAPERPILOT_RUN_*`); the gate's data tests
 * read those (`pacerFromEnv`, LLM keys) and then reserved S2 sends at the
 * Pacer and ran past their timeouts (gate-ss-202612232207, G8). On GitHub
 * the gate's commands run in steps that set none of them; this makes the
 * Container match.
 */
export function gateCommandEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(promoteChildEnv(env))) {
    if (!name.startsWith("PAPERPILOT_")) out[name] = value;
  }
  return out;
}

/**
 * #1061: the env of one gate command: {@link gateCommandEnv}, and for G8's
 * data-test commands (exactly `dataOnlyTestCommand`, nothing else) vitest's
 * own `VITEST_MAX_WORKERS` = `workers` ({@link gateVitestWorkers}). No other
 * command gets it, and an inherited value never reaches any command: with
 * `workers` null every command runs on vitest's default as before #1061.
 * The command line, the files and their order do not change.
 */
export function gateCommandEnvFor(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  workers: number | null,
): NodeJS.ProcessEnv {
  const out = gateCommandEnv(env);
  delete out.VITEST_MAX_WORKERS;
  if (workers !== null && isDataOnlyTestCommand(argv)) out.VITEST_MAX_WORKERS = String(workers);
  return out;
}

/**
 * The gate's spawner in the Container (stdout → stderr; never a secret:
 * promote's env filter, and no `PAPERPILOT_*`: #895). #886 review: each command is killed at `deadline`
 * (the gate's own budget); `timedOut()` then says so, and the caller
 * reports no verdict. #886 re-review: as a process group (the command's
 * own children die with it).
 */
export function containerGateSpawn(
  appRoot: string,
  write: (line: string) => void = (line) => process.stderr.write(line),
  deadline: number = Date.now() + GATE_RUN_TIMEOUT_MS,
  /** #1061: G8's vitest workers (null = vitest's default). */
  vitestWorkers: number | null = gateVitestWorkers(),
): SpawnFn & { timedOut: () => boolean } {
  let timedOut = false;
  const spawn = ((argv, { cwd }) => {
    if (timedOut || Date.now() >= deadline) {
      timedOut = true;
      write(
        `container-gate: the gate's budget is spent; not running ${argv.slice(0, 4).join(" ")}\n`,
      );
      return { exitCode: 124 };
    }
    linkWorkspaceDeps(appRoot, cwd);
    const m = mapGateCommand(argv, cwd, appRoot);
    if (m === "skip") return { exitCode: 0 };
    if (m === null) {
      write(`container-gate: refusing to run ${argv.slice(0, 4).join(" ")} (not a gate command)\n`);
      return { exitCode: 127 };
    }
    const r = runGroupKilled(m.bin, m.args, {
      cwd: m.cwd,
      env: gateCommandEnvFor(argv, process.env, vitestWorkers),
      deadline,
    });
    if (r.timedOut) {
      timedOut = true;
      write(
        `container-gate: ${argv.slice(0, 4).join(" ")} ran past the gate's budget (process group killed)\n`,
      );
      return { exitCode: 124 };
    }
    if (r.error !== null) {
      write(`container-gate: cannot start ${m.bin}: ${r.error}\n`);
      return { exitCode: 127 };
    }
    return { exitCode: r.exitCode };
  }) as SpawnFn & { timedOut: () => boolean };
  spawn.timedOut = () => timedOut;
  return spawn;
}

/**
 * #1202: {@link containerGateSpawn} for the private form's commands that run
 * side by side. Same command mapping, env, workers, process group and budget;
 * an unknown command is refused the same way.
 */
export function containerBesideSpawn(
  appRoot: string,
  write: (line: string) => void = (line) => process.stderr.write(line),
  deadline: number = Date.now() + GATE_RUN_TIMEOUT_MS,
  vitestWorkers: number | null = gateVitestWorkers(),
): BesideSpawnFn & { timedOut: () => boolean } {
  let timedOut = false;
  const spawn = (async (argv, { cwd }) => {
    if (timedOut || Date.now() >= deadline) {
      timedOut = true;
      write(
        `container-gate: the gate's budget is spent; not running ${argv.slice(0, 4).join(" ")}\n`,
      );
      return { exitCode: 124 };
    }
    linkWorkspaceDeps(appRoot, cwd);
    const m = mapGateCommand(argv, cwd, appRoot);
    if (m === "skip") return { exitCode: 0 };
    if (m === null) {
      write(`container-gate: refusing to run ${argv.slice(0, 4).join(" ")} (not a gate command)\n`);
      return { exitCode: 127 };
    }
    const r = await runGroupKilledAsync(m.bin, m.args, {
      cwd: m.cwd,
      env: gateCommandEnvFor(argv, process.env, vitestWorkers),
      deadline,
    });
    if (r.timedOut) {
      timedOut = true;
      write(
        `container-gate: ${argv.slice(0, 4).join(" ")} ran past the gate's budget (process group killed)\n`,
      );
      return { exitCode: 124 };
    }
    if (r.error !== null) {
      write(`container-gate: cannot start ${m.bin}: ${r.error}\n`);
      return { exitCode: 127 };
    }
    return { exitCode: r.exitCode };
  }) as BesideSpawnFn & { timedOut: () => boolean };
  spawn.timedOut = () => timedOut;
  return spawn;
}

/**
 * The candidate of a written lineage: `<dir>/data/published/themes/<slug>/`
 * with the lineage (as `lineage.json`) and the side files beside it.
 */
export function gateCandidate(
  writtenLineage: string,
  slug: string,
  parent: string,
): { candidateDir: string; allowed: string } {
  if (!THEME_SLUG_RE.test(slug)) throw new GateInputError("no_output", "bad theme slug");
  const st = lstatSync(writtenLineage);
  if (!st.isFile()) throw new GateInputError("no_output", "the written lineage is not a file");
  const candidateDir = join(parent, "candidate");
  const allowed = `data/published/themes/${slug}`;
  const dir = join(candidateDir, allowed);
  mkdirSync(dir, { recursive: true });
  cpSync(writtenLineage, join(dir, "lineage.json"));
  const from = dirname(resolve(writtenLineage));
  for (const name of CANDIDATE_SIDE_FILES) {
    if (name === basename(writtenLineage)) continue;
    const p = join(from, name);
    if (existsSync(p) && lstatSync(p).isFile()) cpSync(p, join(dir, name));
  }
  return { candidateDir, allowed };
}

/** The summary of a verdict (or of why there is none). */
export function gateVerdictSummary(
  verdict: GateVerdict | null,
  ms: number,
  reason: GateErrorReason | null,
  phases: Readonly<GatePhases> = NO_PHASES,
  shape: Readonly<GateRunShape> = SEQUENTIAL_RUN,
  /** #968: the form the run asked for (a verdict's own `mode` wins). */
  mode: GateMode = "publish",
): GateVerdictSummary {
  const int = (v: number | null) => (v === null ? null : Math.max(0, Math.round(v)));
  const first = verdict?.failures[0]?.gate ?? null;
  return {
    verdict: verdict === null ? "error" : verdict.verdict,
    mode: verdict?.mode ?? mode,
    failures: verdict?.failures.length ?? 0,
    attributed: verdict?.failures.filter((f) => f.slug !== null).length ?? 0,
    first_failed:
      first !== null && (GATE_SUMMARY_IDS as readonly string[]).includes(first)
        ? (first as GateVerdictSummary["first_failed"])
        : null,
    changed: verdict?.changed ?? null,
    tree: verdict?.tree ?? null,
    files_sha256: verdict?.files_sha256 ?? null,
    ms: Math.max(0, Math.round(ms)),
    reason: verdict === null ? (reason ?? "crashed") : null,
    tarball_bytes: int(phases.tarball_bytes),
    unpacked_bytes: int(phases.unpacked_bytes),
    fetch_ms: int(phases.fetch_ms),
    restore_ms: int(phases.restore_ms),
    gate_ms: int(phases.gate_ms),
    overlap: shape.overlap,
    retried: shape.overlap && shape.retried,
    wait_ms: shape.overlap ? int(shape.wait_ms) : null,
  };
}

/**
 * #890 (design 57 §12 PR8d): what the wrapper uploads for a shadow release
 * version of a PASSING verdict: the bytes of every served path of the gated
 * tree (by sha256) and the draft of the manifest (apps/api run-release.ts
 * `parseReleaseDraft` accepts exactly these keys).
 */
export interface ReleaseBundle {
  objects: Array<{ sha256: string; bytes: Buffer }>;
  draft: {
    schema: "pipeline-release-draft-v1";
    tip: string;
    tree: string;
    files_sha256: string;
    files: Record<string, string>;
    inputs: Record<string, string>;
    as_of: string;
    as_of_inputs: { event_time: string; tip_as_of: string | null };
    removed: string[];
  };
}

function gitBytes(repo: string, args: readonly string[], deadline: number): Buffer {
  if (Date.now() >= deadline) throw new GateInputError("timed_out", "the release budget is spent");
  const r = spawnSync("git", args as string[], {
    cwd: repo,
    env: { ...process.env, ...GIT_ENV },
    maxBuffer: 64 * 1024 * 1024,
    timeout: remaining(deadline),
    killSignal: "SIGKILL",
  });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
    throw new GateInputError("timed_out", `git ${args[0] ?? ""} ran past the release budget`);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${String(r.stderr ?? "").trim()}`);
  return r.stdout as Buffer;
}

/**
 * #890: reads the release of a passing verdict back from the restored
 * repository's object store (the gate staged the gated tree there; its
 * worktree is gone but the objects stay): every served path of
 * `verdict.files` must be a 100644 blob of `verdict.tree` whose bytes hash
 * to the verdict's sha256 (git's blob id is checked too), and the
 * `data/config/**` blobs of that tree are the manifest's `inputs`. Throws
 * when the tree does not hold exactly what the verdict says.
 */
export function buildReleaseBundle(
  repo: string,
  verdict: GateVerdict,
  tip: string,
  deadline: number = Date.now() + GATE_RESTORE_TIMEOUT_MS,
): ReleaseBundle {
  if (
    verdict.verdict !== "pass" ||
    verdict.tree === null ||
    verdict.files === null ||
    verdict.files_sha256 === null ||
    verdict.as_of === null ||
    verdict.as_of_inputs === null ||
    verdict.removed === null
  )
    throw new Error("only a passing verdict has a release");
  const listing = gitBytes(repo, ["ls-tree", "-r", "-z", "--full-tree", verdict.tree], deadline)
    .toString("utf-8")
    .split("\0")
    .filter((l) => l !== "");
  const entries = new Map<string, { mode: string; type: string; sha: string }>();
  for (const line of listing) {
    const tab = line.indexOf("\t");
    const [mode, type, sha] = line.slice(0, tab).split(" ");
    entries.set(line.slice(tab + 1), { mode: mode!, type: type!, sha: sha! });
  }
  const objects = new Map<string, Buffer>();
  for (const [path, sha256] of Object.entries(verdict.files)) {
    const e = entries.get(path);
    if (e === undefined || e.type !== "blob" || e.mode !== "100644")
      throw new Error(`${path} is not a 100644 blob of the gated tree`);
    const bytes = gitBytes(repo, ["cat-file", "blob", e.sha], deadline);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256)
      throw new Error(`${path}: the gated tree's bytes are not the verdict's`);
    const blob = createHash("sha1")
      .update(`blob ${bytes.byteLength}\0`)
      .update(bytes)
      .digest("hex");
    if (blob !== e.sha) throw new Error(`${path}: git blob id mismatch`);
    objects.set(sha256, bytes);
  }
  const inputs: Record<string, string> = {};
  for (const [path, e] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (path.startsWith("data/config/") && e.type === "blob") inputs[path] = e.sha;
  }
  const files: Record<string, string> = {};
  for (const path of Object.keys(verdict.files).sort()) files[path] = verdict.files[path]!;
  return {
    objects: [...objects].map(([sha256, bytes]) => ({ sha256, bytes })),
    draft: {
      schema: "pipeline-release-draft-v1",
      tip,
      tree: verdict.tree,
      files_sha256: verdict.files_sha256,
      files,
      inputs,
      as_of: verdict.as_of,
      as_of_inputs: {
        event_time: verdict.as_of_inputs.event_time,
        tip_as_of: verdict.as_of_inputs.tip_as_of,
      },
      removed: [...verdict.removed],
    },
  };
}

/**
 * #1202 (design 58 §8.3): what a passing private run leaves: the files of its
 * one theme. Not a release: another schema, no aggregates, no gated tree, so
 * `parseReleaseDraft`, the verify source and the Publisher's manifest check
 * all refuse it. Where it is stored is design 58 row 5c.
 */
export const PRIVATE_RESULT_SCHEMA = "paperpilot-private-result-v1";
export interface PrivateResult {
  objects: Array<{ sha256: string; bytes: Buffer }>;
  manifest: {
    schema: typeof PRIVATE_RESULT_SCHEMA;
    /** The base of the gate = the commit the image was built from. */
    image_commit: string;
    /** Every file of the theme directory → its sha256. */
    files: Record<string, string>;
    as_of: string;
    gates: GateVerdict["gates"];
  };
}

/** The private result of a passing verdict on `imageCommit`; `themeDir` = the candidate's directory. */
export function buildPrivateResult(
  repo: string,
  verdict: GateVerdict,
  imageCommit: string,
  themeDir: string,
): PrivateResult {
  const release = buildReleaseBundle(repo, verdict, imageCommit);
  const files = Object.fromEntries(
    Object.entries(release.draft.files).filter(([path]) => path.startsWith(`${themeDir}/`)),
  );
  const shas = new Set(Object.values(files));
  if (shas.size === 0) throw new Error(`the gated tree has no file in ${themeDir}`);
  return {
    objects: release.objects.filter((o) => shas.has(o.sha256)),
    manifest: {
      schema: PRIVATE_RESULT_SCHEMA,
      image_commit: imageCommit,
      files,
      as_of: release.draft.as_of,
      gates: verdict.gates,
    },
  };
}

/** #918: the result of fetching and restoring T (never a rejection). */
export type TipPreparationOutcome =
  | { ok: true; repo: string; commit: string; phases: GatePhases }
  | { ok: false; error: unknown; phases: GatePhases };

/**
 * #918: a running fetch + restore of T, started before (or while) the theme
 * CLI runs. `outcome` never rejects; `abort()` abandons the download, the
 * size check and the restore commands (killed); `dir` is the preparation's
 * own directory (the caller removes it after `outcome` settled).
 */
export interface TipPreparation {
  readonly outcome: Promise<TipPreparationOutcome>;
  readonly dir: string;
  abort(): void;
  /** #921: ends a pending start delay now (the gate is waiting: the CLI is done). */
  hurry?(): void;
}

export interface TipPreparationOptions {
  request: { tip: string; tree: string };
  /** Parent of the preparation's own temporary directory. */
  workParent: string;
  fetchImpl?: typeof fetch;
  /** Budgets (defaults GATE_TARBALL_TIMEOUT_MS / GATE_TREE_MAX_BYTES / GATE_RESTORE_TIMEOUT_MS). */
  limits?: { fetchTimeoutMs?: number; treeMaxBytes?: number; restoreTimeoutMs?: number };
  /**
   * #921: wait this long before the fetch (the wrapper: GATE_PREPARATION_DELAY_MS
   * after the CLI's launch, while it loads its model). `abort()` ends the wait.
   */
  startDelayMs?: number;
  /** #921: run tar / git at GATE_PREPARATION_NICE (the wrapper's overlapped start). */
  lowPriority?: boolean;
  now?: () => number;
  log?: (line: string) => void;
}

/** #921: the wrapper's overlapped start (delayed, low priority). */
export const OVERLAPPED_PREPARATION: Readonly<
  Pick<TipPreparationOptions, "startDelayMs" | "lowPriority">
> = Object.freeze({ startDelayMs: GATE_PREPARATION_DELAY_MS, lowPriority: true });

/**
 * #921: resolves after `ms` or when `hurry` aborts, or rejects
 * (`fetch_failed`, cancelled) when `signal` aborts.
 */
function abortableDelay(ms: number, signal: AbortSignal, hurry: AbortSignal): Promise<void> {
  return new Promise((done, reject) => {
    const cancelled = () => new GateInputError("fetch_failed", "cancelled before the fetch");
    if (signal.aborted) {
      reject(cancelled());
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      hurry.removeEventListener("abort", onHurry);
    };
    const onAbort = () => {
      cleanup();
      reject(cancelled());
    };
    const onHurry = () => {
      cleanup();
      done();
    };
    const timer = setTimeout(onHurry, ms);
    signal.addEventListener("abort", onAbort, { once: true });
    if (hurry.aborted) onHurry();
    else hurry.addEventListener("abort", onHurry, { once: true });
  });
}

/**
 * #918: starts fetching T's tarball and restoring T (`downloadTarball` →
 * `checkUnpackedSize` → `restoreTipRepo`, the same steps and budgets as
 * before) and returns at once. Nothing of the gated tree runs here (tar and
 * git only); the egress lock and runGate stay in `runContainerGate`.
 */
export function startTipPreparation(opts: TipPreparationOptions): TipPreparation {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => process.stderr.write(line));
  const controller = new AbortController();
  const phases: GatePhases = { ...NO_PHASES };
  let dir: string;
  try {
    dir = mkdtempSync(join(opts.workParent, "paperpilot-tip-"));
  } catch (e) {
    return {
      outcome: Promise.resolve({ ok: false, error: e, phases }),
      dir: "",
      abort: () => {},
    };
  }
  const nice = opts.lowPriority === true ? GATE_PREPARATION_NICE : 0;
  const hurry = new AbortController();
  const delayMs = opts.startDelayMs ?? 0;
  const prepare = async (): Promise<TipPreparationOutcome> => {
    try {
      if (delayMs > 0) await abortableDelay(delayMs, controller.signal, hurry.signal);
      const tarball = join(dir, "tip.tar.gz");
      const fetchStarted = now();
      const bytes = await downloadTarball(tarballUrl(opts.request.tip), tarball, opts.fetchImpl, {
        signal: controller.signal,
        ...(opts.limits?.fetchTimeoutMs !== undefined
          ? { timeoutMs: opts.limits.fetchTimeoutMs }
          : {}),
      });
      phases.fetch_ms = now() - fetchStarted;
      phases.tarball_bytes = bytes;
      log(`container-gate: fetched the tree of ${opts.request.tip} (${bytes} bytes)\n`);
      const restoreStarted = now();
      const restoreDeadline =
        Date.now() + (opts.limits?.restoreTimeoutMs ?? GATE_RESTORE_TIMEOUT_MS);
      const unpacked = await checkUnpackedSize(
        tarball,
        opts.limits?.treeMaxBytes ?? GATE_TREE_MAX_BYTES,
        restoreDeadline,
        controller.signal,
      );
      phases.unpacked_bytes = unpacked;
      log(`container-gate: the unpacked tree is ${unpacked} bytes\n`);
      const { repo, commit } = await restoreTipRepo(
        dir,
        tarball,
        opts.request.tree,
        opts.request.tip,
        restoreDeadline,
        controller.signal,
        nice,
      );
      phases.restore_ms = now() - restoreStarted;
      rmSync(tarball, { force: true });
      return { ok: true, repo, commit, phases: { ...phases } };
    } catch (error) {
      return { ok: false, error, phases: { ...phases } };
    }
  };
  return {
    outcome: prepare(),
    dir,
    abort: () => controller.abort(),
    hurry: () => hurry.abort(),
  };
}

/** #918: abandons a preparation, waits for it to stop, removes its directory. */
async function discardPreparation(prep: TipPreparation): Promise<void> {
  prep.abort();
  await prep.outcome;
  if (prep.dir !== "")
    rmSync(prep.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** #918: an overlapped preparation that failed like this is retried once after the CLI. */
function retryableAfterOverlap(error: unknown): boolean {
  return (
    error instanceof GateInputError &&
    (error.reason === "fetch_failed" || error.reason === "timed_out")
  );
}

/**
 * #1027: release/gate's `execRoot` for the run's code form (undefined = the
 * tree form). `invalid` (an env value other than `image`) is `usage`: never
 * a silent fall back to the tree form. containerGateCode.ts is loaded here
 * only (S4: the tree form does not load it).
 */
async function execRootFor(
  code: GateCodeRequest | undefined,
  appRoot: string,
  log: (line: string) => void,
  imageCode?: string | null,
): Promise<((tree: string) => string) | undefined> {
  if (code === undefined || code === "tree") return undefined;
  if (code === "image") {
    const { imageCodeExecRoot } = await import("./containerGateCode.js");
    // #1032: the startup digest the wrapper confirmed (null/absent = none to compare).
    return imageCodeExecRoot(appRoot, (line) => log(`${line}\n`), imageCode ?? undefined);
  }
  throw new GateInputError("usage", "the gate's code form is neither tree nor image");
}

/**
 * #1202 (design 58 §8.2, D-58-7): the private form gates on the commit the
 * image was built from and on no other (`code_drift`, no verdict). An image
 * that does not know its commit (`unknown`) has no private form.
 */
async function assertImageBase(appRoot: string, tip: string): Promise<void> {
  const { readImageCode } = await import("./containerGateCode.js");
  const { record } = readImageCode(appRoot);
  if (!SHA1_RE.test(record.revision) || record.revision !== tip)
    throw new GateInputError(
      "code_drift",
      `the private form's base must be the image's commit ${record.revision}, not ${tip}`,
    );
}

/** #1027: the image form's refusal (containerGateCode.ts GateCodeError), or null. */
function gateCodeRefusalOf(e: unknown): { reason: GateCodeReason; message: string } | null {
  if (!(e instanceof Error) || e.name !== "GateCodeError") return null;
  const reason = (e as Error & { reason?: unknown }).reason;
  return reason === "code_drift" || reason === "unsafe_tree"
    ? { reason, message: e.message }
    : null;
}

export interface ContainerGateOptions {
  request: { tip: string; tree: string };
  /** The lineage the theme CLI wrote (null = no `ok` output: nothing to gate). */
  writtenLineage: string | null;
  slug: string | null;
  /** The image's repository root (its node_modules are linked into the tree). */
  appRoot: string;
  /** Parent of the temporary directories (default: a fresh temp dir). */
  workParent: string;
  /** The candidate freeze time (default: now, whole seconds). */
  eventTime?: string;
  fetchImpl?: typeof fetch;
  /**
   * #918: T's fetch + restore, started by the wrapper together with the
   * theme CLI (`startTipPreparation` with the same request). Absent / null =
   * start it here, after the CLI (the sequential path). It is consumed:
   * aborted when there is nothing to gate, and its directory is removed.
   */
  preparation?: TipPreparation | null;
  /**
   * #895: locks the run's egress just before runGate (the wrapper: POST
   * RUN_GATE_PHASE_PATH to the run-result host; true = acknowledged). The
   * gated tree's own commands then cannot reach the Pacer or any API host.
   * Not acknowledged (false / throws) = the gate is NOT run
   * (`egress_lock_failed`). `null` only where there is no Container egress
   * at all (the image smoke with `--network none`, local runs).
   */
  lockEgress: (() => Promise<boolean>) | null;
  spawn?: SpawnFn;
  /**
   * #1027: the start body's code form (the wrapper's `gateCodeRequest`).
   * Absent / `tree` = today's form; `image` = the commands run the image's
   * code on T's data (`containerGateCode.ts`); `invalid` = no verdict (`usage`).
   */
  code?: GateCodeRequest;
  /** #1032: the record digest the wrapper confirmed at startup; the gate refuses (`code_drift`) a re-read record that differs. */
  imageCode?: string | null;
  /** #886 review: budgets (defaults GATE_TREE_MAX_BYTES / _RESTORE_ / _RUN_TIMEOUT_MS). */
  limits?: {
    treeMaxBytes?: number;
    restoreTimeoutMs?: number;
    gateTimeoutMs?: number;
    /** #918: the tarball download (default GATE_TARBALL_TIMEOUT_MS). */
    fetchTimeoutMs?: number;
  };
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * Fetch T, restore it, gate the written theme on it. Never throws: a
 * failure to produce a verdict is `verdict: "error"` with its reason.
 * #918: with `preparation`, fetch + restore already ran alongside the CLI;
 * this waits for them (same checks, same order).
 */
export async function runContainerGate(opts: ContainerGateOptions): Promise<{
  verdict: GateVerdict | null;
  summary: GateVerdictSummary;
  /** #890: the shadow release of a passing verdict (null otherwise or when it could not be read). */
  release: ReleaseBundle | null;
  /** #570: ms per gate stage as far as the gate got (report only). */
  stages_ms?: GateStages;
  /** #1061: the vitest workers G8 ran with (absent before the gate phase). */
  vitest_workers?: number;
}> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => process.stderr.write(line));
  const started = now();
  let prep: TipPreparation | null = opts.preparation ?? null;
  const overlapped = prep !== null;
  // #889: each phase as far as it got.
  const phases: GatePhases = { ...NO_PHASES };
  const stages: GateStages = {};
  // #1061: the vitest workers G8 ran with, once the gate phase started (report only).
  let vitestWorkers: number | null = null;
  const onStage = (id: keyof GateStages, ms: number) => {
    stages[id] = (stages[id] ?? 0) + ms;
  };
  // #921: how the preparation ran (overlapped, retried, the wait after the CLI).
  const shape: GateRunShape = { overlap: overlapped, retried: false, wait_ms: null };
  const fail = (reason: GateErrorReason, message: string) => {
    log(`container-gate: no verdict (${reason}): ${message}\n`);
    return {
      verdict: null,
      summary: gateVerdictSummary(null, now() - started, reason, phases, shape),
      release: null,
      stages_ms: stages,
      ...(vitestWorkers !== null ? { vitest_workers: vitestWorkers } : {}),
    };
  };
  let parent: string | null = null;
  try {
    parent = mkdtempSync(join(opts.workParent, "paperpilot-gate-"));
    // #1027: an unknown code form is no verdict before the gate restores or runs anything.
    const execRoot = await execRootFor(opts.code, opts.appRoot, log, opts.imageCode);
    if (opts.writtenLineage === null || opts.slug === null) {
      return fail("no_output", "the theme CLI wrote no lineage");
    }
    const candidate = gateCandidate(opts.writtenLineage, opts.slug, parent);
    const prepOpts: TipPreparationOptions = {
      request: opts.request,
      workParent: opts.workParent,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.limits ? { limits: opts.limits } : {}),
      now,
      log,
    };
    if (prep === null) prep = startTipPreparation(prepOpts);
    // #921: the CLI is done: a delayed preparation starts now.
    prep.hurry?.();
    const waitStarted = now();
    let outcome = await prep.outcome;
    if (overlapped) {
      shape.wait_ms = now() - waitStarted;
      log(`container-gate: waited ${Math.round(shape.wait_ms)} ms for T after the CLI\n`);
      if (!outcome.ok && retryableAfterOverlap(outcome.error)) {
        log(
          `container-gate: the overlapped fetch/restore failed (${(outcome.error as Error).message}); retrying once\n`,
        );
        shape.retried = true;
        await discardPreparation(prep);
        // The retry is the sequential path (no delay, normal priority).
        prep = startTipPreparation(prepOpts);
        outcome = await prep.outcome;
      }
    }
    Object.assign(phases, outcome.phases);
    if (!outcome.ok) throw outcome.error;
    const { repo, commit } = outcome;
    // #1061: G8's vitest workers from the usable CPUs (null = vitest's default).
    const workers = gateVitestWorkers();
    const spawn =
      opts.spawn ??
      containerGateSpawn(
        opts.appRoot,
        undefined,
        Date.now() + (opts.limits?.gateTimeoutMs ?? GATE_RUN_TIMEOUT_MS),
        workers,
      );
    const eventTime =
      opts.eventTime ?? `${new Date(Math.floor(now() / 1000) * 1000).toISOString().slice(0, 19)}Z`;
    // #895: T is downloaded and restored; nothing from here on needs the
    // network. Lock the run's egress before the gated tree's code runs.
    if (opts.lockEgress !== null) {
      let locked = false;
      try {
        locked = await opts.lockEgress();
      } catch {
        locked = false;
      }
      if (!locked) return fail("egress_lock_failed", "the run-result host did not lock the egress");
      log("container-gate: egress locked for the gate phase\n");
    }
    // #1033: the compute this gate phase runs on (stderr only; no record).
    vitestWorkers = effectiveVitestWorkers(workers);
    log(gateComputeLine(undefined, undefined, workers));
    const gateStarted = now();
    const verdict = await runGate({
      repo,
      tip: commit,
      base: commit,
      candidateDir: candidate.candidateDir,
      allowedPaths: [candidate.allowed],
      eventTime,
      spawn,
      workDir: parent,
      log: (line) => log(`${line}\n`),
      onStage,
      ...(execRoot !== undefined ? { execRoot } : {}),
    });
    // #886 review: a command killed at the budget is no verdict (not a gate failure).
    if ("timedOut" in spawn && typeof spawn.timedOut === "function" && spawn.timedOut()) {
      return fail("timed_out", "a gate command ran past the gate's budget");
    }
    phases.gate_ms = now() - gateStarted;
    // S's tree is T's tree (checked above): the verdict is T's.
    const reported: GateVerdict = { ...verdict, tip: opts.request.tip, base: opts.request.tip };
    // #890: a passing verdict's release, read from the gated tree's objects
    // (report only: a failure to read it never changes the verdict).
    let release: ReleaseBundle | null = null;
    if (reported.verdict === "pass") {
      try {
        release = buildReleaseBundle(repo, reported, opts.request.tip);
        log(
          `container-gate: release of ${release.objects.length} objects (${Object.keys(release.draft.files).length} served paths)\n`,
        );
      } catch (e) {
        log(`container-gate: no release: ${(e as Error).message}\n`);
      }
    }
    return {
      verdict: reported,
      summary: gateVerdictSummary(reported, now() - started, null, phases, shape),
      release,
      stages_ms: stages,
      ...(vitestWorkers !== null ? { vitest_workers: vitestWorkers } : {}),
    };
  } catch (e) {
    if (e instanceof GateInputError) return fail(e.reason, e.message);
    // #1027: the image form refused T (nothing of T ran).
    const refused = gateCodeRefusalOf(e);
    if (refused !== null) return fail(refused.reason, refused.message);
    if (e instanceof GateUsageError) return fail("usage", e.message);
    return fail("crashed", (e as Error).message ?? String(e));
  } finally {
    // #918: a preparation never outlives the gate (aborted if still running).
    if (prep !== null) await discardPreparation(prep);
    if (parent !== null)
      rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// ------------------------------------------------------------ #968: ingest

/**
 * #968 (design 57 §12 PR8e-3c): commits `trees` (oldest first: the cursor's,
 * then T's) as a linear chain of tree-only commits in `repo` (fixed
 * metadata, so the same trees always give the same commits). Equal adjacent
 * trees still get their own commit, except that a one-tree chain (cursor ==
 * T) is a single commit used as base, cursor and tip.
 *
 * Why a chain is enough: the ingest form reads history only through the
 * TREES of base, cursor and T — `merge-base --is-ancestor` (true by
 * construction here; the Worker checks the real order on GitHub before it
 * uses the verdict), the served diffs `base..T` / `cursor..T`, the fixture
 * entry at the cursor and at T. The one exception is `removed_by` (who
 * deleted a path: record only, never a gate input), which a tarball cannot
 * know; `reportIngestVerdict` blanks it. gateParity pins "chain verdict =
 * real-history verdict" on the ingest pairs.
 */
export function commitTreeChain(
  repo: string,
  trees: readonly string[],
  labels: readonly string[],
  deadline: number = Date.now() + GATE_RESTORE_TIMEOUT_MS,
): string[] {
  if (trees.length === 0 || trees.length !== labels.length) throw new Error("bad tree chain");
  const commits: string[] = [];
  for (let i = 0; i < trees.length; i += 1) {
    const tree = trees[i]!;
    if (!SHA1_RE.test(tree)) throw new Error("bad tree id");
    const args = ["commit-tree", tree, "-m", `paperpilot ingest gate input: ${labels[i]}`];
    if (i > 0) args.push("-p", commits[i - 1]!);
    const out = gitBytes(repo, args, deadline).toString("utf-8").trim();
    if (!SHA1_RE.test(out)) throw new Error("git commit-tree gave no commit");
    commits.push(out);
  }
  return commits;
}

/**
 * #968: the verdict of a tree chain, reported for the real commits: `tip` =
 * T, `base` = `cursor` = the Publisher's cursor (stage 3: base = cursor), and
 * `removed_by` without commits (the chain's commits are not the repository's
 * history). Everything else — gates, failures, files, tree, removed — is the
 * chain's verdict unchanged.
 */
export function reportIngestVerdict(
  verdict: GateVerdict,
  req: Pick<IngestGateRequest, "tip" | "cursor">,
): GateVerdict {
  return {
    ...verdict,
    tip: req.tip,
    base: req.cursor,
    cursor: req.cursor,
    removed_by:
      verdict.removed_by === null
        ? null
        : // #968: who deleted is unknown here (null), not "not the App" (false).
          verdict.removed_by.map((r) => ({ path: r.path, commit: null, landed: null, app: null })),
  };
}

export interface ContainerIngestGateOptions {
  request: IngestGateRequest;
  appRoot: string;
  workParent: string;
  fetchImpl?: typeof fetch;
  /** #895: as for the publish form (null only without any Container egress). */
  lockEgress: (() => Promise<boolean>) | null;
  spawn?: SpawnFn;
  /** #1027: as for the publish form. */
  code?: GateCodeRequest;
  /** #1032: the record digest the wrapper confirmed at startup; the gate refuses (`code_drift`) a re-read record that differs. */
  imageCode?: string | null;
  limits?: ContainerGateOptions["limits"];
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * #968: the ingest form of the Container gate (no theme CLI ran): fetch and
 * restore the cursor's tree and T's tree into one repository (each checked
 * against the start body's tree id, #884), commit them as a tree chain, lock
 * the egress, and run `release/gate` in the ingest form with base = cursor
 * = the chain's first commit and tip = its last. Never throws: no verdict is
 * `verdict: "error"` with its reason. A passing verdict's release (the
 * rebuilt tree's served bytes) is read back like the publish form's.
 */
export async function runContainerIngestGate(opts: ContainerIngestGateOptions): Promise<{
  verdict: GateVerdict | null;
  summary: GateVerdictSummary;
  release: ReleaseBundle | null;
  /** #570: ms per gate stage as far as the gate got (report only). */
  stages_ms?: GateStages;
  /** #1061: the vitest workers G8 ran with (absent before the gate phase). */
  vitest_workers?: number;
}> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => process.stderr.write(line));
  const started = now();
  const phases: GatePhases = { ...NO_PHASES };
  const stages: GateStages = {};
  // #1061: the vitest workers G8 ran with, once the gate phase started (report only).
  let vitestWorkers: number | null = null;
  const onStage = (id: keyof GateStages, ms: number) => {
    stages[id] = (stages[id] ?? 0) + ms;
  };
  const fail = (reason: GateErrorReason, message: string) => {
    log(`container-gate: no ingest verdict (${reason}): ${message}\n`);
    return {
      verdict: null,
      summary: gateVerdictSummary(null, now() - started, reason, phases, SEQUENTIAL_RUN, "ingest"),
      release: null,
      stages_ms: stages,
      ...(vitestWorkers !== null ? { vitest_workers: vitestWorkers } : {}),
    };
  };
  const req = opts.request;
  const same = req.cursor === req.tip;
  if (same && req.cursorTree !== req.tree) return fail("usage", "cursor == tip with another tree");
  let parent: string | null = null;
  try {
    parent = mkdtempSync(join(opts.workParent, "paperpilot-ingest-"));
    const execRoot = await execRootFor(opts.code, opts.appRoot, log, opts.imageCode);
    const restoreDeadline = Date.now() + (opts.limits?.restoreTimeoutMs ?? GATE_RESTORE_TIMEOUT_MS);
    const add = (k: keyof GatePhases, v: number) => {
      phases[k] = (phases[k] ?? 0) + v;
    };
    // The cursor first (its tree is the chain's base), then T into the same repository.
    const steps = same
      ? [{ sha: req.tip, tree: req.tree }]
      : [
          { sha: req.cursor, tree: req.cursorTree },
          { sha: req.tip, tree: req.tree },
        ];
    let repo = "";
    for (const [i, step] of steps.entries()) {
      const tarball = join(parent, `${i}.tar.gz`);
      const fetchStarted = now();
      const bytes = await downloadTarball(tarballUrl(step.sha), tarball, opts.fetchImpl, {
        ...(opts.limits?.fetchTimeoutMs !== undefined
          ? { timeoutMs: opts.limits.fetchTimeoutMs }
          : {}),
      });
      add("fetch_ms", now() - fetchStarted);
      add("tarball_bytes", bytes);
      log(`container-gate: fetched the tree of ${step.sha} (${bytes} bytes)\n`);
      const restoreStarted = now();
      add(
        "unpacked_bytes",
        await checkUnpackedSize(
          tarball,
          opts.limits?.treeMaxBytes ?? GATE_TREE_MAX_BYTES,
          restoreDeadline,
        ),
      );
      repo = (
        await restoreTipRepo(
          parent,
          tarball,
          step.tree,
          step.sha,
          restoreDeadline,
          undefined,
          0,
          i > 0,
        )
      ).repo;
      rmSync(tarball, { force: true });
      add("restore_ms", now() - restoreStarted);
    }
    const chain = commitTreeChain(
      repo,
      steps.map((s) => s.tree),
      steps.map((s, i) => `${i === steps.length - 1 ? "tip" : "cursor"} ${s.sha}`),
      restoreDeadline,
    );
    const base = chain[0]!;
    const tip = chain[chain.length - 1]!;
    // #1061: G8's vitest workers from the usable CPUs (null = vitest's default).
    const workers = gateVitestWorkers();
    const spawn =
      opts.spawn ??
      containerGateSpawn(
        opts.appRoot,
        undefined,
        Date.now() + (opts.limits?.gateTimeoutMs ?? GATE_RUN_TIMEOUT_MS),
        workers,
      );
    // #895: both trees are restored; lock the egress before T's code runs.
    if (opts.lockEgress !== null) {
      let locked = false;
      try {
        locked = await opts.lockEgress();
      } catch {
        locked = false;
      }
      if (!locked) return fail("egress_lock_failed", "the run-result host did not lock the egress");
      log("container-gate: egress locked for the gate phase\n");
    }
    // #1033: the compute this gate phase runs on (stderr only; no record).
    vitestWorkers = effectiveVitestWorkers(workers);
    log(gateComputeLine(undefined, undefined, workers));
    const gateStarted = now();
    const verdict = await runGate({
      repo,
      tip,
      base,
      cursor: base,
      mode: "ingest",
      spawn,
      workDir: parent,
      log: (line) => log(`${line}\n`),
      onStage,
      ...(execRoot !== undefined ? { execRoot } : {}),
    });
    if ("timedOut" in spawn && typeof spawn.timedOut === "function" && spawn.timedOut()) {
      return fail("timed_out", "a gate command ran past the gate's budget");
    }
    phases.gate_ms = now() - gateStarted;
    const reported = reportIngestVerdict(verdict, req);
    let release: ReleaseBundle | null = null;
    if (reported.verdict === "pass") {
      try {
        release = buildReleaseBundle(repo, reported, req.tip);
        log(
          `container-gate: ingest release of ${release.objects.length} objects (${Object.keys(release.draft.files).length} served paths)\n`,
        );
      } catch (e) {
        log(`container-gate: no release: ${(e as Error).message}\n`);
      }
    }
    return {
      verdict: reported,
      summary: gateVerdictSummary(
        reported,
        now() - started,
        null,
        phases,
        SEQUENTIAL_RUN,
        "ingest",
      ),
      release,
      stages_ms: stages,
      ...(vitestWorkers !== null ? { vitest_workers: vitestWorkers } : {}),
    };
  } catch (e) {
    if (e instanceof GateInputError) return fail(e.reason, e.message);
    // #1027: the image form refused T (nothing of T ran).
    const refused = gateCodeRefusalOf(e);
    if (refused !== null) return fail(refused.reason, refused.message);
    if (e instanceof GateUsageError) return fail("usage", e.message);
    return fail("crashed", (e as Error).message ?? String(e));
  } finally {
    if (parent !== null)
      rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// ------------------------------------------------------------ #992: replay

/** #992: P's quality table (its `as_of` is the replay's event time). */
export const REPLAY_QUALITY_PATH = "data/published/lineage-quality-v1.json";
/** #992: same shape as release/gate's (`--event-time`, whole seconds, UTC). */
const REPLAY_AS_OF_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

/** #992: what P^..P changed, as the replay's candidate sees it. */
export interface ReplayCandidate {
  /** Theme-directory files P added or changed (repo paths, sorted). */
  themeFiles: string[];
  /** The aggregates P changed (rebuilt by the gate, never in the candidate). */
  aggregates: string[];
  /** `data/published/themes/<slug>` of every changed theme (sorted). */
  allowed: string[];
}

/**
 * #992: classifies `git diff-tree base promoted` as a theme promote: every
 * changed path is an added / modified 100644 file in a theme directory or one
 * of the three aggregates; at least one theme file changed. Anything else (a
 * deletion, a rename, a type change, a path outside the served set such as
 * code or a conference's data, a non-regular mode) is `not_a_promote`: what
 * the promote's data-only table publishes is exactly this shape (PUB-18: a
 * candidate never deletes, design 57 §5.6).
 */
export function classifyReplayDiff(
  entries: ReadonlyArray<{ status: string; path: string; mode: string; oldMode: string }>,
): ReplayCandidate {
  const no = (why: string): never => {
    throw new GateInputError("not_a_promote", why);
  };
  const themeFiles: string[] = [];
  const aggregates: string[] = [];
  const slugs = new Set<string>();
  for (const e of entries) {
    if (e.status !== "A" && e.status !== "M")
      no(`P^..P has a ${e.status} entry (${e.path.slice(0, 200)})`);
    if (e.mode !== "100644") no(`P^..P has mode ${e.mode} (${e.path.slice(0, 200)})`);
    // The OLD mode too: a 100755 → 100644 change is a mode change, not a promote.
    if (e.status === "M" && e.oldMode !== "100644")
      no(`P^..P changes the mode ${e.oldMode} → ${e.mode} (${e.path.slice(0, 200)})`);
    if (SERVED_EXACT_PATHS.includes(e.path)) {
      aggregates.push(e.path);
      continue;
    }
    const slug = servedThemeSlug(e.path);
    if (slug === null) no(`P^..P changes a path outside the theme dirs: ${e.path.slice(0, 200)}`);
    themeFiles.push(e.path);
    slugs.add(slug!);
  }
  if (themeFiles.length === 0) no("P^..P changes no theme file");
  return {
    themeFiles: themeFiles.sort(),
    aggregates: aggregates.sort(),
    allowed: [...slugs].sort().map((s) => `data/published/themes/${s}`),
  };
}

/** #992: `git diff-tree -r -z --no-renames --raw a b` → status, path, new mode. */
function diffTreeEntries(
  repo: string,
  a: string,
  b: string,
  deadline: number,
): Array<{ status: string; path: string; mode: string; oldMode: string }> {
  const parts = gitBytes(
    repo,
    ["diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", "--raw", a, b],
    deadline,
  )
    .toString("utf-8")
    .split("\0");
  const out: Array<{ status: string; path: string; mode: string; oldMode: string }> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const head = parts[i]!;
    const path = parts[i + 1]!;
    // ":<old mode> <new mode> <old sha> <new sha> <status>"
    const m = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]{40} [0-9a-f]{40} ([A-Z])[0-9]*$/.exec(head);
    if (m === null) throw new GateInputError("not_a_promote", "unreadable diff-tree line");
    out.push({ status: m[3]!, path, mode: m[2]!, oldMode: m[1]! });
  }
  return out;
}

/** #992: P's quality-table `as_of` (whole seconds, UTC), or `not_a_promote`. */
export function replayEventTime(qualityBytes: Buffer | null): string {
  let asOf: unknown;
  try {
    asOf =
      qualityBytes === null
        ? undefined
        : (JSON.parse(qualityBytes.toString("utf-8")) as Record<string, unknown>).as_of;
  } catch {
    asOf = undefined;
  }
  if (typeof asOf !== "string" || !REPLAY_AS_OF_RE.test(asOf))
    throw new GateInputError("not_a_promote", `P has no readable ${REPLAY_QUALITY_PATH} as_of`);
  return asOf;
}

export interface ContainerReplayGateOptions {
  request: ReplayGateRequest;
  appRoot: string;
  workParent: string;
  fetchImpl?: typeof fetch;
  /** #895: as for the publish form (null only without any Container egress). */
  lockEgress: (() => Promise<boolean>) | null;
  spawn?: SpawnFn;
  /** #1027: as for the publish form. */
  code?: GateCodeRequest;
  /** #1032: the record digest the wrapper confirmed at startup; the gate refuses (`code_drift`) a re-read record that differs. */
  imageCode?: string | null;
  limits?: ContainerGateOptions["limits"];
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * #992 (design 57 §5.6, D-57-24): replays GitHub's promote commit P through
 * the Container gate. No theme CLI ran: fetch and restore T = P^ and then P
 * into one repository (each tree checked against the start body's, #884),
 * take the theme files P^..P added or changed — P's own bytes — as the
 * candidate (`classifyReplayDiff`), lock the egress, and run `release/gate`
 * in the publish form on T (tip = base = T's tree, like `runContainerGate`)
 * with event time = P's quality-table `as_of`. The verdict and a passing
 * verdict's release are T's, exactly as for a theme build on T; the Worker
 * (apps/api `replay-verdict`) compares them with P on GitHub. Never throws.
 */
export async function runContainerReplayGate(opts: ContainerReplayGateOptions): Promise<{
  verdict: GateVerdict | null;
  summary: GateVerdictSummary;
  release: ReleaseBundle | null;
  /** The candidate taken from P (null when the replay stopped before it). */
  candidate: ReplayCandidate | null;
  /** The event time read from P (null when not read). */
  eventTime: string | null;
  stages_ms?: GateStages;
  /** #1061: the vitest workers G8 ran with (absent before the gate phase). */
  vitest_workers?: number;
}> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => process.stderr.write(line));
  const started = now();
  const phases: GatePhases = { ...NO_PHASES };
  const stages: GateStages = {};
  // #1061: the vitest workers G8 ran with, once the gate phase started (report only).
  let vitestWorkers: number | null = null;
  const onStage = (id: keyof GateStages, ms: number) => {
    stages[id] = (stages[id] ?? 0) + ms;
  };
  let candidate: ReplayCandidate | null = null;
  let eventTime: string | null = null;
  const fail = (reason: GateErrorReason, message: string) => {
    log(`container-gate: no replay verdict (${reason}): ${message}\n`);
    return {
      verdict: null,
      summary: gateVerdictSummary(null, now() - started, reason, phases, SEQUENTIAL_RUN),
      release: null,
      candidate,
      eventTime,
      stages_ms: stages,
      ...(vitestWorkers !== null ? { vitest_workers: vitestWorkers } : {}),
    };
  };
  const req = opts.request;
  if (req.promoted === req.tip || req.promotedTree === req.tree)
    return fail("usage", "the promote commit is its own base");
  let parent: string | null = null;
  try {
    parent = mkdtempSync(join(opts.workParent, "paperpilot-replay-"));
    const execRoot = await execRootFor(opts.code, opts.appRoot, log, opts.imageCode);
    const restoreDeadline = Date.now() + (opts.limits?.restoreTimeoutMs ?? GATE_RESTORE_TIMEOUT_MS);
    const add = (k: keyof GatePhases, v: number) => {
      phases[k] = (phases[k] ?? 0) + v;
    };
    // T first (the gate's base; its code runs the gate), then P into the same repository.
    const restored: string[] = [];
    for (const [i, step] of [
      { sha: req.tip, tree: req.tree },
      { sha: req.promoted, tree: req.promotedTree },
    ].entries()) {
      const tarball = join(parent, `${i}.tar.gz`);
      const fetchStarted = now();
      const bytes = await downloadTarball(tarballUrl(step.sha), tarball, opts.fetchImpl, {
        ...(opts.limits?.fetchTimeoutMs !== undefined
          ? { timeoutMs: opts.limits.fetchTimeoutMs }
          : {}),
      });
      add("fetch_ms", now() - fetchStarted);
      add("tarball_bytes", bytes);
      log(`container-gate: fetched the tree of ${step.sha} (${bytes} bytes)\n`);
      const restoreStarted = now();
      add(
        "unpacked_bytes",
        await checkUnpackedSize(
          tarball,
          opts.limits?.treeMaxBytes ?? GATE_TREE_MAX_BYTES,
          restoreDeadline,
        ),
      );
      const r = await restoreTipRepo(
        parent,
        tarball,
        step.tree,
        step.sha,
        restoreDeadline,
        undefined,
        0,
        i > 0,
      );
      restored.push(r.commit);
      rmSync(tarball, { force: true });
      add("restore_ms", now() - restoreStarted);
    }
    const repo = join(parent, "repo");
    const [base, promoted] = restored as [string, string];
    // The candidate: P's bytes of every theme file P^..P added or changed.
    candidate = classifyReplayDiff(diffTreeEntries(repo, base, promoted, restoreDeadline));
    const candidateDir = join(parent, "candidate");
    for (const path of candidate.themeFiles) {
      const dest = join(candidateDir, path);
      mkdirSync(dirname(dest), { recursive: true });
      const fd = openSync(dest, "w", 0o600);
      try {
        writeSync(fd, gitBytes(repo, ["cat-file", "blob", `${promoted}:${path}`], restoreDeadline));
      } finally {
        closeSync(fd);
      }
    }
    let quality: Buffer | null = null;
    try {
      quality = gitBytes(
        repo,
        ["cat-file", "blob", `${promoted}:${REPLAY_QUALITY_PATH}`],
        restoreDeadline,
      );
    } catch (e) {
      if (e instanceof GateInputError) throw e;
      quality = null;
    }
    eventTime = replayEventTime(quality);
    log(
      `container-gate: replay of ${req.promoted} on ${req.tip}: ${candidate.themeFiles.length} theme file(s) in ${candidate.allowed.join(", ")}, ${candidate.aggregates.length} aggregate(s) rebuilt, event time ${eventTime}\n`,
    );
    // #1061: G8's vitest workers from the usable CPUs (null = vitest's default).
    const workers = gateVitestWorkers();
    const spawn =
      opts.spawn ??
      containerGateSpawn(
        opts.appRoot,
        undefined,
        Date.now() + (opts.limits?.gateTimeoutMs ?? GATE_RUN_TIMEOUT_MS),
        workers,
      );
    // #895: T and P are restored; lock the egress before T's code runs.
    if (opts.lockEgress !== null) {
      let locked = false;
      try {
        locked = await opts.lockEgress();
      } catch {
        locked = false;
      }
      if (!locked) return fail("egress_lock_failed", "the run-result host did not lock the egress");
      log("container-gate: egress locked for the gate phase\n");
    }
    // #1033: the compute this gate phase runs on (stderr only; no record).
    vitestWorkers = effectiveVitestWorkers(workers);
    log(gateComputeLine(undefined, undefined, workers));
    const gateStarted = now();
    const verdict = await runGate({
      repo,
      tip: base,
      base,
      candidateDir,
      allowedPaths: candidate.allowed,
      eventTime,
      spawn,
      workDir: parent,
      log: (line) => log(`${line}\n`),
      onStage,
      ...(execRoot !== undefined ? { execRoot } : {}),
    });
    if ("timedOut" in spawn && typeof spawn.timedOut === "function" && spawn.timedOut()) {
      return fail("timed_out", "a gate command ran past the gate's budget");
    }
    phases.gate_ms = now() - gateStarted;
    // The base commit's tree is T's tree (checked above): the verdict is T's.
    const reported: GateVerdict = { ...verdict, tip: req.tip, base: req.tip };
    let release: ReleaseBundle | null = null;
    if (reported.verdict === "pass") {
      try {
        release = buildReleaseBundle(repo, reported, req.tip);
        log(
          `container-gate: replay release of ${release.objects.length} objects (${Object.keys(release.draft.files).length} served paths); gated tree ${reported.tree === req.promotedTree ? "==" : "!="} P's tree\n`,
        );
      } catch (e) {
        log(`container-gate: no release: ${(e as Error).message}\n`);
      }
    }
    return {
      verdict: reported,
      summary: gateVerdictSummary(reported, now() - started, null, phases, SEQUENTIAL_RUN),
      release,
      candidate,
      eventTime,
      stages_ms: stages,
      ...(vitestWorkers !== null ? { vitest_workers: vitestWorkers } : {}),
    };
  } catch (e) {
    if (e instanceof GateInputError) return fail(e.reason, e.message);
    // #1027: the image form refused T (nothing of T ran).
    const refused = gateCodeRefusalOf(e);
    if (refused !== null) return fail(refused.reason, refused.message);
    if (e instanceof GateUsageError) return fail("usage", e.message);
    return fail("crashed", (e as Error).message ?? String(e));
  } finally {
    if (parent !== null)
      rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// ------------------------------------------------------------ #1044: verify

/** #1044: one served file of the source release (the Worker-pinned manifest). */
export interface VerifySourceFile {
  sha256: string;
  git_blob: string;
  size: number;
}

/** #1044: what the verify gate reads of the source release manifest. */
export interface VerifySource {
  base_tip: string;
  event_time: string;
  files: Record<string, VerifySourceFile>;
  /** #1052: a candidate source's theme (its one directory); absent for a release source. */
  slug?: string;
}

const VERIFY_SHA256_RE = /^[0-9a-f]{64}$/;
const VERIFY_SHA1_RE = /^[0-9a-f]{40}$/;
const VERIFY_EVENT_TIME_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
/** #1044: one GET on the run-result host (manifest or object). */
export const VERIFY_FETCH_TIMEOUT_MS = 60_000;
/** #1044: the source manifest's cap (apps/api run-verify.ts VERIFY_RELEASE_MANIFEST_MAX_BYTES). */
export const VERIFY_MANIFEST_MAX_BYTES = 1024 * 1024;
/** #1044: one object's cap = the release's (apps/api run-verify.ts VERIFY_OBJECT_MAX_BYTES, pinned equal by a test). */
export const VERIFY_OBJECT_MAX_BYTES = SERVED_MAX_FILE_BYTES;

/**
 * #1044: the source release manifest as the verify gate needs it — a plain
 * theme build on `tip` (kind `publish`, no `replay` / `verify` marker,
 * nothing removed), served paths with hex ids, the three aggregates, a
 * whole-second event time. Anything else is `not_a_candidate`.
 */
export function parseVerifySource(bytes: Buffer, tip: string): VerifySource {
  const no = (why: string): never => {
    throw new GateInputError("not_a_candidate", why);
  };
  let m: unknown;
  try {
    m = JSON.parse(bytes.toString("utf-8"));
  } catch {
    return no("the source release is not JSON");
  }
  if (typeof m !== "object" || m === null || Array.isArray(m)) return no("not an object");
  const r = m as Record<string, unknown>;
  if (r.schema !== "paperpilot-release-v1" || r.channel !== "shadow") no("not a shadow release");
  if (r.kind !== "publish") no(`kind ${String(r.kind).slice(0, 40)}`);
  if (Object.hasOwn(r, "replay") || Object.hasOwn(r, "verify")) no("not a theme build's release");
  if (r.base_tip !== tip) no("the source release was gated on another T");
  if (!Array.isArray(r.removed) || r.removed.length !== 0) no("the source release removes paths");
  const ai = r.as_of_inputs as Record<string, unknown> | undefined;
  const event = ai?.event_time;
  if (typeof event !== "string" || !VERIFY_EVENT_TIME_RE.test(event)) no("no event time");
  if (typeof r.files !== "object" || r.files === null || Array.isArray(r.files)) no("no files");
  const files: Record<string, VerifySourceFile> = {};
  for (const [path, e] of Object.entries(r.files as Record<string, unknown>)) {
    const f = e as Record<string, unknown> | null;
    if (
      !isServedRepoPath(path) ||
      typeof f !== "object" ||
      f === null ||
      typeof f.sha256 !== "string" ||
      !VERIFY_SHA256_RE.test(f.sha256) ||
      typeof f.git_blob !== "string" ||
      !VERIFY_SHA1_RE.test(f.git_blob) ||
      typeof f.size !== "number" ||
      !Number.isInteger(f.size) ||
      f.size < 0 ||
      f.size > VERIFY_OBJECT_MAX_BYTES
    )
      no(`bad file entry ${path.slice(0, 200)}`);
    files[path] = {
      sha256: f!.sha256 as string,
      git_blob: f!.git_blob as string,
      size: f!.size as number,
    };
  }
  for (const agg of SERVED_EXACT_PATHS) if (!Object.hasOwn(files, agg)) no(`lacks ${agg}`);
  return { base_tip: tip, event_time: event as string, files };
}

/** #1052: the candidate's file names (containerGate.ts gateCandidate: the lineage + CANDIDATE_SIDE_FILES). */
const VERIFY_CANDIDATE_NAMES: readonly string[] = ["lineage.json", ...CANDIDATE_SIDE_FILES];

/**
 * #1052 (design 57 §19.7.4): A's UNGATED candidate manifest as V's gate needs
 * it — `paperpilot-candidate-v1`, `ungated_candidate`, `gated: false`, on
 * `tip` AND T's `tree`, nothing removed, a whole-second event time, and 1–4
 * files of ONE theme directory (`lineage.json` among them, the other names
 * the side files `gateCandidate` copies; never an aggregate). Anything else —
 * a release manifest included — is `not_a_candidate`.
 */
export function parseVerifyCandidateSource(bytes: Buffer, tip: string, tree: string): VerifySource {
  const no = (why: string): never => {
    throw new GateInputError("not_a_candidate", why);
  };
  let m: unknown;
  try {
    m = JSON.parse(bytes.toString("utf-8"));
  } catch {
    return no("the source candidate is not JSON");
  }
  if (typeof m !== "object" || m === null || Array.isArray(m)) return no("not an object");
  const r = m as Record<string, unknown>;
  if (r.schema !== "paperpilot-candidate-v1" || r.channel !== "shadow")
    no("not a shadow candidate");
  if (r.kind !== "ungated_candidate" || r.gated !== false) no("not an ungated candidate");
  if (r.base_tip !== tip || r.base_tree !== tree) no("the candidate was built for another T");
  if (!Array.isArray(r.removed) || r.removed.length !== 0) no("the candidate removes paths");
  const slug = r.slug;
  if (typeof slug !== "string" || !THEME_SLUG_RE.test(slug)) no("no theme slug");
  const event = r.event_time;
  if (typeof event !== "string" || !VERIFY_EVENT_TIME_RE.test(event)) no("no event time");
  if (typeof r.files !== "object" || r.files === null || Array.isArray(r.files)) no("no files");
  const dir = `data/published/themes/${slug as string}/`;
  const files: Record<string, VerifySourceFile> = {};
  let lineage = false;
  for (const [path, e] of Object.entries(r.files as Record<string, unknown>)) {
    const f = e as Record<string, unknown> | null;
    const name = path.startsWith(dir) ? path.slice(dir.length) : null;
    if (
      name === null ||
      !VERIFY_CANDIDATE_NAMES.includes(name) ||
      !isServedRepoPath(path) ||
      typeof f !== "object" ||
      f === null ||
      typeof f.sha256 !== "string" ||
      !VERIFY_SHA256_RE.test(f.sha256) ||
      typeof f.git_blob !== "string" ||
      !VERIFY_SHA1_RE.test(f.git_blob) ||
      typeof f.size !== "number" ||
      !Number.isInteger(f.size) ||
      f.size < 0 ||
      f.size > VERIFY_OBJECT_MAX_BYTES
    )
      no(`bad file entry ${path.slice(0, 200)}`);
    if (name === "lineage.json") lineage = true;
    files[path] = {
      sha256: f!.sha256 as string,
      git_blob: f!.git_blob as string,
      size: f!.size as number,
    };
  }
  if (!lineage) no("the candidate has no lineage.json");
  return { base_tip: tip, event_time: event as string, files, slug: slug as string };
}

/**
 * #1044: the source release against T's served files, in the replay's diff
 * shape (`classifyReplayDiff` decides, the same rule as a promote): a path
 * only in the source is `A`, one whose git blob differs is `M` (T's mode as
 * the old mode), one T serves and the source does not is `D` (refused).
 */
export function verifyDiffEntries(
  tServed: ReadonlyMap<string, { mode: string; blob: string }>,
  source: VerifySource,
): Array<{ status: string; path: string; mode: string; oldMode: string }> {
  const out: Array<{ status: string; path: string; mode: string; oldMode: string }> = [];
  for (const path of Object.keys(source.files).sort()) {
    const t = tServed.get(path);
    if (t === undefined) out.push({ status: "A", path, mode: "100644", oldMode: "000000" });
    else if (t.blob !== source.files[path]!.git_blob)
      out.push({ status: "M", path, mode: "100644", oldMode: t.mode });
  }
  for (const path of [...tServed.keys()].sort())
    if (!Object.hasOwn(source.files, path))
      out.push({ status: "D", path, mode: "000000", oldMode: tServed.get(path)!.mode });
  return out;
}

/** #1044: T's served files (path → mode, blob id) from the restored commit. */
function servedEntriesOf(
  repo: string,
  commit: string,
  deadline: number,
): Map<string, { mode: string; blob: string }> {
  const listing = gitBytes(
    repo,
    ["ls-tree", "-r", "-z", "--full-tree", commit, "--", "data/published"],
    deadline,
  )
    .toString("utf-8")
    .split("\0")
    .filter((l) => l !== "");
  const out = new Map<string, { mode: string; blob: string }>();
  for (const line of listing) {
    const tab = line.indexOf("\t");
    const [mode, , sha] = line.slice(0, tab).split(" ");
    const path = line.slice(tab + 1);
    if (isServedRepoPath(path)) out.set(path, { mode: mode!, blob: sha! });
  }
  return out;
}

/** #1044: one GET on the run-result host, bounded; null status = no answer. */
async function verifyGet(
  url: string,
  fetchImpl: typeof fetch,
  max: number,
): Promise<{ status: number | null; bytes: Buffer | null; sha: string | null }> {
  // One retry after no answer or a 5xx (the DO / R2 may blink); a 4xx is final.
  let last: { status: number | null; bytes: Buffer | null; sha: string | null } = {
    status: null,
    bytes: null,
    sha: null,
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VERIFY_FETCH_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
      if (res.status !== 200) {
        await res.body?.cancel();
        last = { status: res.status, bytes: null, sha: null };
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        last =
          buf.byteLength > max
            ? { status: 413, bytes: null, sha: null }
            : { status: 200, bytes: buf, sha: res.headers.get("x-paperpilot-sha256") };
      }
    } catch {
      last = { status: null, bytes: null, sha: null };
    } finally {
      clearTimeout(timer);
    }
    if (last.status !== null && last.status < 500) break;
  }
  return last;
}

/**
 * #1044 (prefetch): the wrapper's poll interval while the manifest answers
 * 202 (the Worker's `retry-after` is honoured within [1 s, 30 s]); apps/api
 * run-verify-wait.ts VERIFY_POLL_MS, pinned equal by a test.
 */
export const VERIFY_POLL_MS = 5_000;
/**
 * #1202 (design 58 §8.4 S1): the private form's poll interval. Its wrapper does
 * not follow the Worker's `retry-after` of a 202 (that is {@link VERIFY_POLL_MS}).
 */
export const VERIFY_PRIVATE_POLL_MS = 1_000;
/**
 * #1044 (prefetch): the wrapper's own bound on the wait (apps/api
 * run-verify-wait.ts VERIFY_WAIT_MAX_MS, pinned equal by a test). The DO ends
 * the wait first (A's ceiling + 5 min); this only stops a wrapper whose DO
 * keeps answering 202 forever.
 */
export const VERIFY_WAIT_MAX_MS = (5 + 4 + 90 + 5) * 60_000;

/** #1044 (prefetch): how the wait went (wrapper clock; the DO's record has its own). */
export interface VerifyWaitStats {
  /** Manifest GETs, incl. the last one. */
  polls: number;
  /** From the first manifest GET to its 200 (or the refusal). */
  wait_ms: number;
  /** From the wrapper's start of the verify gate to T restored (fetch + restore). */
  prefetch_ms: number;
}

/** #1044: one GET on the run-result host, one attempt (the prefetch poll). */
async function verifyGetOnce(
  url: string,
  fetchImpl: typeof fetch,
  max: number,
): Promise<{
  status: number | null;
  bytes: Buffer | null;
  sha: string | null;
  retryAfterMs: number | null;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    if (res.status !== 200) {
      const ra = Number(res.headers.get("retry-after"));
      await res.body?.cancel();
      return {
        status: res.status,
        bytes: null,
        sha: null,
        retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : null,
      };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.byteLength > max
      ? { status: 413, bytes: null, sha: null, retryAfterMs: null }
      : {
          status: 200,
          bytes: buf,
          sha: res.headers.get("x-paperpilot-sha256"),
          retryAfterMs: null,
        };
  } catch {
    return { status: null, bytes: null, sha: null, retryAfterMs: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * #1044 (prefetch): polls the source manifest until it is served (200) or
 * refused (any other 4xx: the DO ended the wait — A failed, was stopped or
 * refused, gave no release, was replaced, never came, or the bound passed).
 * 202 (`verify_waiting`) and a missing answer / 5xx (the DO or the Worker
 * blinked, a deploy reset an object) are waited out, up to `maxWaitMs`.
 */
export async function waitVerifySource(opts: {
  url: string;
  fetchImpl: typeof fetch;
  max: number;
  pollMs?: number;
  /** #1202: poll every `pollMs` whatever `retry-after` a 202 names (the private form). */
  fixedPoll?: boolean;
  maxWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{
  status: number | null;
  bytes: Buffer | null;
  sha: string | null;
  polls: number;
  wait_ms: number;
}> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const pollMs = opts.pollMs ?? VERIFY_POLL_MS;
  const started = now();
  const deadline = started + (opts.maxWaitMs ?? VERIFY_WAIT_MAX_MS);
  let polls = 0;
  for (;;) {
    const got = await verifyGetOnce(opts.url, opts.fetchImpl, opts.max);
    polls++;
    const transient = got.status === null || got.status >= 500 || got.status === 202;
    if (!transient || now() >= deadline)
      return {
        status: got.status,
        bytes: got.bytes,
        sha: got.sha,
        polls,
        wait_ms: now() - started,
      };
    const pause =
      got.status === 202 && got.retryAfterMs !== null && opts.fixedPoll !== true
        ? Math.min(30_000, Math.max(1_000, got.retryAfterMs))
        : pollMs;
    await sleep(Math.max(0, Math.min(pause, deadline - now())));
  }
}

export interface ContainerVerifyGateOptions {
  request: VerifyGateRequest;
  /** The run-result URL (the wrapper's PAPERPILOT_RUN_RESULT_URL); null = no source (no verdict). */
  resultUrl: string | null;
  appRoot: string;
  workParent: string;
  /** codeload (T) and the run-result host (the source) both go through it. */
  fetchImpl?: typeof fetch;
  /** #895: as for the publish form (null only without any Container egress). */
  lockEgress: (() => Promise<boolean>) | null;
  spawn?: SpawnFn;
  /** Must be `image` (design 57 §19.6: a verify run never runs T's code). */
  code?: GateCodeRequest;
  imageCode?: string | null;
  limits?: ContainerGateOptions["limits"] & {
    /** #1044 (prefetch): tests and the smoke shorten the poll and the wait bound. */
    verifyPollMs?: number;
    verifyWaitMaxMs?: number;
  };
  now?: () => number;
  log?: (line: string) => void;
  /** #1044 (prefetch): tests (default: setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * #1202 (design 58 §8.2): the PRIVATE form. Every check of the public form
   * runs (G1-G10, all of G8's files). What differs:
   *  - T must be the commit the image was built from, whatever develop is now;
   *  - the source must be A's ungated candidate;
   *  - the wait polls every second and G8 runs beside G6;
   *  - a pass gives a {@link PrivateResult} and never a `release`.
   * It has NO entry: no start body, env name or Worker call maps to it and the
   * run wrapper never passes it (`privateGate1202.test.ts`).
   */
  privateForm?: true;
  /** #1202 (tests): {@link containerBesideSpawn} for the private form. */
  besideSpawn?: BesideSpawnFn & { timedOut?: () => boolean };
}

/**
 * #1044 (design 57 §19.6 PR-d, D-57-31/D-57-32): re-checks an earlier theme
 * build's release in a NEW Container. No theme CLI ran and nothing outside
 * the run-result host and T's tarball is read:
 *  1. the source release manifest from the run-result host (the Worker serves
 *     only the release the DO pinned at the start, by sha256);
 *  2. T's tarball, restored and checked against the start body's tree;
 *  3. the candidate = the source's theme files whose blob differs from T's
 *     (`verifyDiffEntries` → `classifyReplayDiff`: a deletion, a path outside
 *     the theme dirs and the aggregates, or no theme file = `not_a_candidate`);
 *     the aggregates are rebuilt by the gate, never taken from the source;
 *  4. each candidate object from the run-result host; its bytes must hash to
 *     the source's sha256 and git blob, at its size (`candidate_mismatch`);
 *  5. lock the egress, run `release/gate` in the publish form on T with the
 *     IMAGE's code only, at the source's event time (so a faithful re-check
 *     rebuilds the same aggregates), and read a passing verdict's release.
 * Never throws.
 */
export async function runContainerVerifyGate(opts: ContainerVerifyGateOptions): Promise<{
  verdict: GateVerdict | null;
  summary: GateVerdictSummary;
  /** Always null for the private form. */
  release: ReleaseBundle | null;
  /** #1202: only for a passing private run. */
  privateResult?: PrivateResult;
  candidate: ReplayCandidate | null;
  eventTime: string | null;
  stages_ms?: GateStages;
  /** #1061: the vitest workers G8 ran with (absent before the gate phase). */
  vitest_workers?: number;
  /** #1044 (prefetch): only for a prefetch run. */
  wait?: VerifyWaitStats;
}> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => process.stderr.write(line));
  const fetchImpl = opts.fetchImpl ?? fetch;
  // The verdict's `ms` counts from the moment the gate's input exists: the
  // start of a first-half run, a prefetch run's source arrival.
  let started = now();
  const begun = started;
  let wait: VerifyWaitStats | undefined;
  const phases: GatePhases = { ...NO_PHASES };
  const stages: GateStages = {};
  // #1061: the vitest workers G8 ran with, once the gate phase started (report only).
  let vitestWorkers: number | null = null;
  const onStage = (id: keyof GateStages, ms: number) => {
    stages[id] = (stages[id] ?? 0) + ms;
  };
  let candidate: ReplayCandidate | null = null;
  let eventTime: string | null = null;
  const fail = (reason: GateErrorReason, message: string) => {
    log(`container-gate: no verify verdict (${reason}): ${message}\n`);
    return {
      verdict: null,
      summary: gateVerdictSummary(null, now() - started, reason, phases, SEQUENTIAL_RUN),
      release: null,
      candidate,
      eventTime,
      stages_ms: stages,
      ...(vitestWorkers !== null ? { vitest_workers: vitestWorkers } : {}),
      ...(wait !== undefined ? { wait } : {}),
    };
  };
  const req = opts.request;
  if (opts.code !== "image") return fail("usage", "a verify run gates with the image's code only");
  const isPrivate = opts.privateForm === true;
  if (isPrivate && req.source !== "candidate")
    return fail("usage", "the private form gates an ungated candidate only");
  if (opts.resultUrl === null) return fail("verify_source_failed", "no run-result host");
  const resultUrl = opts.resultUrl;
  let parent: string | null = null;
  try {
    parent = mkdtempSync(join(opts.workParent, "paperpilot-verify-"));
    const execRoot = await execRootFor(opts.code, opts.appRoot, log, opts.imageCode);
    // #1202: the private form's base is the image's own commit, before anything is fetched.
    if (isPrivate) await assertImageBase(opts.appRoot, req.tip);
    // 1. The source release (pinned by the DO; the Worker checks its sha256).
    // #1044 (prefetch): T first (2. below), then the wait for the source.
    const readSource = async (): Promise<VerifySource> => {
      const url = new URL(RUN_VERIFY_MANIFEST_PATH, resultUrl).toString();
      let got: { status: number | null; bytes: Buffer | null; sha: string | null };
      if (req.prefetch === true) {
        const w = await waitVerifySource({
          url,
          fetchImpl,
          max: VERIFY_MANIFEST_MAX_BYTES,
          ...(isPrivate ? { pollMs: VERIFY_PRIVATE_POLL_MS, fixedPoll: true } : {}),
          ...(opts.limits?.verifyPollMs !== undefined ? { pollMs: opts.limits.verifyPollMs } : {}),
          ...(opts.limits?.verifyWaitMaxMs !== undefined
            ? { maxWaitMs: opts.limits.verifyWaitMaxMs }
            : {}),
          now,
          ...(opts.sleep !== undefined ? { sleep: opts.sleep } : {}),
        });
        wait = { polls: w.polls, wait_ms: w.wait_ms, prefetch_ms: wait?.prefetch_ms ?? 0 };
        log(
          `container-gate: verify source after ${w.polls} poll(s), ${w.wait_ms} ms (status ${w.status ?? "none"})\n`,
        );
        got = w;
      } else {
        got = await verifyGet(url, fetchImpl, VERIFY_MANIFEST_MAX_BYTES);
      }
      if (got.status !== 200 || got.bytes === null)
        throw new GateInputError(
          "verify_source_failed",
          `source manifest: status ${got.status ?? "none"}`,
        );
      if (got.sha !== createHash("sha256").update(got.bytes).digest("hex"))
        throw new GateInputError(
          "verify_source_failed",
          "source manifest: sha256 differs from the header",
        );
      // #1052: a candidate source has its own manifest kind (never a release).
      return req.source === "candidate"
        ? parseVerifyCandidateSource(got.bytes, req.tip, req.tree)
        : parseVerifySource(got.bytes, req.tip);
    };
    let source: VerifySource | null = null;
    if (req.prefetch !== true) {
      source = await readSource();
      eventTime = source.event_time;
    }
    // 2. T.
    const restoreDeadline = Date.now() + (opts.limits?.restoreTimeoutMs ?? GATE_RESTORE_TIMEOUT_MS);
    const tarball = join(parent, "T.tar.gz");
    const fetchStarted = now();
    const tBytes = await downloadTarball(tarballUrl(req.tip), tarball, opts.fetchImpl, {
      ...(opts.limits?.fetchTimeoutMs !== undefined
        ? { timeoutMs: opts.limits.fetchTimeoutMs }
        : {}),
    });
    phases.fetch_ms = now() - fetchStarted;
    phases.tarball_bytes = tBytes;
    log(`container-gate: fetched the tree of ${req.tip} (${tBytes} bytes)\n`);
    const restoreStarted = now();
    phases.unpacked_bytes = await checkUnpackedSize(
      tarball,
      opts.limits?.treeMaxBytes ?? GATE_TREE_MAX_BYTES,
      restoreDeadline,
    );
    const { repo, commit } = await restoreTipRepo(
      parent,
      tarball,
      req.tree,
      req.tip,
      restoreDeadline,
    );
    rmSync(tarball, { force: true });
    phases.restore_ms = now() - restoreStarted;
    let readDeadline = restoreDeadline;
    if (source === null) {
      // #1044 (prefetch): T is in; now wait for A's release. Everything after
      // the wait counts from its end (the restore's budget is spent).
      wait = { polls: 0, wait_ms: 0, prefetch_ms: now() - begun };
      log(
        `container-gate: verify prefetch: T restored in ${wait.prefetch_ms} ms; waiting for the source\n`,
      );
      source = await readSource();
      eventTime = source.event_time;
      started = now();
      readDeadline = Date.now() + (opts.limits?.restoreTimeoutMs ?? GATE_RESTORE_TIMEOUT_MS);
    }
    // 3. The candidate: the source's theme files that differ from T's.
    // #1052: for A's ungated candidate, exactly what A's own gate would have
    // taken (gateCandidate: every file of the one theme directory, changed or
    // not; allowed = that directory) — the gate moved, its input did not.
    if (req.source === "candidate") {
      candidate = {
        themeFiles: Object.keys(source.files).sort(),
        aggregates: [],
        allowed: [`data/published/themes/${source.slug!}`],
      };
    } else {
      try {
        candidate = classifyReplayDiff(
          verifyDiffEntries(servedEntriesOf(repo, commit, readDeadline), source),
        );
      } catch (e) {
        if (e instanceof GateInputError && e.reason === "not_a_promote")
          throw new GateInputError("not_a_candidate", e.message.replace(/P\^\.\.P/g, "T..source"));
        throw e;
      }
    }
    // 4. Its bytes, each checked against the source's sha256, git blob and size.
    const candidateDir = join(parent, "candidate");
    for (const path of candidate.themeFiles) {
      const f = source.files[path]!;
      const obj = await verifyGet(
        new URL(`${RUN_VERIFY_OBJECT_PREFIX}${f.sha256}`, resultUrl).toString(),
        fetchImpl,
        VERIFY_OBJECT_MAX_BYTES,
      );
      if (obj.status === null || obj.status >= 500)
        return fail("verify_source_failed", `object ${f.sha256.slice(0, 12)}: no answer`);
      if (obj.status !== 200 || obj.bytes === null)
        return fail("candidate_mismatch", `object ${f.sha256.slice(0, 12)}: status ${obj.status}`);
      const sha = createHash("sha256").update(obj.bytes).digest("hex");
      const blob = createHash("sha1")
        .update(`blob ${obj.bytes.byteLength}\0`)
        .update(obj.bytes)
        .digest("hex");
      if (
        sha !== f.sha256 ||
        obj.sha !== f.sha256 ||
        blob !== f.git_blob ||
        obj.bytes.byteLength !== f.size
      )
        return fail("candidate_mismatch", `${path.slice(0, 200)}: bytes are not the source's`);
      const dest = join(candidateDir, path);
      mkdirSync(dirname(dest), { recursive: true });
      const fd = openSync(dest, "w", 0o600);
      try {
        writeSync(fd, obj.bytes);
      } finally {
        closeSync(fd);
      }
    }
    log(
      `container-gate: verify on ${req.tip}: ${candidate.themeFiles.length} theme file(s) in ${candidate.allowed.join(", ")}, ${candidate.aggregates.length} aggregate(s) rebuilt, event time ${eventTime}\n`,
    );
    // #1061: G8's vitest workers from the usable CPUs (null = vitest's default).
    const workers = gateVitestWorkers();
    const spawn =
      opts.spawn ??
      containerGateSpawn(
        opts.appRoot,
        undefined,
        Date.now() + (opts.limits?.gateTimeoutMs ?? GATE_RUN_TIMEOUT_MS),
        workers,
      );
    // #1202: the private form runs G8 beside G6.
    const besideSpawn = isPrivate
      ? (opts.besideSpawn ??
        containerBesideSpawn(
          opts.appRoot,
          undefined,
          Date.now() + (opts.limits?.gateTimeoutMs ?? GATE_RUN_TIMEOUT_MS),
          workers,
        ))
      : undefined;
    // #895: everything is fetched; lock the egress before the gate runs.
    if (opts.lockEgress !== null) {
      let locked = false;
      try {
        locked = await opts.lockEgress();
      } catch {
        locked = false;
      }
      if (!locked) return fail("egress_lock_failed", "the run-result host did not lock the egress");
      log("container-gate: egress locked for the gate phase\n");
    }
    vitestWorkers = effectiveVitestWorkers(workers);
    log(gateComputeLine(undefined, undefined, workers));
    const gateStarted = now();
    const verdict = await runGate({
      repo,
      tip: commit,
      base: commit,
      candidateDir,
      allowedPaths: candidate.allowed,
      eventTime: source.event_time,
      spawn,
      workDir: parent,
      log: (line) => log(`${line}\n`),
      onStage,
      ...(execRoot !== undefined ? { execRoot } : {}),
      ...(besideSpawn !== undefined ? { besideSpawn } : {}),
    });
    if ("timedOut" in spawn && typeof spawn.timedOut === "function" && spawn.timedOut()) {
      return fail("timed_out", "a gate command ran past the gate's budget");
    }
    if (besideSpawn?.timedOut?.() === true) {
      return fail("timed_out", "a gate command ran past the gate's budget");
    }
    phases.gate_ms = now() - gateStarted;
    const reported: GateVerdict = { ...verdict, tip: req.tip, base: req.tip };
    let release: ReleaseBundle | null = null;
    let privateResult: PrivateResult | null = null;
    if (reported.verdict === "pass" && isPrivate) {
      try {
        privateResult = buildPrivateResult(repo, reported, req.tip, candidate.allowed[0]!);
      } catch (e) {
        log(`container-gate: no private result: ${(e as Error).message}\n`);
      }
    } else if (reported.verdict === "pass") {
      try {
        release = buildReleaseBundle(repo, reported, req.tip);
        log(
          `container-gate: verify release of ${release.objects.length} objects (${Object.keys(release.draft.files).length} served paths)\n`,
        );
      } catch (e) {
        log(`container-gate: no release: ${(e as Error).message}\n`);
      }
    }
    return {
      verdict: reported,
      summary: gateVerdictSummary(reported, now() - started, null, phases, SEQUENTIAL_RUN),
      release,
      ...(privateResult !== null ? { privateResult } : {}),
      candidate,
      eventTime,
      stages_ms: stages,
      ...(vitestWorkers !== null ? { vitest_workers: vitestWorkers } : {}),
      ...(wait !== undefined ? { wait } : {}),
    };
  } catch (e) {
    if (e instanceof GateInputError) return fail(e.reason, e.message);
    const refused = gateCodeRefusalOf(e);
    if (refused !== null) return fail(refused.reason, refused.message);
    if (e instanceof GateUsageError) return fail("usage", e.message);
    return fail("crashed", (e as Error).message ?? String(e));
  } finally {
    if (parent !== null)
      rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
