/**
 * design 57 §6 (#796, stage 3 PR5): the Container gate. Takes the develop
 * tip T and a candidate directory, rebuilds the served tree exactly the way
 * today's promote does (candidate overlaid on T, the three aggregates
 * refreshed with the §3.4 as_of), runs the gates G1..G10 and returns a
 * verdict with every failure attributed to a theme when possible
 * (`{slug|null, gate, detail}`, I5/I6) and the sha256 of every served path
 * P of the gated tree.
 *
 * Parity with today's promote (data-only table, PUB-70) is by construction
 * where it can be and proved by `test/system/gateParity.system.test.ts`
 * where it cannot:
 *  - the tree: same worktree-of-T + `cpSync` overlay + `refreshCommandsFor`
 *    + `git add -A` of the allow-list and the shared paths as `promote.ts`;
 *  - the checks: the data-only table itself (`validateDataOnlyCommandsFor`)
 *    is run row by row through the design 57 §6.1 mapping
 *    (`publisherGates.ts`): row 2 (`dataOnlyCheckCli`) runs in-process through
 *    the same `checkServedChanges` the CLI uses (for the attribution), rows
 *    5-7 are spawned unchanged, rows 3-4 run on the G8 half of the test
 *    selection (`selectGateDataTests`), rows 1 and 8 (web build, bundle) are
 *    deferred to the `pages.yml` deploy (D-56-13 ★a, PUB-CF-2).
 *  - stricter on purpose (new in design 57, same publication criteria):
 *    G4(a) (a publish never changes an audited theme's `lineage.json`, the
 *    one file the audit fixture binds; promote reaches the same verdict
 *    through G3's publish guard), G7
 *    over every row of the quality table, G1 refuses executable files
 *    (promote falls back to the full table for those) and aggregates in the
 *    candidate.
 *
 * The CLIs run from the gated tree (`pnpm exec tsx <tree>/apps/...`, cwd =
 * tree), exactly like `promoteHooks.ts`. In the Container that is T's code;
 * §5.5 (D-57-4) makes it equal to the image's code by refusing to run while
 * the drift set (`driftSet.ts`) differs between the image's `code_sha` and T.
 * #1027 (§19.6 PR-a): with `execRoot` (the Container's `gate.code: "image"`)
 * they run from a copy of the image's code that reads only T's
 * `data/` and `schemas/` instead; the gated tree, its hashes and the
 * verdict are the same worktree's either way.
 *
 * Candidate deletions: a candidate is an overlay, so it cannot delete
 * anything (§6.2, D-57-15). The G2 deletion check compares the base with the
 * gated tree on P, like the data-only check.
 *
 * Two forms (`mode`, #880 stage 3 PR8b):
 *  - `publish` (the default, today's promote): candidate overlaid on T.
 *  - `ingest` (§5.2): no candidate — the tree is T with the aggregates
 *    rebuilt, `as_of` = T's (§3.4). Deletions already on T (a human PR's)
 *    are not refused but recorded in `removed` (§3.3, §6.2, I8). G1 checks
 *    the shape of the served paths T changed since the base; G4(a) is the
 *    ingest form over `cursor..T` (an audited theme's `lineage.json` changes
 *    only with a re-audit: its fixture entry changed in `cursor..T` and binds
 *    T's bytes; then G3 runs with `allowReaudit`). base <= cursor <= T.
 *    A failure on an audited theme is never attributed in this form (slug
 *    null, I6, §10): putting an audited theme back to older bytes would
 *    disagree with the fixture's sha.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { auditFixtures, LAYOUT_MODE, layoutFor } from "@paperpilot/core/layout";
import { isFilePermitted, validateAllowlistEntry } from "@paperpilot/core/paths";
import { isPublisherAppIdentity } from "@paperpilot/core/publisher-app";
import { servedFilesDigestText } from "@paperpilot/core/served-paths";
import { validateLineageArtifact } from "../../lineage/contract/v1.js";
import { CandidateSymlinkError, walkCandidateFiles } from "../candidateWalk.js";
import { selectGateDataTests } from "../dataOnly.js";
import { checkServedChanges } from "../dataOnlyCheckCli.js";
import {
  assertCandidateNotMaskedByOverlap,
  candidateGeneratedAts,
  QUALITY_MANIFEST_PATH,
  sharedPathsForMode,
} from "../promote.js";
import {
  type Command,
  dataOnlyTestCommand,
  noSkipGateCommand,
  refreshCommandsFor,
  type SpawnFn,
  type SpawnResult,
  validateDataOnlyCommandsFor,
} from "../promoteHooks.js";
import {
  mappingRowOf,
  PAGES_PREDEPLOY,
  PUBLISHER_GATES,
  type PublisherGateId,
} from "../publisherGates.js";
import {
  type AsOfInputs,
  FutureEventTimeError,
  resolveAsOf,
  tipAsOfFromQualityManifest,
} from "../version/asOf.js";
import {
  isAggregatePath,
  isServedPath,
  SERVED_MAX_FILE_BYTES,
  THEMES_PREFIX,
  themeDirSlugOf,
  themeSlugOf,
} from "../version/servedPaths.js";

export const GATE_VERDICT_SCHEMA = "paperpilot-gate-verdict-v1";

const SHA_RE = /^[0-9a-f]{40}$/;
const AS_OF_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

/** `input` = refused before any gate ran (bad event time). */
export type GateId = PublisherGateId | "input";

export interface GateFinding {
  /** The theme the failure belongs to; null = not attributable (I6). */
  slug: string | null;
  gate: GateId;
  detail: string;
}

export type GateStatus = "passed" | "failed" | "not_run";

export type GateMode = "publish" | "ingest";

