/**
 * #603 (#570 PR-C): the reader-protecting checks of a data-only release,
 * run on the tree that is about to be published (promote: the staged tree,
 * `--staged`; release: the exact-SHA checkout).
 *
 *   tsx apps/pipeline/src/release/dataOnlyCheckCli.ts --base <known-good-sha> [--staged]
 *
 * Fails (exit 1, `::error::`) unless:
 *  - the diff from the base is data-only (`dataOnly.ts`: theme paths only,
 *    regular 100644 files, each at most 20 MiB) and the base is an
 *    ancestor of HEAD;
 *  - every changed theme `lineage.json` passes the public lineage contract
 *    (`validateLineageArtifact`, kind theme) and the publish guard against
 *    the base's file (`publishGuard.ts`: never replace a published theme
 *    with one the gate would block or with under half its nodes, never
 *    invalidate an audit) -- the same checks the generator ran before it
 *    wrote, repeated on the bytes that will be served;
 *  - no changed theme holds one paper as two nodes (#1081: a shared arXiv
 *    id / DOI, or the same title with the author and record anchors the
 *    build merges on); a same-title pair without them is only a `::warning::`;
 *  - no theme is deleted, every changed JSON parses, `lineage-quality-v1.json`
 *    passes its contract, and a changed `feed.xml` is non-empty.
 * The schema agreement tests, audits, search-index check, web build and
 * bundle validation run next to this in the data-only validate table.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { auditFixtures, layoutFor, qualityPolicy } from "@paperpilot/core/layout";
import { servedThemeSlug } from "@paperpilot/core/served-paths";
import { validateLineageArtifact, validateLineageQualityManifest } from "../lineage/contract/v1.js";
import { resolveMinClassifiedRate } from "../lineage/theme/cli.js";
import { findSamePaperPairs, type SamePaperPair } from "../lineage/theme/dedup.js";
import {
  evaluateTheme,
  loadGuardContext,
  publishedTheme,
  regressionRefusal,
} from "../lineage/theme/publishGuard.js";
import { isMain } from "../shared/cli/isMain.js";
import { changedThemeSlugs, gitDataOnlyVerdict } from "./dataOnly.js";

const SHA_RE = /^[0-9a-f]{40}$/;

function git(cwd: string, args: string[]): { code: number; out: Buffer } {
  const r = spawnSync("git", args, { cwd, maxBuffer: 256 * 1024 * 1024 });
  return { code: r.status ?? 1, out: r.stdout ?? Buffer.alloc(0) };
}

export interface DataOnlyCheckOptions {
  repoRoot: string;
  base: string;
  /** Compare the index (promote, before the commit) instead of HEAD. */
  staged: boolean;
  now?: () => Date;
  /** Findings that do not stop the release (#1081). */
  warn?: (message: string) => void;
}

/** Problems found (empty = the data-only release may be published). */
export function checkDataOnlyRelease(opts: DataOnlyCheckOptions): string[] {
  const { repoRoot, base, staged } = opts;
  if (!SHA_RE.test(base)) return [`base must be a 40-hex sha, got ${JSON.stringify(base)}`];
  if (git(repoRoot, ["merge-base", "--is-ancestor", base, "HEAD"]).code !== 0) {
    return [`base ${base} is not an ancestor of HEAD`];
  }
  // Paths, git modes (regular 100644 files only) and blob sizes.
  const verdict = gitDataOnlyVerdict(
    (args) => {
      const r = git(repoRoot, args);
      return r.code === 0 ? r.out.toString("utf-8") : null;
    },
    staged ? ["--cached", base] : [base, "HEAD"],
  );
  if (!verdict.dataOnly) {
    return verdict.changed.length === 0 && verdict.offending.length === 0
      ? ["nothing changed since the base"]
      : [`not data-only; outside the data-only set: ${verdict.offending.join(", ")}`];
  }

  return checkServedChanges({
    repoRoot,
    base,
    changed: verdict.changed,
    now: opts.now,
    warn: opts.warn,
  }).map((f) => f.detail);
}

const describePair = (p: SamePaperPair): string =>
  `${p.a} and ${p.b} ${JSON.stringify(p.title.slice(0, 80))} (${p.evidence})`;

/**
 * One problem of {@link checkServedChanges}, attributed to the theme whose
 * directory the path is in (`slug: null` for the shared projections) and to
 * the design 57 gate that owns the check (G2 contract / deletion, G3 publish
 * guard). The Container gate (PR5) reports these as they are.
 */
export interface ServedChangeFailure {
  slug: string | null;
  gate: "G2" | "G3";
  detail: string;
}

/**
 * The content checks of a data-only release on the paths `changed` between
 * `base` and the tree at `repoRoot` (the working tree = what is staged):
 * no theme or file deleted, JSON parses, theme contract, publish guard
 * against the base's file, quality manifest contract, non-empty feeds.
 * Shared by this CLI (PUB-70 row 2) and the Container gate (G2/G3), so both
 * judge with the same code.
 */
