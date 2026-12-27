/**
 * #1027 (design 57 §19.6 PR-a, D-57-31 ★a): the gate's `image` code form.
 *
 * Today's form (`tree`) runs every gate command from the gated tree T
 * (`node --import tsx <T>/apps/...`, cwd = T), so T's code decides G5–G9 and
 * can read the run's env from `/proc` (design 57 §19.4 G2). The image form
 * runs the same commands from a COPY of the image's own code, in which only
 * `data/` and `schemas/` are T's (symlinks into the gated worktree): T is
 * read as data, never executed.
 *
 * Before anything runs, image code only READS T (nothing of T is imported or
 * spawned) and refuses with no verdict when:
 *  - `unsafe_tree`: T's `data/` or `schemas/` is not a directory of plain
 *    files (a symlink, a gitlink or an executable there could lead a
 *    command's path outside the data, CX5);
 *  - `code_drift`: T's drift set (`release/gate/driftSet.ts`, the import
 *    closure of the gate's commands and tests plus the manifests, lockfile
 *    and TS/vitest configs they run with) differs from the image's by one
 *    path or one byte, or a file of it is not a regular file inside T — the
 *    verdict would otherwise mean "image code on T's data" for a T whose
 *    own gate code says otherwise (CX1–CX3, CX9). The same holds when the
 *    image has no code record, or its copy no longer matches the record.
 *
 * The image's record (`IMAGE_CODE_FILE`, written at build time by
 * `imageCodeCli.ts`, root-owned): its revision (the build's `GIT_SHA`) and
 * the sha256 of every file of its own drift set.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { computeDriftSet, DRIFT_SET_SCHEMA, type DriftSet } from "../../release/gate/driftSet.js";
import { GATE_TREE_DATA_DIRS } from "../../release/gate/gate.js";

export const IMAGE_CODE_SCHEMA = "paperpilot-image-code-v1";
/** The image's code record, under the image's repository root (written by `imageCodeCli.ts`). */
export const IMAGE_CODE_FILE = ".paperpilot-image-code.json";
/**
 * What the copy of the image's code holds (relative to the image's root):
 * the workspace packages and the root manifests / configs the commands
 * resolve with. Never `data/` or `schemas/` (those are T's) and never the
 * record itself. `node_modules` is the image's own install (a link).
 */
export const IMAGE_CODE_COPY: readonly string[] = [
  "apps",
  "packages",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "biome.json",
];
/** The only parts of T the image form reads (as data): release/gate's. */
export const TREE_DATA_DIRS: readonly string[] = GATE_TREE_DATA_DIRS;
/** One stderr line when the image form is set up (revision, number of files checked). */
export const RUN_IMAGE_CODE_LINE_PREFIX = "PAPERPILOT_RUN_IMAGE_CODE ";

const SHA256_RE = /^[0-9a-f]{64}$/;
const REVISION_RE = /^(?:[0-9a-f]{40}|unknown)$/;
/** At most this many paths are named in a refusal. */
const NAMED_MAX = 20;

export type GateCodeReason = "code_drift" | "unsafe_tree";

/** No verdict in the image form (the caller reports `reason`). */
export class GateCodeError extends Error {
  constructor(
    readonly reason: GateCodeReason,
    message: string,
  ) {
    super(message);
    this.name = "GateCodeError";
  }
}

export interface ImageCodeRecord {
  schema: typeof IMAGE_CODE_SCHEMA;
  /** The commit the image was built from (`GIT_SHA`), or `unknown`. */
  revision: string;
  drift_set: DriftSet;
  /** sha256 of every file of `drift_set.files`, by path. */
  sha256: Record<string, string>;
}