export interface GateVerdict {
  schema: typeof GATE_VERDICT_SCHEMA;
  /** #880: the form the gate ran in (the Publisher DO requires it, #876). */
  mode: GateMode;
  verdict: "pass" | "fail";
  tip: string;
  base: string;
  /** #880 (ingest): the tip ingested last; G4(a) reads `cursor..tip`. Null for publish. */
  cursor: string | null;
  /** publish: the candidate freeze time; ingest: T's as_of (§3.4); null when T has none. */
  event_time: string | null;
  /** design 57 §3.4: max(event time, T's as_of); null when refused before it was resolved. */
  as_of: string | null;
  as_of_inputs: AsOfInputs | null;
  gates: Array<{ id: PublisherGateId; status: GateStatus }>;
  failures: GateFinding[];
  /** Commands of the data-only table this gate does not run (D-56-13 ★a: before the `pages.yml` deploy). */
  deferred: string[];
  /** The gated tree differs from T (false = nothing to commit, PUB-14/PUB-19). Null on failure. */
  changed: boolean | null;
  /** Git tree id of the gated tree (G10). Null on failure. */
  tree: string | null;
  /** sha256 of every served path of the gated tree, sorted by path. Null on failure. */
  files: Record<string, string> | null;
  /**
   * #884: sha256 of `servedFilesDigestText(files)` — what binds this verdict
   * to a release: the Publisher DO compares it with the manifest's `files`
   * at `prepare_commit` (and `tree` with the commit's tree at
   * `ledger_created`). Null on failure.
   */
  files_sha256: string | null;
  /**
   * #880 (§3.3, I8): served paths the base has and the gated tree does not,
   * sorted. Only the ingest form can pass with any (a publish candidate
   * cannot delete, G2). Null on failure.
   */
  removed: string[] | null;
  /**
   * #884 (D-57-15, #881 review): for each path of `removed`, the commit that
   * deleted it (`commit`: looked for in what `landed` brought in, so a merged
   * PR's own commit; a deletion made in a merge itself is that merge, #897)
   * and the commit of the tip's first-parent line that
   * landed it (`landed`: the merge or the same commit). Null where git finds
   * none (e.g. the first-parent line does not pass through the base). Lets a
   * reader check afterwards that only human PRs deleted: `app` is true when
   * either commit was made by the Publisher's GitHub App (#958, D-57-15:
   * the App never deletes, so `app: true` is a finding for the reader).
   * Sorted by path; null on failure.
   */
  removed_by: RemovedBy[] | null;
}

/** #884: who deleted a path of `removed`. */
export interface RemovedBy {
  path: string;
  commit: CommitRef | null;
  landed: CommitRef | null;
  /**
   * #958 (D-57-15): `commit` or `landed` is the Publisher App's (see `CommitRef.app`).
   * S3 (#959): information for the reader ONLY. It must never gate anything (an allow, a
   * skip, a lower bar): a commit carrying the App's name is not trusted for that.
   * #968: null = unknown (nobody looked the commits up, e.g. the Container's
   * tree chain) — never `false` for a deletion whose author was not read.
   */
  app: boolean | null;
}

export interface CommitRef {
  sha: string;
  author: string;
  author_email: string;
  /**
   * #958 (D-57-15): the author or the committer is the Publisher's GitHub
   * App bot (`@paperpilot/core/publisher-app`, by name or noreply address).
   */
  app: boolean;
}

export interface GateOptions {
  /** A git checkout that has both commits (the Container's restored repo, a test sandbox). */
  repo: string;
  /** The develop tip T (40 hex). */
  tip: string;
  /**
   * What readers see now: the pointer's `data_commit` (stage 4), GitHub's
   * `data_only_base` (stage 3 shadow). Must be an ancestor of T.
   */
  base: string;
  /** #880: `publish` (default) or `ingest` (no candidate, §5.2). */
  mode?: GateMode;
  /** #880 (ingest only): the tip ingested last (default: `base`). base <= cursor <= T (#881). */
  cursor?: string;
  /** publish only. */
  candidateDir?: string;
  /** Promote's allow-list (the theme directory of a publish). publish only. */
  allowedPaths?: readonly string[];
  /** The candidate freeze time (PROMOTE_AS_OF). publish only (ingest uses T's as_of). */
  eventTime?: string;
  spawn: SpawnFn;
  /** Parent directory of the temporary worktree (default: the OS temp dir). */
  workDir?: string;
  now?: () => Date;
  log?: (line: string) => void;
  /** #570: called as each gate finishes with the ms since the previous one
   * (setup counts to the next gate; G3's in-process check to G2). Report
   * only: the verdict is unchanged. */
  onStage?: (id: PublisherGateId, ms: number) => void;
  /** Overrides the refresh table (tests drop `pnpm install`, like the promote harness). */
  refreshCommands?: (tree: string, asOf: string) => Command[];
  /**
   * #1027 (design 57 §19.6 PR-a, D-57-31): where the commands run. Absent =
   * today's form: every command runs in the gated worktree (T's own code)
   * and the G8 tests and the data-only table are read from it. Set (the
   * Container's `gate.code: "image"`): called ONCE with the gated worktree
   * right after it is checked out — before the candidate overlay and before
   * any command — and returns the directory every command then runs in (a
   * copy of the image's code whose {@link GATE_TREE_DATA_DIRS} are the
   * worktree's); the G8 selection and the data-only table come from that
   * directory, never from the worktree, and argv paths into the worktree
   * outside those dirs are re-rooted there ({@link rerootArgv}). Everything
   * the gate stages, hashes and reports is still the worktree's. A throw is
   * the caller's (no verdict); nothing has run then.
   */
  execRoot?: (tree: string) => string;
  /**
   * #1202 (design 58 §8.2): G8's commands start through this spawner before G6
   * and run beside it: the same commands on the same tree, in the same order.
   * For the private form only (containerGate.ts `privateForm`): a publish on
   * one base with the image's code. Absent = one command after another.
   */
  besideSpawn?: BesideSpawnFn;
}

/** #1202: {@link SpawnFn} that does not block. */
export type BesideSpawnFn = (argv: Command, options: { cwd: string }) => Promise<SpawnResult>;

export class GateUsageError extends Error {}

/** #1027: the parts of the gated tree the image form reads (as data, through links). */
export const GATE_TREE_DATA_DIRS: readonly string[] = ["data", "schemas"];

/**
 * #1027: a command's argv for the image form: a path into the gated worktree
 * `tree` is re-rooted at `exec`, except under {@link GATE_TREE_DATA_DIRS}
 * (the same files either way: `exec` links them). An argument that holds the
 * worktree's path anywhere but at its start (`--opt=<tree>/x`) cannot be
 * re-rooted safely and is a usage error (no verdict), never passed on: it
 * would point a command of the image's code at T's code.
 */
