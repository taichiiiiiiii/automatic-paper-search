/**
 * design 57 §5.5 (D-57-4 ★a, #796 PR5): the drift set — the files whose
 * change between the image's `code_sha` and the tip T makes the Container
 * wait (up to 30 min) for a new image instead of gating with code that
 * differs from what develop's promote would run.
 *
 * The set is the import closure of the gate and aggregate CLIs (the gate
 * CLI itself, the refresh table of `refreshCommandsFor("themes")`, every
 * command of the data-only table the gate runs, and the G8 test files),
 * plus the package manifests and lockfile they resolve dependencies with.
 * It is computed from the sources (TypeScript's own import scanner) and
 * pinned in `drift-set-v1.json`; `test/release/gate/driftSet.test.ts`
 * fails when the closure changes and the pinned list was not regenerated:
 *
 *   tsx apps/pipeline/src/release/gate/driftSetCli.ts --write
 *
 * Not `apps/pipeline/**` as a whole: code merges that cannot change a gate
 * verdict or a published byte must not hold publication (§5.5: 96
 * first-parent code commits in 30 days). Runtime file reads (`schemas/`,
 * `data/config/`) are not imports; they come from T, like the data.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, sep } from "node:path";
import ts from "typescript";
import { selectGateDataTests } from "../dataOnly.js";
import { refreshCommandsFor, validateDataOnlyCommandsFor } from "../promoteHooks.js";
import { mappingRowOf, PAGES_PREDEPLOY } from "../publisherGates.js";

export const DRIFT_SET_SCHEMA = "paperpilot-gate-drift-set-v1";
export const DRIFT_SET_FILE = "apps/pipeline/src/release/gate/drift-set-v1.json";
export const GATE_CLI = "apps/pipeline/src/release/gate/gateCli.ts";

/** Always in the set: dependency resolution and the TS/vitest config the CLIs run with. */
const ALWAYS: readonly string[] = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
];

export interface DriftSet {
  schema: typeof DRIFT_SET_SCHEMA;
  entry_points: string[];
  files: string[];
  external_packages: string[];
}

const toPosix = (p: string): string => p.split(sep).join("/");

/** Repo-relative TS entry of a `pnpm exec tsx <file> ...` command, or null. */
function tsxEntry(cmd: readonly string[]): string | null {
  return cmd[0] === "pnpm" && cmd[1] === "exec" && cmd[2] === "tsx" && cmd[3] ? cmd[3] : null;
}

/** The entry points of the drift set in `root` (sorted, repo-relative). */
export function driftEntryPoints(root: string): string[] {
  const entries = new Set<string>([GATE_CLI]);
  for (const cmd of refreshCommandsFor("themes", root, "2026-01-01T00:00:00Z")) {
    const e = tsxEntry(cmd);
    if (e) entries.add(e);
  }
  for (const cmd of validateDataOnlyCommandsFor(root, "0".repeat(40))) {
    const m = mappingRowOf(cmd);
    if (!m || m.destination === PAGES_PREDEPLOY) continue;
    const e = tsxEntry(cmd);
    if (e) entries.add(e);
  }
  for (const { pkg, files } of selectGateDataTests(root)) {
    for (const f of files) entries.add(`${pkg}/${f}`);
  }
  return [...entries].sort();
}

interface WorkspacePackage {
  dir: string;
  exports: Record<string, string>;
}

function workspacePackages(root: string): Map<string, WorkspacePackage> {
  const out = new Map<string, WorkspacePackage>();
  for (const group of ["apps", "packages"]) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const name of readdirSync(groupDir)) {
      const pj = join(groupDir, name, "package.json");
      if (!existsSync(pj)) continue;
      const doc = JSON.parse(readFileSync(pj, "utf-8")) as {
        name?: string;
        exports?: Record<string, string> | string;
        main?: string;
      };
      if (!doc.name) continue;
      const exports =
        typeof doc.exports === "string"
          ? { ".": doc.exports }
          : (doc.exports ?? (doc.main ? { ".": doc.main } : {}));
      out.set(doc.name, { dir: `${group}/${name}`, exports });
    }
  }
  return out;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Resolve a relative specifier the way tsx/TS do for this repo (`.js` → `.ts`). */
function resolveRelative(root: string, fromRel: string, spec: string): string | null {
  const base = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  const candidates = [base];
  if (/\.(?:js|mjs|cjs)$/.test(base)) {
    const stem = base.replace(/\.(?:js|mjs|cjs)$/, "");
    candidates.unshift(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`);
  } else if (!/\.[a-z]+$/.test(base)) {
    candidates.push(`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`);
  }
  for (const c of candidates) if (isFile(join(root, c))) return c;
  return null;
}

/** Compute the drift set of the checkout at `root`. */
export function computeDriftSet(root: string): DriftSet {
  const packages = workspacePackages(root);
  const entryPoints = driftEntryPoints(root);
  const files = new Set<string>(ALWAYS.filter((p) => existsSync(join(root, p))));
  const externals = new Set<string>();
  const pkgDirs = new Set<string>();
  const queue = [...entryPoints];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const rel = queue.pop()!;
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (!isFile(join(root, rel))) throw new Error(`drift set: missing file ${rel}`);
    files.add(rel);
    const pkg = [...packages.values()].find((p) => rel.startsWith(`${p.dir}/`));
    if (pkg) pkgDirs.add(pkg.dir);
    if (!/\.(?:ts|tsx|mts|js|mjs)$/.test(rel)) continue;
    const info = ts.preProcessFile(readFileSync(join(root, rel), "utf-8"), true, false);
    for (const { fileName: spec } of info.importedFiles) {
      if (spec.startsWith(".")) {
        const target = resolveRelative(root, rel, spec);
        if (target === null) throw new Error(`drift set: cannot resolve ${spec} from ${rel}`);
        queue.push(target);
        continue;
      }
      if (spec.startsWith("node:")) continue;
      const parts = spec.split("/");
      const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? spec);
      const sub = spec.slice(name.length);
      const ws = packages.get(name);
      if (!ws) {
        externals.add(name);
        continue;
      }
      const target = ws.exports[`.${sub}`];
      if (!target) throw new Error(`drift set: ${spec} is not exported by ${name}`);
      queue.push(posix.normalize(posix.join(ws.dir, target)));
    }
  }
  for (const dir of pkgDirs) {
    for (const f of ["package.json", "tsconfig.json", "vitest.config.ts"]) {
      if (existsSync(join(root, dir, f))) files.add(`${dir}/${f}`);
    }
  }
  return {
    schema: DRIFT_SET_SCHEMA,
    entry_points: entryPoints,
    files: [...files].sort(),
    external_packages: [...externals].sort(),
  };
}

/** True when any of `changedPaths` (e.g. `git diff --name-only code_sha T`) is in the set. */
export function driftSetChanged(
  set: Pick<DriftSet, "files">,
  changedPaths: readonly string[],
): boolean {
  const files = new Set(set.files);
  return changedPaths.some((p) => files.has(toPosix(p)));
}

/** The pinned set (`drift-set-v1.json`) of the checkout at `root`. */
export function readPinnedDriftSet(root: string): DriftSet {
  return JSON.parse(readFileSync(join(root, DRIFT_SET_FILE), "utf-8")) as DriftSet;
}

export function serializeDriftSet(set: DriftSet): string {
  return `${JSON.stringify(set, null, 2)}\n`;
}