export function checkServedChanges(opts: {
  repoRoot: string;
  base: string;
  changed: readonly string[];
  now?: () => Date;
  /**
   * design 57 §6.2 (#880, the gate's ingest form): `refuse` (default, the
   * data-only check and the gate's publish form) fails a deleted theme or
   * file in G2; `record` skips it — a deletion already on the tip came from
   * a human PR and the gate records it in `removed` (I8).
   */
  deletions?: "refuse" | "record";
  /**
   * #880 (G4(a) ingest form): themes whose audit fixture entry changed in
   * `cursor..T` (a human re-audit PR) run the publish guard with
   * `allowReaudit: true`. Empty by default (the data-only check never does).
   */
  reaudited?: ReadonlySet<string>;
  /** #1081: same-paper suspicions too weak to refuse on. */
  warn?: (message: string) => void;
}): ServedChangeFailure[] {
  const { repoRoot, base, changed } = opts;
  const record = opts.deletions === "record";
  const problems: ServedChangeFailure[] = [];
  const g2 = (rel: string, detail: string) =>
    problems.push({ slug: servedThemeSlug(rel), gate: "G2", detail });
  const layout = layoutFor(repoRoot);
  const policyPath = qualityPolicy(layout);
  const guardCtx = loadGuardContext({
    policyPath,
    fixturesPath: auditFixtures(layout),
    minClassifiedRate: resolveMinClassifiedRate(null, policyPath),
    now: opts.now,
  });

  for (const slug of changedThemeSlugs(changed)) {
    const rel = `data/published/themes/${slug}/lineage.json`;
    const path = join(repoRoot, rel);
    if (!existsSync(path)) {
      if (!record) g2(rel, `${rel}: a data-only release must not delete a theme`);
      continue;
    }
    const bytes = readFileSync(path);
    let data: unknown;
    try {
      data = JSON.parse(bytes.toString("utf-8"));
    } catch (e) {
      g2(rel, `${rel}: not JSON (${String(e)})`);
      continue;
    }
    const issues = validateLineageArtifact(data, { kind: "theme" });
    for (const i of issues) g2(rel, `${rel}: ${i.code} at ${i.path}: ${i.detail}`);
    if (issues.length === 0) {
      const pairs = findSamePaperPairs(
        (data as { nodes: ({ id: string } & Record<string, unknown>)[] }).nodes,
      );
      for (const p of pairs.certain) g2(rel, `${rel}: one paper as two nodes: ${describePair(p)}`);
      for (const p of pairs.possible) {
        opts.warn?.(`${rel}: possibly one paper as two nodes: ${describePair(p)}`);
      }
    }
    const old = git(repoRoot, ["show", `${base}:${rel}`]);
    const published = publishedTheme(old.code === 0 ? old.out : null, slug, guardCtx);
    const refusal = regressionRefusal(
      published,
      evaluateTheme(bytes, slug, guardCtx, { withAudit: true }),
      { allowShrink: false, allowReaudit: opts.reaudited?.has(slug) === true },
    );
    if (refusal !== null) {
      problems.push({ slug, gate: "G3", detail: `${rel}: publish guard: ${refusal}` });
    }
  }

  for (const rel of changed) {
    const path = join(repoRoot, rel);
    if (!existsSync(path)) {
      if (!record && !rel.endsWith("/lineage.json")) g2(rel, `${rel}: deleted`);
      continue;
    }
    if (rel.endsWith(".json")) {
      let data: unknown;
      try {
        data = JSON.parse(readFileSync(path, "utf-8"));
      } catch (e) {
        g2(rel, `${rel}: not JSON (${String(e)})`);
        continue;
      }
      if (rel === "data/published/lineage-quality-v1.json") {
        for (const i of validateLineageQualityManifest(data)) {
          g2(rel, `${rel}: ${i.code} at ${i.path}: ${i.detail}`);
        }
      }
    } else if (rel.endsWith("/feed.xml")) {
      if (readFileSync(path, "utf-8").trim() === "") g2(rel, `${rel}: empty feed`);
    }
  }
  return problems;
}

function main(argv: string[]): number {
  let base = "";
  let staged = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--base") base = argv[++i] ?? "";
    else if (argv[i] === "--staged") staged = true;
    else {
      process.stderr.write(`usage: dataOnlyCheckCli.ts --base <sha> [--staged]\n`);
      return 2;
    }
  }
  const problems = checkDataOnlyRelease({
    repoRoot: process.cwd(),
    base,
    staged,
    warn: (m) => process.stdout.write(`::warning::data-only check: ${m}\n`),
  });
  if (problems.length > 0) {
    for (const p of problems.slice(0, 30)) process.stdout.write(`::error::data-only check: ${p}\n`);
    return 1;
  }
  process.stdout.write(`data-only check: passed against base ${base}\n`);
  return 0;
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