export function rerootArgv(argv: Command, tree: string, exec: string): Command {
  const prefix = `${tree}${sep}`;
  /** `tree` as a whole path component somewhere after the start of `a`. */
  const embedded = (a: string): boolean => {
    for (let i = a.indexOf(tree, 1); i !== -1; i = a.indexOf(tree, i + 1)) {
      const next = a[i + tree.length];
      if (next === undefined || next === sep) return true;
    }
    return false;
  };
  return argv.map((a) => {
    if (a !== tree && !a.startsWith(prefix)) {
      if (embedded(a))
        throw new GateUsageError(
          `a gate command's argument embeds the gated tree's path (${a.slice(0, 200)})`,
        );
      return a;
    }
    const rel = a === tree ? "" : a.slice(prefix.length);
    if (GATE_TREE_DATA_DIRS.some((d) => rel === d || rel.startsWith(`${d}${sep}`))) return a;
    return rel === "" ? exec : join(exec, rel);
  });
}

function git(
  cwd: string,
  args: readonly string[],
): { code: number; out: string; buf: Buffer; err: string } {
  const r = spawnSync("git", args as string[], { cwd, maxBuffer: 512 * 1024 * 1024 });
  const buf = r.stdout ?? Buffer.alloc(0);
  return {
    code: r.status ?? 1,
    out: buf.toString("utf-8").trim(),
    buf,
    err: (r.stderr ?? Buffer.alloc(0)).toString("utf-8"),
  };
}

function gitOrThrow(cwd: string, args: readonly string[]): string {
  const r = git(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err.trim()}`);
  return r.out;
}

/**
 * G4(a) (#802): the audit fixture binds an audited theme's `lineage.json`
 * only (`input_sha256` is its sha256). The side files are not audited and
 * theme-feeds rewrites them weekly, so they may change like any theme's.
 */
export function isAuditBoundPath(path: string): boolean {
  return path.endsWith("/lineage.json");
}

/**
 * G4(a) (design 57 §6): the audit-bound files (`lineage.json`) of the
 * audited themes among `paths` that `changed` reports as changed.
 *  - publish: `paths` = the candidate's files, `changed` = differs from T.
 *    A publish never changes them (promote reaches the same verdict through
 *    the publish guard, G3).
 *  - ingest (#880): `paths` = the served paths `cursor..T` changed,
 *    `reaudited` = `reauditedSlugs` (fixture entry changed in `cursor..T`
 *    AND it binds T's `lineage.json`; then G3 runs with `allowReaudit: true`). Side files of audited themes (theme-feeds'
 *    weekly commit) are never findings.
 */
export function auditedChangeFailures(
  paths: readonly string[],
  audited: ReadonlySet<string>,
  opts: {
    mode: "publish" | "ingest";
    changed?: (path: string) => boolean;
    reaudited?: ReadonlySet<string>;
  },
): GateFinding[] {
  const out: GateFinding[] = [];
  for (const path of [...paths].sort()) {
    const slug = themeSlugOf(path);
    if (slug === null || !audited.has(slug) || !isAuditBoundPath(path)) continue;
    if (opts.reaudited?.has(slug)) continue;
    if (opts.changed && !opts.changed(path)) continue;
    out.push({
      slug,
      gate: "G4",
      detail:
        opts.mode === "publish"
          ? `${path}: a publish must not change an audited theme's lineage.json`
          : `${path}: an audited theme's lineage.json changes only with its audit fixture entry (re-audit PR)`,
    });
  }
  return out;
}

/** The `theme:` collection slugs of `lineage-audit-fixtures-v1.json` in `tree`, with repeats. */
function fixtureThemeIds(tree: string): string[] {
  const path = auditFixtures(layoutFor(tree));
  const doc = JSON.parse(readFileSync(path, "utf-8")) as {
    collections?: Array<{ collection_id?: unknown }>;
  };
  const slugs: string[] = [];
  for (const c of doc.collections ?? []) {
    const id = c.collection_id;
    if (typeof id === "string" && id.startsWith("theme:")) slugs.push(id.slice("theme:".length));
  }
  return slugs;
}

/** Audited theme slugs: the `theme:` collections of `lineage-audit-fixtures-v1.json` in `tree` (sorted, unique). */
export function auditedThemeSlugs(tree: string): string[] {
  return [...new Set(fixtureThemeIds(tree))].sort();
}

/**
 * #884 (#881 review): a fixture with two `theme:<slug>` entries is refused
 * (G4, not attributable). Every reader of the fixture keeps one entry per
 * collection (a Map: the last one wins), so a second entry could bind other
 * bytes than the one a reviewer reads.
 */
export function duplicateFixtureFailures(tree: string): GateFinding[] {
  const counts = new Map<string, number>();
  for (const slug of fixtureThemeIds(tree)) counts.set(slug, (counts.get(slug) ?? 0) + 1);
  return [...counts.entries()]
    .filter(([, n]) => n > 1)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([slug, n]) => ({
      slug: null,
      gate: "G4" as const,
      detail: `the audit fixture lists theme:${slug} ${n} times (one entry per audited theme)`,
    }));
}

/**
 * #884 (#881 review): G4(b) binds every audited theme of the fixture. One
 * the tree does not serve is a finding (not attributable): a correct human
 * deletion of an audited theme also removes its fixture entry (D-57-15),
 * and otherwise a deletion outside `cursor..T` (G4(a)'s range) would pass
 * with the fixture still claiming an audited theme.
 */
export function unservedAuditedFailures(
  audited: Iterable<string>,
  served: (slug: string) => boolean,
): GateFinding[] {
  return [...audited]
    .sort()
    .filter((slug) => !served(slug))
    .map((slug) => ({
      slug: null,
      gate: "G4" as const,
      detail: `audited theme ${slug} is bound by the audit fixture but not served (a deletion must also remove its fixture entry)`,
    }));
}

// sha, author name/email, committer name/email (#958: the App is told apart by either).
const NUL_FIELDS = "%H%x00%an%x00%ae%x00%cn%x00%ce";

