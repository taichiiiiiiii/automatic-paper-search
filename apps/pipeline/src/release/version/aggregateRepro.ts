/**
 * design 57 §12 PR3b (#789) / design 56 §9: how often do the three
 * aggregates rebuilt from a develop commit's own tree equal the bytes that
 * commit carries? The Publisher (stage 3+) rebuilds them on every job
 * (§5.2); a mismatch means it would commit where the GitHub writer did not.
 *
 * For each develop data commit C: restore C's `data/published` (minus the
 * big files no aggregate reads) and `data/config`, rebuild with the CURRENT
 * code — the same three steps as `refreshCommandsFor("themes")`, in that
 * order, with as_of = C's own `lineage-quality-v1.json` as_of — and compare
 * byte for byte. `themes/_quality.json` carried the wall clock before PR2
 * (#787), so for commits before PR2 it is reported apart and also compared
 * with `generated_at` masked (what the PR2 rule would have produced).
 *
 * Read-only: git objects are read with `git archive`; nothing is written to
 * the repository.
 */

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildManifest,
  manifestPayload,
  parseTime,
} from "../../lineage/quality/buildLineageQuality.js";
import { writeThemeQuality } from "../../lineage/theme/computeThemeQuality.js";
import { writeManifest } from "../../lineage/theme/generateThemesManifest.js";
import { tipAsOfFromQualityManifest } from "./asOf.js";
import { AGGREGATE_PATHS, THEMES_PREFIX } from "./servedPaths.js";

/** The three aggregates by role (same strings as P's exact paths). */
export const MANIFEST_PATH = pick("themes-manifest.json");
export const THEME_QUALITY_PATH = pick("_quality.json");
export const LINEAGE_QUALITY_PATH = pick("lineage-quality-v1.json");

function pick(suffix: string): string {
  const found = AGGREGATE_PATHS.find((p) => p.endsWith(`/${suffix}`));
  if (!found) throw new Error(`aggregate ${suffix} not in P`);
  return found;
}

/** Big published files no aggregate builder reads (kept out of the restore). */
export const RESTORE_EXCLUDES: readonly string[] = [
  "data/published/paper-details-v1",
  "data/published/search-paper-ids-v1",
  "data/published/search-index-v2.json",
  "data/published/search-index.json",
  "data/published/identity-aliases-v1.json",
];

/**
 * `match_masked` (#966 item 6, only `_quality.json`, only when the caller pins
 * it to the committed `generated_at`): the bytes differ in `generated_at`
 * alone (that stamp did not round-trip) — counted apart from `match`.
 */
export type FileVerdict = "match" | "match_masked" | "mismatch" | "missing";

/**
 * Whose code rebuilds the aggregates: `own` = the commit's own aggregate
 * CLIs (what the GitHub writer ran: a data commit carries its parent's
 * code) — the reproducibility of the writer itself; `current` = this
 * checkout's code (what a Publisher image at the tip would produce).
 */
export type CodeMode = "own" | "current";

export interface CommitRepro {
  code: CodeMode;
  sha: string;
  date: string;
  subject: string;
  as_of: string | null;
  /** C contains the PR2 merge (so `_quality.json` is pinned to as_of). */
  after_pr2: boolean;
  files: Record<string, FileVerdict>;
  /** `_quality.json` with `generated_at` masked on both sides. */
  theme_quality_masked?: FileVerdict;
  /** First differing JSON paths per mismatching file (at most 8 each). */
  diffs?: Record<string, string[]>;
  error?: string;
}

/** JSON paths where `a` and `b` differ (depth-first, at most `limit`). */
export function jsonDiffPaths(a: unknown, b: unknown, limit = 8, at = "$"): string[] {
  const out: string[] = [];
  const walk = (x: unknown, y: unknown, path: string): void => {
    if (out.length >= limit) return;
    if (x === y) return;
    const ox = x !== null && typeof x === "object";
    const oy = y !== null && typeof y === "object";
    if (!ox || !oy || Array.isArray(x) !== Array.isArray(y)) {
      out.push(path);
      return;
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) out.push(`${path}.length(${x.length}!=${y.length})`);
      const n = Math.min(x.length, y.length);
      for (let i = 0; i < n && out.length < limit; i += 1) {
        const id = idOf(x[i]) ?? idOf(y[i]);
        walk(x[i], y[i], id ? `${path}[${id}]` : `${path}[${i}]`);
      }
      return;
    }
    const xo = x as Record<string, unknown>;
    const yo = y as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(xo), ...Object.keys(yo)])].sort();
    for (const k of keys) {
      if (out.length >= limit) return;
      if (!(k in xo) || !(k in yo)) out.push(`${path}.${k}${k in xo ? "(-)" : "(+)"}`);
      else walk(xo[k], yo[k], `${path}.${k}`);
    }
  };
  walk(a, b, at);
  return out;
}