function sha256Of(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * The sha256 of `root/rel` when it is a regular file reached without any
 * symlink (its real path is exactly `realRoot/rel`), else null.
 */
function regularFileSha(realRoot: string, root: string, rel: string): string | null {
  const p = join(root, rel);
  try {
    if (!lstatSync(p).isFile()) return null;
    if (realpathSync(p) !== join(realRoot, ...rel.split("/"))) return null;
    return sha256Of(readFileSync(p));
  } catch {
    return null;
  }
}

/** Build time: the record of the image whose repository root is `root`. */
export function buildImageCodeRecord(root: string, revision: string): ImageCodeRecord {
  if (!REVISION_RE.test(revision)) throw new Error(`bad revision: ${revision}`);
  const drift = computeDriftSet(root);
  const realRoot = realpathSync(root);
  const sha256: Record<string, string> = {};
  for (const f of drift.files) {
    const sha = regularFileSha(realRoot, root, f);
    if (sha === null) throw new Error(`image code record: ${f} is not a regular file`);
    sha256[f] = sha;
  }
  return { schema: IMAGE_CODE_SCHEMA, revision, drift_set: drift, sha256 };
}

export function serializeImageCodeRecord(r: ImageCodeRecord): string {
  return `${JSON.stringify(r, null, 2)}\n`;
}

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** The image's record under `appRoot`; any problem is `code_drift` (no verdict). */
export function readImageCodeRecord(appRoot: string): ImageCodeRecord {
  return readImageCode(appRoot).record;
}

/**
 * #1027 (review M1): the image's record and the sha256 of its file's bytes
 * (the digest the wrapper confirms to the pipeline DO and the release
 * manifest names, `gate_code_record`), read once; any problem is
 * `code_drift`.
 */
export function readImageCode(appRoot: string): { record: ImageCodeRecord; sha256: string } {
  let doc: unknown;
  let digest: string;
  try {
    const bytes = readFileSync(join(appRoot, IMAGE_CODE_FILE));
    digest = sha256Of(bytes);
    doc = JSON.parse(bytes.toString("utf-8"));
  } catch (e) {
    throw new GateCodeError(
      "code_drift",
      `the image has no readable ${IMAGE_CODE_FILE} (${(e as Error).message.slice(0, 200)})`,
    );
  }
  const bad = (why: string): never => {
    throw new GateCodeError("code_drift", `the image's ${IMAGE_CODE_FILE} is invalid: ${why}`);
  };
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) bad("not an object");
  const r = doc as Record<string, unknown>;
  if (r.schema !== IMAGE_CODE_SCHEMA) bad("schema");
  if (typeof r.revision !== "string" || !REVISION_RE.test(r.revision)) bad("revision");
  const d = r.drift_set as Record<string, unknown> | null;
  if (
    typeof d !== "object" ||
    d === null ||
    d.schema !== DRIFT_SET_SCHEMA ||
    !isStringArray(d.entry_points) ||
    !isStringArray(d.files) ||
    !isStringArray(d.external_packages)
  )
    bad("drift_set");
  const s = r.sha256 as Record<string, unknown> | null;
  if (typeof s !== "object" || s === null || Array.isArray(s)) bad("sha256");
  const files = (d as unknown as DriftSet).files;
  const keys = Object.keys(s as object).sort();
  if (keys.length !== files.length || [...files].sort().some((f, i) => f !== keys[i]))
    bad("sha256 does not list exactly the drift set's files");
  for (const f of files) {
    const v = (s as Record<string, unknown>)[f];
    if (typeof v !== "string" || !SHA256_RE.test(v)) bad(`sha256 of ${f}`);
  }
  return { record: doc as ImageCodeRecord, sha256: digest };
}

function named(paths: readonly string[]): string {
  const head = paths.slice(0, NAMED_MAX).join(", ");
  return paths.length > NAMED_MAX ? `${head}, … (${paths.length} in all)` : head;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * `code_drift` (CX1–CX3, CX9): how T's drift set differs from the image's,
 * computed by image code READING T (TypeScript's import scanner over T's
 * files; nothing of T runs). Empty = identical: the same entry points, the
 * same files byte for byte (each a regular file inside T, no symlink on the
 * way), the same external packages.
 */
export function codeDriftProblems(image: ImageCodeRecord, root: string): string[] {
  let t: DriftSet;
  try {
    t = computeDriftSet(root);
  } catch (e) {
    return [`T's drift set cannot be computed: ${(e as Error).message.slice(0, 200)}`];
  }
  const problems: string[] = [];
  const img = image.drift_set;
  if (!sameList(t.entry_points, img.entry_points)) {
    const a = new Set(img.entry_points);
    const b = new Set(t.entry_points);
    const diff = [
      ...t.entry_points.filter((x) => !a.has(x)).map((x) => `+${x}`),
      ...img.entry_points.filter((x) => !b.has(x)).map((x) => `-${x}`),
    ];
    problems.push(`entry points differ (${named(diff)})`);
  }
  if (!sameList(t.external_packages, img.external_packages))
    problems.push(
      `external packages differ (T: ${t.external_packages.join(",")}; image: ${img.external_packages.join(",")})`,
    );
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return [...problems, "T's root is unreadable"];
  }
  const differing: string[] = [];
  for (const f of [...new Set([...t.files, ...img.files])].sort()) {
    const want = image.sha256[f];
    if (want === undefined || regularFileSha(realRoot, root, f) !== want) differing.push(f);
  }
  if (differing.length > 0) problems.push(`files differ: ${named(differing)}`);
  return problems;
}

/**
 * `unsafe_tree` (CX5): T's `data/` and `schemas/` must be git trees of plain
 * `100644` files only — no symlink, no gitlink, no executable — since the
 * image form links both into the copy of the image's code. `tree` is the
 * gated worktree (its HEAD is T, or the commit holding T's tree).
 */