function commitRefs(out: string): CommitRef[] {
  const refs: CommitRef[] = [];
  for (const line of out.split("\n")) {
    const [sha, author, email, committer, committerEmail] = line.split("\u0000");
    if (sha !== undefined && SHA_RE.test(sha) && author !== undefined && email !== undefined) {
      const app =
        isPublisherAppIdentity(author, email) ||
        isPublisherAppIdentity(committer ?? null, committerEmail ?? null);
      refs.push({ sha, author, author_email: email, app });
    }
  }
  return refs;
}

/**
 * #884: for each removed path, who deleted it (see `GateVerdict.removed_by`).
 * Not used for the verdict.
 *
 * `landed`: the newest deletion on the tip's first-parent line (merges
 * diffed against their first parent). `--no-renames`: a rename counts as the
 * deletion of the old path.
 *
 * `commit`: the first commit of git's default history simplification over
 * what `landed` brought in (`landed^1..landed`: the merged branch, or
 * `landed` alone), so an older deletion that was reverted since is not named
 * (#897). The path is absent at the end of that range, and the walk follows
 * the one parent that lacks it too until a commit whose parents have it: the
 * deletion, also when a merge commit itself made it. No `--diff-filter` or
 * `--diff-merges` here: the former hides such a merge, the latter also shows
 * the merges that only took a parent's deletion. Where the range has none (the
 * merge took the absence of a branch that never deleted the path) it is
 * `landed` itself.
 *
 * Known limit: when the merged branch had itself merged in a deletion that
 * the first-parent line reverted later, and `landed` then drops the path by
 * hand, `commit` is the branch's own sync merge. `landed` is right there too.
 */
export function removedByOf(
  repo: string,
  base: string,
  tip: string,
  removed: readonly string[],
): RemovedBy[] {
  const newest = (path: string, range: string, options: readonly string[]): CommitRef | null => {
    const args = ["log", ...options, `--format=${NUL_FIELDS}`, "--no-patch", range, "--", path];
    const r = git(repo, args);
    return r.code === 0 ? (commitRefs(r.out)[0] ?? null) : null;
  };
  return [...removed].sort().map((path) => {
    const landed = newest(path, `${base}..${tip}`, [
      "--first-parent",
      "--diff-merges=first-parent",
      "--no-renames",
      "--diff-filter=D",
    ]);
    const range = landed ? `${landed.sha}^1..${landed.sha}` : `${base}..${tip}`;
    const commit = newest(path, range, []) ?? landed;
    return { path, commit, landed, app: commit?.app === true || landed?.app === true };
  });
}

/** G1: the candidate's shape (§6 G1, PUB-05/06/07/18). Returns the files (repo-relative). */
export function candidateShape(
  candidateDir: string,
  allowedPaths: readonly string[],
): { files: string[]; failures: GateFinding[] } {
  const allowedParts = allowedPaths.map((p) => validateAllowlistEntry(p));
  const failures: GateFinding[] = [];
  const files: string[] = [];
  let isDir = false;
  try {
    isDir = statSync(candidateDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    return {
      files,
      failures: [
        { slug: null, gate: "G1", detail: `candidate directory does not exist: ${candidateDir}` },
      ],
    };
  }
  const root = realpathSync(candidateDir);
  let foundFile = false;
  try {
    foundFile = walkCandidateFiles(root, (parts, dir) => {
      if (dir) return;
      const path = parts.join("/");
      const slug = themeDirSlugOf(path);
      if (!isFilePermitted(parts, allowedParts)) {
        failures.push({ slug, gate: "G1", detail: `candidate path is outside allowlist: ${path}` });
        return;
      }
      if (isAggregatePath(path)) {
        failures.push({
          slug: null,
          gate: "G1",
          detail: `candidate carries the aggregate ${path}`,
        });
        return;
      }
      if (!isServedPath(path) || themeSlugOf(path) === null) {
        failures.push({ slug, gate: "G1", detail: `candidate path outside P: ${path}` });
        return;
      }
      const st = lstatSync(join(root, path));
      if ((st.mode & 0o111) !== 0) {
        failures.push({ slug, gate: "G1", detail: `${path} is executable (only mode 100644)` });
        return;
      }
      if (st.size > SERVED_MAX_FILE_BYTES) {
        failures.push({
          slug,
          gate: "G1",
          detail: `${path} exceeds ${SERVED_MAX_FILE_BYTES} bytes`,
        });
        return;
      }
      files.push(path);
    }).foundFile;
  } catch (e) {
    if (!(e instanceof CandidateSymlinkError)) throw e;
    const path = e.message.replace(/^candidate symlink is forbidden: /, "");
    failures.push({ slug: themeDirSlugOf(path), gate: "G1", detail: e.message });
  }
  if (!foundFile && failures.length === 0) {
    // PUB-07 for the Publisher (#796 decision): an empty candidate is refused.
    failures.push({ slug: null, gate: "G1", detail: "candidate contains no files (PUB-07)" });
  }
  return { files: files.sort(), failures };
}

/** G2 on the candidate's own bytes, before anything is rebuilt (so the failure has its slug). */
export function candidateContent(candidateDir: string, files: readonly string[]): GateFinding[] {
  const failures: GateFinding[] = [];
  for (const path of files) {
    const slug = themeSlugOf(path);
    const bytes = readFileSync(join(candidateDir, path));
    if (path.endsWith(".json")) {
      let data: unknown;
      try {
        data = JSON.parse(bytes.toString("utf-8"));
      } catch (e) {
        failures.push({ slug, gate: "G2", detail: `${path}: not JSON (${String(e)})` });
        continue;
      }
      if (path.endsWith("/lineage.json")) {
        for (const i of validateLineageArtifact(data, { kind: "theme" })) {
          failures.push({
            slug,
            gate: "G2",
            detail: `${path}: ${i.code} at ${i.path}: ${i.detail}`,
          });
        }
      }
    } else if (path.endsWith("/feed.xml") && bytes.toString("utf-8").trim() === "") {
      failures.push({ slug, gate: "G2", detail: `${path}: empty feed` });
    }
  }
  return failures;
}

/** Served paths that differ between `base` and the index of `tree` (raw diff, no renames). */
function servedChangesFrom(tree: string, base: string): string[] {
  const raw = gitOrThrow(tree, [
    "diff",
    "--cached",
    "--name-only",
    "--no-renames",
    base,
    "--",
    "data/published",
  ]);
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && isServedPath(l));
}

