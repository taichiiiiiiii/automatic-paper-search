/**
 * #845 (design 56 §4.1 stage 2): compares a shadow Container build's output
 * tree (downloaded from the pipeline Worker's private R2 bucket, prefix
 * `shadow/<slot>/<runId>/`) with a GitHub build of the same theme and
 * inputs (a `pacer-measure.yml` artifact, or any directory / lineage.json).
 *
 * Reports, for `lineage.json`:
 *  - byte equality (sha256 of both) and equality with `meta.generated_at`
 *    ignored (structural, via the parity package's `diffJsonValues`, the
 *    §7.2 comparison: key order ignored, array order and values not);
 *  - the node-id set diff, the edge set diff (`src->dst:relation`), edges
 *    whose relation changed for the same `src->dst`, and the STRONG-edge
 *    diff (relations of the quality policy's `strong_relations`, design 41
 *    D5 — the ones a human audit must label);
 *  - each side's publication tier through the publish guard (the gate the
 *    release applies, design 57 G3), so a parity run also shows whether the
 *    two builds would get the same gate verdict;
 *  - `meta` keys that differ (other than `generated_at`).
 * Side files present on both sides (`new-papers.json`, `code-links.json`,
 * `feed.xml`) are compared too (JSON structurally, others byte-wise), and
 * `result.json` by its `status` only (its message carries machine paths).
 * With a manifest (`manifest.json` from R2), every listed file present in
 * the Container directory must match its recorded sha256, and (#847) the
 * Container side's lineage must be LISTED (so must `result.json` when it
 * was downloaded): any downloaded allow-listed file the manifest does not
 * list is `unlisted` — the manifest names only writes that completed, so an
 * unlisted file is not evidence of the run (CLI exit 3).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { strongRelationsFromPolicy } from "../lineage/quality/buildLineageQuality.js";
import { DEFAULT_MIN_CLASSIFIED_RATE } from "../lineage/theme/classificationGate.js";
import { evaluateTheme, loadGuardContext } from "../lineage/theme/publishGuard.js";
import { sanitizeTheme, themeSlug } from "../lineage/theme/slug.js";
import { diffJsonValues } from "./json-diff.js";
import { parsePointer } from "./json-pointer.js";
import type { JsonDiffEntry, JsonValue } from "./types.js";

export const SHADOW_PARITY_SCHEMA = "shadow-parity-report-v1";
/** Side files compared when both directories have them. */
export const SHADOW_SIDE_FILES = ["new-papers.json", "code-links.json", "feed.xml"] as const;
/** The pipeline Worker's upload allow-list (apps/api run-output.ts
 * PIPELINE_OUTPUT_FILES; a test pins the two equal). */
/** #884: `gate.json` (the Container gate's verdict) is listed, never compared. */
export const SHADOW_OUTPUT_FILES = [
  "lineage.json",
  "result.json",
  ...SHADOW_SIDE_FILES,
  "gate.json",
] as const;
const GENERATED_AT = "/meta/generated_at";
const LIST_LIMIT = 50;

export type ParityVerdict = "identical" | "equal_except_generated_at" | "differs";

export interface SetDiff {
  github: number;
  container: number;
  common: number;
  onlyGithub: string[];
  onlyContainer: string[];
}

export interface ShadowParityReport {
  schema: typeof SHADOW_PARITY_SCHEMA;
  verdict: ParityVerdict;
  lineage: {
    sha256: { github: string; container: string };
    byteEqual: boolean;
    equalExceptGeneratedAt: boolean;
    /** Structural differences other than meta.generated_at (first 50). */
    jsonDiffs: JsonDiffEntry[];
    jsonDiffCount: number;
    metaKeysDiffering: string[];
    nodes: SetDiff;
    edges: SetDiff;
    /** Same src->dst, different relation: `src->dst: github → container`. */
    relationChanged: string[];
    strongRelations: string[];
    strongEdges: SetDiff;
    gate: {
      github: { tier: string; nodes: number; edges: number };
      container: { tier: string; nodes: number; edges: number };
      same: boolean;
    };
  };
  sideFiles: Array<{ name: string; equal: boolean | null; note?: string }>;
  resultStatus: { github: string | null; container: string | null } | null;
  manifest: {
    path: string;
    checked: number;
    mismatched: string[];
    missing: string[];
    /** #847: downloaded allow-listed files the manifest does not list. */
    unlisted: string[];
  } | null;
}