function idOf(v: unknown): string | null {
  if (v === null || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  for (const k of ["collection_id", "slug", "id"]) {
    if (typeof r[k] === "string") return r[k] as string;
  }
  return null;
}

/** Rebuild the three aggregates inside `root` (a restored tree) at `asOf`. */
export function rebuildAggregates(
  root: string,
  asOf: string,
  /** `_quality.json`'s `now` (default: `asOf`); #966 item 6 passes the committed `generated_at`. */
  qualityNow: string = asOf,
): Record<string, Buffer> {
  const themesDir = join(root, THEMES_PREFIX);
  writeManifest(themesDir);
  writeThemeQuality({ themesDir, now: parseTime(qualityNow) });
  const read = (rel: string) => JSON.parse(readFileSync(join(root, rel), "utf8"));
  const manifest = buildManifest({
    docsRoot: join(root, "data/published"),
    asOf,
    fixtures: read("data/config/lineage-audit-fixtures-v1.json"),
    policy: read("data/config/lineage-quality-policy-v1.json"),
  });
  return {
    [MANIFEST_PATH]: readFileSync(join(root, MANIFEST_PATH)),
    [THEME_QUALITY_PATH]: readFileSync(join(root, THEME_QUALITY_PATH)),
    [LINEAGE_QUALITY_PATH]: manifestPayload(manifest),
  };
}

/** The committed `_quality.json`'s own `generated_at`, when it is a parseable ISO time. */
export function committedGeneratedAt(bytes: Buffer | null | undefined): string | null {
  if (!bytes) return null;
  try {
    const v = (JSON.parse(bytes.toString("utf8")) as Record<string, unknown>).generated_at;
    if (typeof v !== "string") return null;
    parseTime(v);
    return v;
  } catch {
    return null;
  }
}

function maskGeneratedAt(bytes: Buffer): unknown {
  const doc = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
  return { ...doc, generated_at: "<masked>" };
}

/** Equal once `generated_at` is masked on both sides (unparseable = not equal). */
function maskedEqual(a: Buffer, b: Buffer): boolean {
  try {
    return JSON.stringify(maskGeneratedAt(a)) === JSON.stringify(maskGeneratedAt(b));
  } catch {
    return false;
  }
}

export interface MeasureOptions {
  repo: string;
  sha: string;
  /**
   * PR2 merge commit: commits containing it pin `_quality.json` to as_of.
   * Omitted (#964, the ingest shadow of a fresh develop commit): the commit
   * is after PR2.
   */
  pr2?: string;
  code?: CodeMode;
  /** `own` mode: the checkout whose node_modules the restored code borrows. */
  nodeModulesFrom?: string;
  tmp?: string;
  /**
   * #966 item 6 (the ingest shadow): rebuild `_quality.json` with the committed
   * file's own `generated_at` as `now` and compare byte-exact; if that stamp
   * does not round-trip (a Python-era microsecond value, or no/unparseable
   * stamp) and only `generated_at` differs, the verdict is `match_masked`.
   * Off: `_quality.json` is pinned to `as_of` (what `regen-themes` writes).
   */
  pinQualityToCommitted?: boolean;
}

/** The aggregate CLIs, repo-relative (stable since the P5 cutover). */
const MANIFEST_CLI = "apps/pipeline/src/lineage/theme/generateThemesManifestCli.ts";
const THEME_QUALITY_CLI = "apps/pipeline/src/lineage/theme/computeThemeQualityCli.ts";
const LINEAGE_QUALITY_CLI = "apps/pipeline/src/lineage/quality/buildLineageQualityCli.ts";

/**
 * Give the restored tree `dir` the dependencies of `from` (same lockfile
 * era), but resolve the workspace package `@paperpilot/core` to the
 * restored `packages/core`, so every line of code that runs is the commit's.
 */
export function linkNodeModules(from: string, dir: string): void {
  symlinkSync(realpathSync(join(from, "node_modules")), join(dir, "node_modules"));
  for (const pkg of ["apps/pipeline", "packages/core"]) {
    const src = join(from, pkg, "node_modules");
    const dst = join(dir, pkg, "node_modules");
    mkdirSync(dst, { recursive: true });
    for (const name of readdirSync(src)) {
      if (name.startsWith(".vite")) continue;
      if (name === "@paperpilot") {
        mkdirSync(join(dst, name));
        symlinkSync(join("..", "..", "..", "..", "packages", "core"), join(dst, name, "core"));
        continue;
      }
      symlinkSync(realpathSync(join(src, name)), join(dst, name));
    }
  }
}

/** Rebuild the aggregates in `dir` by running the commit's own CLIs there. */
function rebuildWithOwnCode(
  dir: string,
  asOf: string,
  from: string,
  qualityNow: string = asOf,
): Record<string, Buffer> {
  const tsx = join(realpathSync(join(from, "node_modules")), ".bin", "tsx");
  const run = (cli: string, args: string[]) =>
    execFileSync(tsx, [join(dir, cli), ...args], {
      cwd: dir,
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=1024" },
    });
  run(MANIFEST_CLI, ["--themes-dir", join(dir, THEMES_PREFIX)]);
  // Before PR2 the CLI has no --now (wall clock): only the masked comparison counts then.
  const supportsNow = readFileSync(join(dir, THEME_QUALITY_CLI), "utf8").includes("--now");
  run(THEME_QUALITY_CLI, supportsNow ? ["--now", qualityNow] : []);
  run(LINEAGE_QUALITY_CLI, ["--as-of", asOf]);
  return Object.fromEntries(AGGREGATE_PATHS.map((p) => [p, readFileSync(join(dir, p))]));
}

/** Measure one commit. Never throws: failures are recorded in `error`. */
export function measureCommit(options: MeasureOptions): CommitRepro {
  const { repo, sha, pr2 } = options;
  const gitText = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
  const [date = "", subject = ""] = gitText("log", "-1", "--format=%cI%x00%s", sha).split("\0");
  let afterPr2 = pr2 === undefined;
  if (pr2 !== undefined) {
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", pr2, sha], {
        cwd: repo,
        stdio: "ignore",
      });
      afterPr2 = true;
    } catch {
      afterPr2 = false;
    }
  }
  const code = options.code ?? "current";
  const result: CommitRepro = {
    code,
    sha,
    date,
    subject,
    as_of: null,
    after_pr2: afterPr2,
    files: {},
  };
  const dir = mkdtempSync(join(options.tmp ?? tmpdir(), "aggregate-repro-"));
  try {
    // git archive | tar -x, without a shell (paths are fixed strings).
    const excludes = RESTORE_EXCLUDES.map((p) => `:(exclude)${p}`);
    const codePaths =
      code === "own"
        ? [
            "package.json",
            "apps/pipeline/package.json",
            "apps/pipeline/src",
            "packages/core/package.json",
            "packages/core/src",
            "schemas",
          ]
        : [];
    const tar = execFileSync(
      "git",
      [
        "archive",
        "--format=tar",
        sha,
        "--",
        "data/published",
        "data/config",
        ...codePaths,
        ...excludes,
      ],
      { cwd: repo, maxBuffer: 512 * 1024 * 1024 },
    );
    execFileSync("tar", ["-x", "-f", "-", "-C", dir], { input: tar });
    const original = (rel: string): Buffer | null => {
      try {
        return readFileSync(join(dir, rel));
      } catch {
        return null;
      }
    };
    const before = Object.fromEntries(AGGREGATE_PATHS.map((p) => [p, original(p)]));
    const asOf = tipAsOfFromQualityManifest(before[LINEAGE_QUALITY_PATH]?.toString("utf8") ?? null);
    result.as_of = asOf;
    if (asOf === null) {
      result.error = "commit has no readable lineage-quality-v1.json as_of";
      return result;
    }
    const qualityNow =
      options.pinQualityToCommitted === true
        ? (committedGeneratedAt(before[THEME_QUALITY_PATH]) ?? asOf)
        : asOf;
    let rebuilt: Record<string, Buffer>;
    if (code === "own") {
      linkNodeModules(options.nodeModulesFrom ?? repo, dir);
      rebuilt = rebuildWithOwnCode(dir, asOf, options.nodeModulesFrom ?? repo, qualityNow);
    } else {
      rebuilt = rebuildAggregates(dir, asOf, qualityNow);
    }
    const diffs: Record<string, string[]> = {};
    for (const p of AGGREGATE_PATHS) {
      const a = before[p];
      const b = rebuilt[p] as Buffer;
      if (!a) {
        result.files[p] = "missing";
        continue;
      }
      if (a.equals(b)) {
        result.files[p] = "match";
        continue;
      }
      if (
        p === THEME_QUALITY_PATH &&
        options.pinQualityToCommitted === true &&
        maskedEqual(a, b)
      ) {
        result.files[p] = "match_masked";
        continue;
      }
      result.files[p] = "mismatch";
      try {
        diffs[p] = jsonDiffPaths(JSON.parse(a.toString("utf8")), JSON.parse(b.toString("utf8")));
        if (diffs[p]?.length === 0) diffs[p] = ["(same JSON, different bytes)"];
      } catch {
        diffs[p] = ["(not JSON)"];
      }
    }
    const q0 = before[THEME_QUALITY_PATH];
    if (q0) {
      result.theme_quality_masked = maskedEqual(q0, rebuilt[THEME_QUALITY_PATH] as Buffer)
        ? "match"
        : "mismatch";
    }
    if (Object.keys(diffs).length > 0) result.diffs = diffs;
    return result;
  } catch (e) {
    const err = e as Error & { stderr?: Buffer };
    const detail = err.stderr?.toString("utf8").trim().split("\n").slice(-1)[0] ?? "";
    result.error = `${err.message.split("\n")[0]} ${detail}`.slice(0, 300);
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** develop data commits: first-parent commits that changed any aggregate. */
export function listDataCommits(repo: string, rev: string, since?: string): string[] {
  const args = ["log", "--first-parent", "--format=%H", rev];
  if (since) args.push(`--since=${since}`);
  args.push("--", ...AGGREGATE_PATHS);
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .reverse();
}

export interface ReproSummary {
  commits: number;
  errors: number;
  before_pr2: {
    commits: number;
    /** manifest and lineage-quality both match (design 57: _quality.json excluded). */
    match_excluding_theme_quality: number;
    manifest_match: number;
    lineage_quality_match: number;
    theme_quality_match: number;
    theme_quality_masked_match: number;
  };
  after_pr2: { commits: number; all_three_match: number };
  /** Mismatching files by first differing JSON path (top 10). */
  causes: Array<{ file: string; path: string; commits: number }>;
}

export function summarize(rows: readonly CommitRepro[]): ReproSummary {
  const ok = rows.filter((r) => !r.error);
  const before = ok.filter((r) => !r.after_pr2);
  const after = ok.filter((r) => r.after_pr2);
  const m = (r: CommitRepro, p: string) => r.files[p] === "match";
  const causes = new Map<string, number>();
  for (const r of ok) {
    for (const [file, paths] of Object.entries(r.diffs ?? {})) {
      if (file === THEME_QUALITY_PATH && !r.after_pr2) continue; // wall clock before PR2
      const key = `${file}\t${(paths[0] ?? "?").replace(/\[[^\]]*\]/g, "[*]")}`;
      causes.set(key, (causes.get(key) ?? 0) + 1);
    }
  }
  return {
    commits: rows.length,
    errors: rows.length - ok.length,
    before_pr2: {
      commits: before.length,
      match_excluding_theme_quality: before.filter(
        (r) => m(r, MANIFEST_PATH) && m(r, LINEAGE_QUALITY_PATH),
      ).length,
      manifest_match: before.filter((r) => m(r, MANIFEST_PATH)).length,
      lineage_quality_match: before.filter((r) => m(r, LINEAGE_QUALITY_PATH)).length,
      theme_quality_match: before.filter((r) => m(r, THEME_QUALITY_PATH)).length,
      theme_quality_masked_match: before.filter((r) => r.theme_quality_masked === "match").length,
    },
    after_pr2: {
      commits: after.length,
      all_three_match: after.filter((r) => AGGREGATE_PATHS.every((p) => m(r, p))).length,
    },
    causes: [...causes.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([k, commits]) => {
        const [file = "", path = ""] = k.split("\t");
        return { file, path, commits };
      }),
  };
}