interface QualityRow {
  collection_id?: unknown;
  audit?: { checks?: Array<{ name?: unknown; status?: unknown; observed?: unknown }> };
}

/** G7: every row of the gated quality table passes `timestamp_not_future` (§3.4). */
export function timestampFailures(qualityText: string): GateFinding[] {
  const doc = JSON.parse(qualityText) as { collections?: QualityRow[] };
  const out: GateFinding[] = [];
  for (const row of doc.collections ?? []) {
    const id = typeof row.collection_id === "string" ? row.collection_id : "?";
    const check = row.audit?.checks?.find((c) => c.name === "timestamp_not_future");
    if (check && check.status !== "passed") {
      out.push({
        slug: id.startsWith("theme:") ? id.slice("theme:".length) : null,
        gate: "G7",
        detail: `${id}: timestamp_not_future ${String(check.status)} (observed ${String(check.observed)})`,
      });
    }
  }
  return out;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function emptyGates(): Array<{ id: PublisherGateId; status: GateStatus }> {
  return PUBLISHER_GATES.map((g) => ({ id: g.id, status: "not_run" as GateStatus }));
}

/** Served paths of a commit's tree (sorted). */
function servedPathsAt(repo: string, sha: string): string[] {
  return gitOrThrow(repo, ["ls-tree", "-r", "--name-only", sha, "--", "data/published"])
    .split("\n")
    .filter((p) => p !== "" && isServedPath(p))
    .sort();
}

/** Served paths whose bytes differ between two commits (raw diff, no renames). */
function servedDiff(repo: string, from: string, to: string): string[] {
  return gitOrThrow(repo, ["diff", "--name-only", "--no-renames", from, to, "--", "data/published"])
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && isServedPath(l))
    .sort();
}

/**
 * G1 in the ingest form (#880): the served paths of the gated tree's index
 * that differ from the base keep the shape a candidate must have (§6 G1):
 * a regular, non-executable file (mode 100644) within the size limit.
 * Deleted paths are not findings (they go to `removed`).
 */
export function ingestShapeFailures(tree: string, changed: readonly string[]): GateFinding[] {
  const out: GateFinding[] = [];
  if (changed.length === 0) return out;
  const staged = new Map<string, string>();
  for (const line of gitOrThrow(tree, ["ls-files", "-s", "--", ...changed]).split("\n")) {
    const m = /^([0-7]{6}) [0-9a-f]+ [0-9]\t(.+)$/.exec(line);
    if (m) staged.set(m[2]!, m[1]!);
  }
  for (const path of [...changed].sort()) {
    const mode = staged.get(path);
    if (mode === undefined) continue; // deleted on T: recorded in `removed`
    const slug = themeDirSlugOf(path);
    if (mode !== "100644") {
      out.push({ slug, gate: "G1", detail: `${path} has mode ${mode} (only mode 100644)` });
      continue;
    }
    const size = statSync(join(tree, path)).size;
    if (size > SERVED_MAX_FILE_BYTES) {
      out.push({ slug, gate: "G1", detail: `${path} exceeds ${SERVED_MAX_FILE_BYTES} bytes` });
    }
  }
  return out;
}

/**
 * G4(a) ingest form (#880): the audited themes re-audited in `cursor..tip`
 * (a human re-audit PR). A slug counts only when BOTH hold:
 *  - its audit fixture entry (`theme:<slug>` of
 *    `lineage-audit-fixtures-v1.json`) differs between `cursor` and `tip`
 *    (an entry absent at the cursor counts as changed: a newly audited theme);
 *  - the tip's entry binds the tip's bytes: its `input_sha256` equals the
 *    sha256 of the tip's `lineage.json` of that theme (#881 review: an entry
 *    whose only change is `reviewed_at`, or a re-audit at A followed by an
 *    unreviewed change at B with a stale cursor, binds other bytes).
 */
export function reauditedSlugs(
  repo: string,
  cursor: string,
  tip: string,
  fixturesRel: string,
): Set<string> {
  const entries = (sha: string): Map<string, { text: string; input: unknown }> => {
    const out = new Map<string, { text: string; input: unknown }>();
    const r = git(repo, ["show", `${sha}:${fixturesRel}`]);
    if (r.code !== 0) return out;
    const doc = JSON.parse(r.buf.toString("utf-8")) as {
      collections?: Array<{ collection_id?: unknown; input_sha256?: unknown }>;
    };
    for (const c of doc.collections ?? []) {
      const id = c.collection_id;
      if (typeof id === "string" && id.startsWith("theme:")) {
        out.set(id.slice("theme:".length), { text: JSON.stringify(c), input: c.input_sha256 });
      }
    }
    return out;
  };
  const before = entries(cursor);
  const out = new Set<string>();
  for (const [slug, entry] of entries(tip)) {
    if (before.get(slug)?.text === entry.text) continue;
    const bytes = git(repo, ["show", `${tip}:${THEMES_PREFIX}${slug}/lineage.json`]);
    if (bytes.code !== 0 || typeof entry.input !== "string") continue;
    if (entry.input === sha256(bytes.buf)) out.add(slug);
  }
  return out;
}

interface QualityTierRow {
  collection_id?: unknown;
  publication_tier?: unknown;
  audit?: { checks?: Array<{ name?: unknown; status?: unknown }> };
}

/**
 * G4(b) (design 57 §6): every audited theme the audit fixture binds (and
 * the tree serves) stays
 * `publication_tier: "audited"` with its `golden_fixture` check passed in
 * the rebuilt quality table. Not attributable to a candidate (slug null):
 * the candidate never touches an audited theme (G4(a)), and on an ingest an
 * audited theme's failure is I6 anyway.
 */