export class ShadowParityInputError extends Error {}

interface Side {
  dir: string;
  lineagePath: string;
}

/** A directory holding lineage.json, or a lineage file itself. */
export function resolveSide(path: string, label: string): Side {
  if (!existsSync(path)) throw new ShadowParityInputError(`${label}: ${path} does not exist`);
  if (statSync(path).isDirectory()) {
    const lineagePath = join(path, "lineage.json");
    if (!existsSync(lineagePath))
      throw new ShadowParityInputError(`${label}: no lineage.json in ${path}`);
    return { dir: path, lineagePath };
  }
  return { dir: dirname(path), lineagePath: path };
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function parseJson(bytes: Buffer, label: string): JsonValue {
  try {
    return JSON.parse(bytes.toString("utf-8")) as JsonValue;
  } catch (e) {
    throw new ShadowParityInputError(`${label}: not JSON (${(e as Error).message})`);
  }
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function setDiff(github: ReadonlySet<string>, container: ReadonlySet<string>): SetDiff {
  const onlyGithub = [...github].filter((x) => !container.has(x)).sort();
  const onlyContainer = [...container].filter((x) => !github.has(x)).sort();
  return {
    github: github.size,
    container: container.size,
    common: [...github].filter((x) => container.has(x)).length,
    onlyGithub,
    onlyContainer,
  };
}

const nodeIds = (d: JsonValue) =>
  new Set(
    arr(isRec(d) ? d.nodes : null)
      .filter(isRec)
      .map((n) => String(n.id)),
  );

interface EdgeKey {
  pair: string;
  relation: string;
}
function edgeKeys(d: JsonValue): EdgeKey[] {
  return arr(isRec(d) ? d.edges : null)
    .filter(isRec)
    .map((e) => ({
      pair: `${String(e.src)}->${String(e.dst)}`,
      relation: String(e.relation ?? e.rel ?? ""),
    }));
}
const keyed = (edges: EdgeKey[]) => new Set(edges.map((e) => `${e.pair}:${e.relation}`));

function relationChanges(github: EdgeKey[], container: EdgeKey[]): string[] {
  const g = new Map<string, Set<string>>();
  for (const e of github) g.set(e.pair, (g.get(e.pair) ?? new Set()).add(e.relation));
  const c = new Map<string, Set<string>>();
  for (const e of container) c.set(e.pair, (c.get(e.pair) ?? new Set()).add(e.relation));
  const out: string[] = [];
  for (const [pair, gr] of g) {
    const cr = c.get(pair);
    if (cr === undefined) continue;
    const a = [...gr].sort().join("|");
    const b = [...cr].sort().join("|");
    if (a !== b) out.push(`${pair}: ${a} → ${b}`);
  }
  return out.sort();
}

function metaDiff(github: JsonValue, container: JsonValue): string[] {
  const gm = isRec(github) && isRec(github.meta) ? github.meta : {};
  const cm = isRec(container) && isRec(container.meta) ? container.meta : {};
  return [...new Set([...Object.keys(gm), ...Object.keys(cm)])]
    .filter((k) => k !== "generated_at" && JSON.stringify(gm[k]) !== JSON.stringify(cm[k]))
    .sort();
}

function readStatus(dir: string): string | null {
  const p = join(dir, "result.json");
  if (!existsSync(p)) return null;
  try {
    const v = JSON.parse(readFileSync(p, "utf-8")) as unknown;
    return isRec(v) && typeof v.status === "string" ? v.status : null;
  } catch {
    return null;
  }
}

function compareSideFile(name: string, gPath: string, cPath: string): boolean {
  const g = readFileSync(gPath);
  const c = readFileSync(cPath);
  if (!name.endsWith(".json")) return g.equals(c);
  try {
    return (
      diffJsonValues(
        JSON.parse(g.toString("utf-8")) as JsonValue,
        JSON.parse(c.toString("utf-8")) as JsonValue,
      ).length === 0
    );
  } catch {
    return g.equals(c);
  }
}

function checkManifest(
  path: string,
  containerDir: string,
  lineagePath: string,
): NonNullable<ShadowParityReport["manifest"]> {
  const m = parseJson(readFileSync(path), `manifest ${path}`);
  if (!isRec(m) || !Array.isArray(m.files))
    throw new ShadowParityInputError(`manifest ${path}: no files list`);
  const mismatched: string[] = [];
  const missing: string[] = [];
  const listed = new Set<string>();
  let checked = 0;
  for (const f of (m.files as unknown[]).filter(isRec)) {
    const name = String(f.name);
    // flat names only (the Worker's allow-list); never follow a path.
    if (name !== basename(name) || name.startsWith(".")) {
      mismatched.push(name);
      continue;
    }
    listed.add(name);
    // #847: the manifest's lineage.json is the lineage actually compared
    // (the Container side may be given as a file of another name).
    const local = name === "lineage.json" ? lineagePath : join(containerDir, name);
    if (!existsSync(local)) {
      missing.push(name);
      continue;
    }
    checked += 1;
    if (sha256(readFileSync(local)) !== String(f.sha256)) mismatched.push(name);
  }
  // #847: what was downloaded and is compared must be listed — the
  // lineage always, the other allow-listed files when present.
  const unlisted: string[] = [];
  for (const name of SHADOW_OUTPUT_FILES) {
    if (listed.has(name)) continue;
    const local = name === "lineage.json" ? lineagePath : join(containerDir, name);
    if (name === "lineage.json" || existsSync(local)) unlisted.push(name);
  }
  return { path, checked, mismatched, missing, unlisted };
}

export interface ShadowParityOptions {
  github: string;
  container: string;
  /** Default: `<container dir>/manifest.json` when present. */
  manifest?: string | null;
  /** Quality policy (strong relations, tiers); null = built-in defaults. */
  policyPath: string | null;
  /** Audit fixtures (tier `audited` / `blocked` for audited themes). */
  fixturesPath: string | null;
  now?: () => Date;
}

export function compareShadowBuild(options: ShadowParityOptions): ShadowParityReport {
  const g = resolveSide(options.github, "github");
  const c = resolveSide(options.container, "container");
  const gBytes = readFileSync(g.lineagePath);
  const cBytes = readFileSync(c.lineagePath);
  const gJson = parseJson(gBytes, `github ${g.lineagePath}`);
  const cJson = parseJson(cBytes, `container ${c.lineagePath}`);

  const diffs = diffJsonValues(gJson, cJson, [parsePointer(GENERATED_AT)]);
  const ctx = loadGuardContext({
    policyPath: options.policyPath,
    fixturesPath: options.fixturesPath,
    minClassifiedRate: DEFAULT_MIN_CLASSIFIED_RATE,
    ...(options.now ? { now: options.now } : {}),
  });
  const strong = new Set(strongRelationsFromPolicy(ctx.policy));
  const gEdges = edgeKeys(gJson);
  const cEdges = edgeKeys(cJson);
  const strongOf = (edges: EdgeKey[]) => keyed(edges.filter((e) => strong.has(e.relation)));
  const theme =
    (isRec(cJson) && isRec(cJson.meta) && typeof cJson.meta.theme === "string"
      ? cJson.meta.theme
      : null) ??
    (isRec(gJson) && isRec(gJson.meta) && typeof gJson.meta.theme === "string"
      ? gJson.meta.theme
      : "");
  const slug = theme === "" ? "" : themeSlug(sanitizeTheme(theme));
  const tier = (bytes: Buffer) => {
    const v = evaluateTheme(bytes, slug, ctx, { withAudit: true });
    return { tier: v.tier, nodes: v.nodeCount, edges: v.edgeCount };
  };
  const gGate = tier(gBytes);
  const cGate = tier(cBytes);

  const byteEqual = gBytes.equals(cBytes);
  const equalExceptGeneratedAt = diffs.length === 0;
  const sideFiles: ShadowParityReport["sideFiles"] = [];
  for (const name of SHADOW_SIDE_FILES) {
    const gp = join(g.dir, name);
    const cp = join(c.dir, name);
    const gh = existsSync(gp);
    const ch = existsSync(cp);
    if (!gh && !ch) continue;
    if (gh !== ch) {
      sideFiles.push({ name, equal: null, note: gh ? "github only" : "container only" });
      continue;
    }
    sideFiles.push({ name, equal: compareSideFile(name, gp, cp) });
  }
  const gStatus = readStatus(g.dir);
  const cStatus = readStatus(c.dir);
  const manifestPath =
    options.manifest === undefined
      ? existsSync(join(c.dir, "manifest.json"))
        ? join(c.dir, "manifest.json")
        : null
      : options.manifest;
  const manifest = manifestPath === null ? null : checkManifest(manifestPath, c.dir, c.lineagePath);

  const sidesEqual = sideFiles.every((f) => f.equal !== false);
  const verdict: ParityVerdict =
    byteEqual && sidesEqual
      ? "identical"
      : equalExceptGeneratedAt && sidesEqual
        ? "equal_except_generated_at"
        : "differs";
  return {
    schema: SHADOW_PARITY_SCHEMA,
    verdict,
    lineage: {
      sha256: { github: sha256(gBytes), container: sha256(cBytes) },
      byteEqual,
      equalExceptGeneratedAt,
      jsonDiffs: diffs.slice(0, LIST_LIMIT),
      jsonDiffCount: diffs.length,
      metaKeysDiffering: metaDiff(gJson, cJson),
      nodes: setDiff(nodeIds(gJson), nodeIds(cJson)),
      edges: setDiff(keyed(gEdges), keyed(cEdges)),
      relationChanged: relationChanges(gEdges, cEdges),
      strongRelations: [...strong].sort(),
      strongEdges: setDiff(strongOf(gEdges), strongOf(cEdges)),
      gate: { github: gGate, container: cGate, same: gGate.tier === cGate.tier },
    },
    sideFiles,
    resultStatus:
      gStatus === null && cStatus === null ? null : { github: gStatus, container: cStatus },
    manifest,
  };
}

const list = (xs: string[]) =>
  xs.length === 0
    ? ""
    : `\n${xs
        .slice(0, LIST_LIMIT)
        .map((x) => `      ${x}`)
        .join("\n")}${xs.length > LIST_LIMIT ? `\n      … ${xs.length - LIST_LIMIT} more` : ""}`;

function setLine(label: string, d: SetDiff): string {
  return (
    `  ${label}: github ${d.github} / container ${d.container} / common ${d.common}` +
    ` (only github ${d.onlyGithub.length}, only container ${d.onlyContainer.length})` +
    (d.onlyGithub.length > 0 ? `\n    only github:${list(d.onlyGithub)}` : "") +
    (d.onlyContainer.length > 0 ? `\n    only container:${list(d.onlyContainer)}` : "")
  );
}

/** Human-readable report (stdout). */
export function formatShadowParity(r: ShadowParityReport): string {
  const l = r.lineage;
  const lines = [
    `shadow parity: ${r.verdict}`,
    `  lineage.json bytes: ${l.byteEqual ? "identical" : "differ"} (github ${l.sha256.github.slice(0, 12)}…, container ${l.sha256.container.slice(0, 12)}…)`,
    `  except meta.generated_at: ${l.equalExceptGeneratedAt ? "equal" : `${l.jsonDiffCount} structural difference(s)`}`,
    `  meta keys differing: ${l.metaKeysDiffering.join(", ") || "none"}`,
    setLine("nodes", l.nodes),
    setLine("edges", l.edges),
    `  relation changed (same src->dst): ${l.relationChanged.length}${list(l.relationChanged)}`,
    setLine(`strong edges (${l.strongRelations.join(", ")})`, l.strongEdges),
    `  gate: github ${l.gate.github.tier} (${l.gate.github.nodes}/${l.gate.github.edges}), container ${l.gate.container.tier} (${l.gate.container.nodes}/${l.gate.container.edges})${l.gate.same ? "" : " — DIFFERENT"}`,
  ];
  for (const f of r.sideFiles)
    lines.push(`  ${f.name}: ${f.equal === null ? f.note : f.equal ? "equal" : "differs"}`);
  if (r.resultStatus !== null)
    lines.push(
      `  result.json status: github ${r.resultStatus.github ?? "-"}, container ${r.resultStatus.container ?? "-"}`,
    );
  if (r.manifest !== null)
    lines.push(
      `  manifest: ${r.manifest.checked} file(s) checked, sha256 mismatch ${r.manifest.mismatched.length}${r.manifest.mismatched.length > 0 ? ` (${r.manifest.mismatched.join(", ")})` : ""}, not downloaded ${r.manifest.missing.length}${r.manifest.missing.length > 0 ? ` (${r.manifest.missing.join(", ")})` : ""}, downloaded but not listed ${r.manifest.unlisted.length}${r.manifest.unlisted.length > 0 ? ` (${r.manifest.unlisted.join(", ")})` : ""}`,
    );
  return `${lines.join("\n")}\n`;
}