export function unsafeTreeProblems(tree: string): string[] {
  const ls = (args: string[]): string[] | null => {
    const r = spawnSync("git", ["ls-tree", "-z", ...args, "HEAD", "--", ...TREE_DATA_DIRS], {
      cwd: tree,
      maxBuffer: 256 * 1024 * 1024,
    });
    if (r.status !== 0) return null;
    return r.stdout
      .toString("utf-8")
      .split("\0")
      .filter((l) => l !== "");
  };
  const top = ls([]);
  const all = ls(["-r"]);
  if (top === null || all === null) return ["git ls-tree failed on the gated tree"];
  const problems: string[] = [];
  for (const dir of TREE_DATA_DIRS) {
    const entry = top.find((l) => l.slice(l.indexOf("\t") + 1) === dir);
    if (entry === undefined) problems.push(`${dir}/ is missing`);
    else if (!entry.startsWith("040000 tree ")) problems.push(`${dir} is not a directory`);
  }
  const odd = all
    .filter((l) => !l.startsWith("100644 blob "))
    .map((l) => `${l.slice(l.indexOf("\t") + 1)} (${l.slice(0, 6)})`);
  if (odd.length > 0) problems.push(`not a plain file: ${named(odd)}`);
  return problems;
}

/**
 * The copy of the image's code the commands run in: `<parent of tree>/exec`
 * (removed with the gate's own directory). The image's `IMAGE_CODE_COPY`
 * entries copied (symlinks inside, such as pnpm's per-package
 * `node_modules`, kept as they are: they resolve into the image's install),
 * `node_modules` → the image's install, `data` / `schemas` → the gated
 * worktree's (T's data, the candidate overlaid later, the rebuilt aggregates
 * written through them).
 */
export function makeImageExecRoot(appRoot: string, tree: string): string {
  const exec = join(dirname(tree), "exec");
  mkdirSync(exec);
  for (const name of IMAGE_CODE_COPY) {
    const src = join(appRoot, name);
    if (!existsSync(src)) continue;
    cpSync(src, join(exec, name), { recursive: true, verbatimSymlinks: true });
  }
  if (existsSync(join(appRoot, "node_modules")))
    symlinkSync(realpathSync(join(appRoot, "node_modules")), join(exec, "node_modules"));
  for (const dir of TREE_DATA_DIRS) symlinkSync(join(tree, dir), join(exec, dir));
  return exec;
}

/** The copy's drift-set files (outside T's data) that differ from the image's record. */
export function execCopyProblems(image: ImageCodeRecord, exec: string): string[] {
  const realExec = realpathSync(exec);
  const differing = image.drift_set.files
    .filter((f) => !TREE_DATA_DIRS.some((d) => f.startsWith(`${d}/`)))
    .filter((f) => regularFileSha(realExec, exec, f) !== image.sha256[f]);
  return differing.length > 0
    ? [`the image's code differs from its record: ${named(differing)}`]
    : [];
}

/**
 * The `execRoot` of release/gate's `runGate` for the image form: called with
 * the gated worktree right after it is checked out (before the candidate
 * overlay and before any command). Checks, in order: the image's record,
 * T's data shape, T's drift set against the record, the copy against the
 * record — any problem is a `GateCodeError` (no verdict; nothing ran).
 *
 * #1032: `startupRecord` (the digest the wrapper confirmed at startup,
 * `image_code`) is compared with the sha256 of the record read here, first of
 * all: a different digest means the record changed between the report and the
 * gate, so the gate would label a release with a record nobody confirmed —
 * `code_drift`, no verdict. Absent = no startup digest to compare.
 */
export function imageCodeExecRoot(
  appRoot: string,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
  startupRecord?: string,
): (tree: string) => string {
  return (tree) => {
    const { record: image, sha256: recordSha256 } = readImageCode(appRoot);
    if (startupRecord !== undefined && recordSha256 !== startupRecord)
      throw new GateCodeError(
        "code_drift",
        `the image's ${IMAGE_CODE_FILE} changed after the wrapper confirmed it (startup ${startupRecord}, now ${recordSha256})`,
      );
    const unsafe = unsafeTreeProblems(tree);
    if (unsafe.length > 0) throw new GateCodeError("unsafe_tree", unsafe.join("; "));
    const drift = codeDriftProblems(image, tree);
    if (drift.length > 0)
      throw new GateCodeError(
        "code_drift",
        `T's gate code is not the image's (revision ${image.revision}): ${drift.join("; ")}`,
      );
    const exec = makeImageExecRoot(appRoot, tree);
    const copy = execCopyProblems(image, exec);
    if (copy.length > 0) throw new GateCodeError("code_drift", copy.join("; "));
    log(
      `${RUN_IMAGE_CODE_LINE_PREFIX}${JSON.stringify({
        code: "image",
        revision: image.revision,
        // #1027 S4: the digest this wrapper confirmed at startup (run-code.ts)
        record_sha256: recordSha256,
        files: image.drift_set.files.length,
        entry_points: image.drift_set.entry_points.length,
      })}`,
    );
    return exec;
  };
}