export function auditedTierFailures(qualityText: string, audited: Iterable<string>): GateFinding[] {
  const doc = JSON.parse(qualityText) as { collections?: QualityTierRow[] };
  const rows = new Map<string, QualityTierRow>();
  for (const row of doc.collections ?? []) {
    if (typeof row.collection_id === "string") rows.set(row.collection_id, row);
  }
  const out: GateFinding[] = [];
  for (const slug of [...audited].sort()) {
    const row = rows.get(`theme:${slug}`);
    if (!row) {
      out.push({
        slug: null,
        gate: "G4",
        detail: `audited theme ${slug} has no row in the rebuilt quality table`,
      });
      continue;
    }
    const golden = row.audit?.checks?.find((c) => c.name === "golden_fixture");
    if (row.publication_tier !== "audited" || golden?.status !== "passed") {
      out.push({
        slug: null,
        gate: "G4",
        detail: `audited theme ${slug}: publication_tier ${String(row.publication_tier)}, golden_fixture ${String(golden?.status ?? "missing")} (must stay audited / passed)`,
      });
    }
  }
  return out;
}

/** Run the gate. Never throws for a gate failure (that is the verdict); throws on usage errors. */
export async function runGate(options: GateOptions): Promise<GateVerdict> {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const { repo, tip, base, spawn } = options;
  const mode: GateMode = options.mode ?? "publish";
  const ingest = mode === "ingest";
  if (mode !== "publish" && mode !== "ingest") {
    throw new GateUsageError(`--mode must be publish or ingest, got ${String(mode)}`);
  }
  if (!SHA_RE.test(tip)) throw new GateUsageError(`--tip must be a 40-hex sha, got ${tip}`);
  if (!SHA_RE.test(base)) throw new GateUsageError(`--base must be a 40-hex sha, got ${base}`);
  let cursor: string | null = null;
  let eventTime: string | null = null;
  let allowedPaths: readonly string[] = [];
  if (ingest) {
    if (
      options.candidateDir !== undefined ||
      options.allowedPaths !== undefined ||
      options.eventTime !== undefined
    ) {
      throw new GateUsageError(
        "the ingest form takes no candidate, allow-list or event time (§5.2: T's as_of)",
      );
    }
    cursor = options.cursor ?? base;
    if (!SHA_RE.test(cursor))
      throw new GateUsageError(`--cursor must be a 40-hex sha, got ${cursor}`);
  } else {
    if (options.cursor !== undefined) throw new GateUsageError("--cursor is for the ingest form");
    if (options.candidateDir === undefined) throw new GateUsageError("missing --candidate");
    eventTime = options.eventTime ?? "";
    if (!AS_OF_RE.test(eventTime)) {
      throw new GateUsageError(
        `--event-time must look like 2026-08-30T00:00:00Z, got ${eventTime}`,
      );
    }
    allowedPaths = options.allowedPaths ?? [];
    if (allowedPaths.length === 0) {
      throw new GateUsageError("at least one allowed path is required");
    }
  }
  for (const sha of cursor === null ? [tip, base] : [tip, base, cursor]) {
    if (git(repo, ["cat-file", "-e", `${sha}^{commit}`]).code !== 0) {
      throw new GateUsageError(`commit not available in ${repo}: ${sha}`);
    }
  }
  if (git(repo, ["merge-base", "--is-ancestor", base, tip]).code !== 0) {
    throw new GateUsageError(`base ${base} is not an ancestor of the tip ${tip}`);
  }
  if (cursor !== null && git(repo, ["merge-base", "--is-ancestor", cursor, tip]).code !== 0) {
    throw new GateUsageError(`cursor ${cursor} is not an ancestor of the tip ${tip}`);
  }
  // #881 review: base <= cursor <= T. A cursor behind the base would let
  // cursor..T count a re-audit the readers' version already superseded.
  if (cursor !== null && git(repo, ["merge-base", "--is-ancestor", base, cursor]).code !== 0) {
    throw new GateUsageError(
      `base ${base} is not an ancestor of (or equal to) the cursor ${cursor}`,
    );
  }
  const beside = options.besideSpawn;
  if (beside !== undefined && (ingest || base !== tip || options.execRoot === undefined)) {
    throw new GateUsageError(
      "besideSpawn is for a publish on one base (base = tip) with the image's code only",
    );
  }

  let asOf: string | null = null;
  let asOfInputs: AsOfInputs | null = null;
  const gates = emptyGates();
  const failures: GateFinding[] = [];
  const deferred: string[] = [];
  const verdict = (): GateVerdict => ({
    schema: GATE_VERDICT_SCHEMA,
    mode,
    verdict: "fail",
    tip,
    base,
    cursor,
    event_time: eventTime,
    as_of: asOf,
    as_of_inputs: asOfInputs,
    gates,
    failures,
    deferred,
    changed: null,
    tree: null,
    files: null,
    files_sha256: null,
    removed: null,
    removed_by: null,
  });
  // #880 (§10): in the ingest form an audited theme's failure is not attributable (I6).
  let auditedSet: ReadonlySet<string> = new Set();
  const attribute = (f: GateFinding): GateFinding =>
    ingest && f.slug !== null && auditedSet.has(f.slug)
      ? {
          slug: null,
          gate: f.gate,
          detail: `audited theme ${f.slug} (not attributable on ingest, I6): ${f.detail}`,
        }
      : f;
  let stageStarted = performance.now();
  const mark = (id: PublisherGateId, found: readonly GateFinding[]): boolean => {
    const at = performance.now();
    options.onStage?.(id, at - stageStarted);
    stageStarted = at;
    failures.push(...found.map(attribute));
    const g = gates.find((x) => x.id === id);
    if (g) g.status = found.length > 0 ? "failed" : "passed";
    return found.length === 0;
  };

  // §3.4: as_of = max(event time, T's as_of); a future event time is refused.
  let tipAsOf: string | null = null;
  const tipQuality = git(repo, ["show", `${tip}:${QUALITY_MANIFEST_PATH}`]);
  if (tipQuality.code === 0) {
    try {
      tipAsOf = tipAsOfFromQualityManifest(tipQuality.buf.toString("utf-8"));
    } catch (e) {
      // promote.ts readTipAsOf: loud, then the pre-#785 rule (as_of = event time).
      log(
        `::error::gate: ignoring T's unreadable ${QUALITY_MANIFEST_PATH} as_of (${(e as Error).message})`,
      );
    }
  }
  if (ingest && tipAsOf === null) {
    // §3.4: an ingest's event time is T's as_of; without it nothing can be rebuilt.
    failures.push({
      slug: null,
      gate: "input",
      detail: `the tip has no readable ${QUALITY_MANIFEST_PATH} as_of (the ingest form's event time)`,
    });
    return verdict();
  }
  try {
    const r = ingest
      ? resolveAsOf({ kind: "ingest", tipAsOf, now: now() })
      : resolveAsOf({ kind: "publish", eventTime: eventTime!, tipAsOf, now: now() });
    asOf = r.asOf;
    asOfInputs = r.inputs;
    eventTime = r.inputs.event_time;
    for (const n of r.notices) log(`::warning::gate: ${n}`);
  } catch (e) {
    if (!(e instanceof FutureEventTimeError)) throw e;
    failures.push({
      slug: null,
      gate: "input",
      detail: `event time is in the future: ${e.message}`,
    });
    return verdict();
  }

  // G1: the candidate's shape (publish; the ingest form checks T's changes below).
  let shapeFiles: string[] = [];
  let candidateDir: string | null = null;
  if (!ingest) {
    const shape = candidateShape(options.candidateDir!, allowedPaths);
    if (!mark("G1", shape.failures)) return verdict();
    shapeFiles = shape.files;
    candidateDir = realpathSync(options.candidateDir!);
    // G2 (candidate bytes): attributable before the aggregates are rebuilt.
    const content = candidateContent(candidateDir, shapeFiles);
    if (content.length > 0) {
      mark("G2", content);
      return verdict();
    }
  }

  const parent = mkdtempSync(join(options.workDir ?? tmpdir(), "paperpilot-gate."));
  const tree = join(parent, "tree");
  let g8Beside: Promise<GateFinding[]> | null = null;
  try {
    gitOrThrow(repo, ["worktree", "add", "--detach", tree, tip]);
    // #1027: the image form's code (T as checked out, no candidate yet); default: T itself.
    const exec = options.execRoot === undefined ? tree : options.execRoot(tree);
    if (candidateDir !== null) {
      cpSync(candidateDir, tree, { recursive: true, dereference: false, preserveTimestamps: true });
    }
    auditedSet = new Set(auditedThemeSlugs(tree));

    const findingOf = (cmd: Command, gate: PublisherGateId, r: SpawnResult): GateFinding | null =>
      r.exitCode === 0
        ? null
        : { slug: null, gate, detail: `\`${cmd.join(" ")}\` exited ${r.exitCode}` };
    const run = (cmd: Command, gate: PublisherGateId): GateFinding | null =>
      findingOf(
        cmd,
        gate,
        exec === tree
          ? spawn(cmd, { cwd: tree })
          : spawn(rerootArgv(cmd, tree, exec), { cwd: exec }),
      );

    // G5 (build): refresh the aggregates exactly like promote, then stage.
    const refresh = (options.refreshCommands ?? ((t, a) => refreshCommandsFor("themes", t, a)))(
      tree,
      asOf,
    );
    const g5: GateFinding[] = [];
    for (const cmd of refresh) {
      const f = run(cmd, "G5");
      if (f) {
        g5.push(f);
        break;
      }
    }
    if (g5.length > 0) {
      mark("G5", g5);
      return verdict();
    }
    const sharedPaths = sharedPathsForMode(LAYOUT_MODE).themes;
    const stage = (): void => {
      // ingest: no candidate, only the rebuilt aggregates are staged (§5.2).
      if (allowedPaths.length > 0) gitOrThrow(tree, ["add", "-A", "--", ...allowedPaths]);
      gitOrThrow(tree, ["add", "-A", "--", ...sharedPaths]);
    };
    stage();
    if (git(tree, ["diff", "--quiet"]).code !== 0) {
      g5.push({
        slug: null,
        gate: "G5",
        detail: "refresh produced tracked changes outside the promotion allowlist",
      });
    }
    const untracked = gitOrThrow(tree, ["ls-files", "--others", "--exclude-standard"]);
    if (untracked !== "") {
      g5.push({
        slug: null,
        gate: "G5",
        detail: `refresh produced untracked files outside the promotion allowlist: ${untracked.split("\n").slice(0, 20).join(", ")}`,
      });
    }
    for (const p of sharedPaths) {
      if (!existsSync(join(tree, p)))
        g5.push({ slug: null, gate: "G5", detail: `refresh did not produce ${p}` });
    }
    const changedFromBase = servedChangesFrom(tree, base);
    if (ingest) {
      // G1 (ingest form): the shape of the served paths T changed since the base.
      if (!mark("G1", ingestShapeFailures(tree, changedFromBase))) {
        return verdict();
      }
    }
    if (!mark("G5", g5)) return verdict();
    const treeBefore = gitOrThrow(tree, ["write-tree"]);

    // G4(a) inputs of the ingest form: what `cursor..T` changed, and the re-audits.
    const fixturesRel = relative(tree, auditFixtures(layoutFor(tree)))
      .split(sep)
      .join("/");
    const reaudited =
      cursor !== null ? reauditedSlugs(repo, cursor, tip, fixturesRel) : new Set<string>();

    // G2 (P diff from the base: deletion, contract) + G3 (publish guard):
    // the data-only table's row 2, in-process with the same function.
    const served = checkServedChanges({
      repoRoot: tree,
      base,
      changed: changedFromBase,
      now,
      warn: (m) => log(`::warning::gate: ${m}`),
      ...(ingest ? { deletions: "record" as const, reaudited } : {}),
    });
    if (
      !mark(
        "G2",
        served.filter((f) => f.gate === "G2"),
      )
    ) {
      mark(
        "G3",
        served.filter((f) => f.gate === "G3"),
      );
      return verdict();
    }
    if (
      !mark(
        "G3",
        served.filter((f) => f.gate === "G3"),
      )
    )
      return verdict();

    // The rest of the data-only table, by the §6.1 mapping.
    // #1027: from the code the commands run (the image form: the image's tests).
    const table = validateDataOnlyCommandsFor(exec, base);
    const spawned = new Map<PublisherGateId, Command[]>();
    for (const cmd of table) {
      const m = mappingRowOf(cmd);
      if (!m)
        throw new Error(`data-only table command without a §6.1 mapping row: ${cmd.join(" ")}`);
      if (m.destination === PAGES_PREDEPLOY) {
        deferred.push(cmd.join(" "));
        continue;
      }
      const dest = m.destination;
      if (dest.includes("G1") || dest.includes("G8") || dest.includes("G9")) continue; // in-process / rebuilt below
      const first = PUBLISHER_GATES.find((g) => dest.includes(g.id))!.id;
      spawned.set(first, [...(spawned.get(first) ?? []), cmd]);
    }
    const runAll = (id: PublisherGateId, extra: GateFinding[] = []): boolean => {
      const found = [...extra];
      for (const cmd of found.length > 0 ? [] : (spawned.get(id) ?? [])) {
        const f = run(cmd, id);
        if (f) {
          found.push(f);
          break;
        }
      }
      return mark(id, found);
    };

    // G4: (a) a publish never changes an audited theme's lineage.json; an
    // ingest only with a re-audit that binds T's bytes (#880, #881); (b) the
    // rebuilt quality table keeps every audited theme audited + golden passed
    // (in-process, #881), then row 6 (`auditLineageQualityCli`).
    // Only lineage.json: it is the one file the audit fixture binds
    // (`input_sha256`); theme-feeds commits the side files (feed.xml,
    // new-papers.json, code-links.json) of every theme weekly (#802).
    const g4a = ingest
      ? auditedChangeFailures(servedDiff(repo, cursor!, tip), auditedSet, {
          mode: "ingest",
          reaudited,
        })
      : auditedChangeFailures(shapeFiles, auditedSet, {
          mode: "publish",
          changed: (path) => {
            const before = git(repo, ["show", `${tip}:${path}`]);
            return before.code !== 0 || !before.buf.equals(readFileSync(join(tree, path)));
          },
        });
    // (b) every audited theme of the fixture (#884: all of them, one entry
    // each) is served and stays audited in the rebuilt table (#881). A theme
    // a human PR removed must leave the fixture in the same PR (D-57-15).
    const servedLineage = (slug: string): boolean =>
      existsSync(join(tree, `${THEMES_PREFIX}${slug}/lineage.json`));
    const g4b = [
      ...duplicateFixtureFailures(tree),
      ...unservedAuditedFailures(auditedSet, servedLineage),
      ...auditedTierFailures(
        readFileSync(join(tree, QUALITY_MANIFEST_PATH), "utf-8"),
        [...auditedSet].filter(servedLineage),
      ),
    ];
    if (!runAll("G4", [...g4a, ...g4b])) return verdict();
    if (beside !== undefined) {
      g8Beside = (async () => {
        const found: GateFinding[] = [];
        for (const { pkg, files } of selectGateDataTests(exec)) {
          const cmd = dataOnlyTestCommand(pkg, files);
          const f = findingOf(cmd, "G8", await beside(rerootArgv(cmd, tree, exec), { cwd: exec }));
          if (f) found.push(f);
        }
        return found;
      })();
      // Awaited below and in `finally`; a G6 / G7 failure must not leave it unhandled.
      g8Beside.catch(() => {});
    }
    if (!runAll("G6")) return verdict();

    // G7: the overlap rule of promote.ts (a candidate's) and every row of the rebuilt table.
    const g7: GateFinding[] = [];
    if (candidateDir !== null) {
      try {
        assertCandidateNotMaskedByOverlap(candidateGeneratedAts(candidateDir), eventTime!, asOf);
      } catch (e) {
        g7.push({
          slug: themeSlugOf(shapeFiles.find((f) => f.endsWith("/lineage.json")) ?? "") ?? null,
          gate: "G7",
          detail: (e as Error).message,
        });
      }
    }
    g7.push(...timestampFailures(readFileSync(join(tree, QUALITY_MANIFEST_PATH), "utf-8")));
    if (!mark("G7", g7)) return verdict();

    // G8 / G9: the published-data half of the test selection, and its no-skip gate.
    const selected = selectGateDataTests(exec);
    const g8: GateFinding[] = g8Beside === null ? [] : await g8Beside;
    for (const { pkg, files } of g8Beside === null ? selected : []) {
      const f = run(dataOnlyTestCommand(pkg, files), "G8");
      if (f) g8.push(f);
    }
    if (!mark("G8", g8)) return verdict();
    const g9 = run(noSkipGateCommand(selected.map(({ pkg }) => pkg)), "G9");
    if (!mark("G9", g9 ? [g9] : [])) return verdict();

    // G10: the tree the gates ran on is the tree that would be committed.
    stage();
    const g10: GateFinding[] = [];
    const treeAfter = gitOrThrow(tree, ["write-tree"]);
    if (treeAfter !== treeBefore) {
      g10.push({
        slug: null,
        gate: "G10",
        detail: "the gates changed the tree (hash before and after differ)",
      });
    }
    if (git(tree, ["diff", "--quiet"]).code !== 0) {
      g10.push({
        slug: null,
        gate: "G10",
        detail: "tracked changes outside the allowlist after the gates",
      });
    }
    const untrackedAfter = gitOrThrow(tree, ["ls-files", "--others", "--exclude-standard"]);
    if (untrackedAfter !== "") {
      g10.push({
        slug: null,
        gate: "G10",
        detail: `untracked files after the gates: ${untrackedAfter.split("\n").slice(0, 20).join(", ")}`,
      });
    }
    if (!mark("G10", g10)) return verdict();

    const files: Record<string, string> = {};
    const listed = gitOrThrow(tree, ["ls-files", "--cached", "--", "data/published"]);
    for (const path of listed
      .split("\n")
      .filter((p) => p !== "" && isServedPath(p))
      .sort()) {
      files[path] = sha256(readFileSync(join(tree, path)));
    }
    // Empty for a publish (G2 refuses a deleting candidate); the ingest form's record (I8).
    const removed = servedPathsAt(repo, base).filter((p) => !(p in files));
    return {
      ...verdict(),
      verdict: "pass",
      changed: git(tree, ["diff", "--cached", "--quiet", tip]).code !== 0,
      tree: treeAfter,
      files,
      files_sha256: sha256(Buffer.from(servedFilesDigestText(files), "utf-8")),
      removed,
      removed_by: removedByOf(repo, base, tip, removed),
    };
  } finally {
    // #1202: never remove the tree under tests that still run.
    if (g8Beside !== null) await g8Beside.catch(() => {});
    rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    git(repo, ["worktree", "prune"]);
  }
}
