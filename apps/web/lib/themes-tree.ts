/**
 * Ported pure layout/scoring logic from docs/assets/theme.js's
 * chronological family-tree renderer (Y axis = year, rank-based so
 * every unique year gets one equal-height row; X axis = one of 6
 * selectable encodings), plus the per-card visual-hook computation
 * (`computeModeData`) and the sparse-graph threshold check. See
 * test/themes/tree-layout.test.ts for the ported coverage.
 *
 * Interactive chrome that isn't pure layout logic (pan/scroll, minimap
 * canvas drawing, SVG/PNG export, keyboard shortcuts, onboarding,
 * search/year/relation filter UI, card popover, edge tooltip) lives in
 * components/themes/LineageTree.tsx and lib/themes-export.ts instead.
 */

import { isFoundationalCite } from "./lineage/foundational";
import type { LineageEdge, LineageNode } from "./themes-quality";

/** #715: an UNAUDITED foundational reference-list cite
 * (`isFoundationalCite`) is not a confirmed method development, so the
 * novelty mode (card colour and sort) does not count it as incremental; an
 * audited collection keeps it as plain `extends` (a human judged it). */
function countsForNovelty(e: LineageEdge, audited: boolean): boolean {
  return !(isFoundationalCite(e) && !audited);
}

export const X_AXIS_MODES = [
  "rank",
  "citation_log",
  "genealogy",
  "centrality",
  "venue",
  "novelty",
] as const;
export type XAxisMode = (typeof X_AXIS_MODES)[number];
export const DEFAULT_X_AXIS_MODE: XAxisMode = "rank";

/** The 6 LLM-classified relation types (docs/assets/theme.js's
 * `ALL_RELATIONS`). `unrelated` is excluded -- the theme pipeline
 * drops it from the artifact entirely, so it never reaches the UI. */
export const ALL_RELATIONS = [
  "supersedes",
  "successor",
  "extends",
  "ablation",
  "baseline_only",
  "contrasts",
] as const;
export type Relation = (typeof ALL_RELATIONS)[number];

/** Relation chips visible on first load. `baseline_only` is ON (R2 UX
 * review P0-1): under design doc 41 D6 every Semantic Scholar
 * background/uses/compares citation maps to it, so hiding it hid most of
 * the quoted-sentence evidence (e.g. all 13 Mixture-of-Experts edges).
 * `contrasts` is ON since #463: it is one of the two strong relations the
 * rules produce (R2-42 … R2-58 narrowed it to 0.93 precision), and on LoRA /
 * State Space Models every strong relation is a contrast — hidden, the page
 * said "3 件" while showing none. The viewer shows a "N 件の関係を非表示中"
 * notice whenever a filter hides edges. */
export const DEFAULT_RELATIONS: readonly Relation[] = [
  "supersedes",
  "successor",
  "extends",
  "ablation",
  "contrasts",
  "baseline_only",
];

/** Number of edges whose relation is not in `visible` (the count behind
 * the "N 件の関係を非表示中" notice). */
export function hiddenEdgeCount(
  edges: readonly { relation: string }[],
  visible: ReadonlySet<string>,
): number {
  let n = 0;
  for (const e of edges) if (!visible.has(e.relation)) n++;
  return n;
}

export const NODE_W = 260;
export const NODE_H = 200;
/** #521 U7: card height on a phone (box narrower than PHONE_BOX_WIDTH, one
 * card per line). Every text line of a card is clamped (venue row, two title
 * lines, two tldr lines, authors, citations), so its content is at most
 * 146 layout units; 200 left ~50px of empty card at the phone fit zoom. */
export const NODE_H_COMPACT = 148;
export const ROW_GAP = 80;
export const SIBLING_GAP = 28;
export const PADDING = 56;
export const YEAR_LABEL_W = 84;

/** Sentinel bucket key for nodes with a missing / implausible year. */
export const UNKNOWN_YEAR = "__unknown__" as const;
export type YearBucket = number | typeof UNKNOWN_YEAR;

export const MIN_PLAUSIBLE_YEAR = 1900;
export const MAX_PLAUSIBLE_YEAR = new Date().getFullYear() + 2;

/** Bucket key for a node's year: the year itself when it's a finite
 * integer in the plausible range, otherwise the `UNKNOWN_YEAR`
 * sentinel. Pure (no console.warn side effect -- the original's
 * one-time dev-console warning is UI-only telemetry, not ported). */
export function bucketYear(year: unknown): YearBucket {
  if (typeof year !== "number" || !Number.isFinite(year) || !Number.isInteger(year)) {
    return UNKNOWN_YEAR;
  }
  if (year < MIN_PLAUSIBLE_YEAR || year > MAX_PLAUSIBLE_YEAR) return UNKNOWN_YEAR;
  return year;
}

/** case-insensitive needle in title / authors / venue. Empty query
 * always matches (no filter applied). */
export function matchesSearch(node: LineageNode, query: string): boolean {
  if (!query) return true;
  const needle = query.toLowerCase();
  if (typeof node.title === "string" && node.title.toLowerCase().includes(needle)) return true;
  if (typeof node.venue === "string" && node.venue.toLowerCase().includes(needle)) return true;
  for (const author of node.authors ?? []) {
    if (typeof author === "string" && author.toLowerCase().includes(needle)) return true;
  }
  return false;
}

/** True when node.year is within [min, max] inclusive. Null bounds (no
 * filter) and unknown years (year not numeric) both pass. */
export function matchesYear(node: LineageNode, min: number | null, max: number | null): boolean {
  if (min == null && max == null) return true;
  const y = node.year;
  if (typeof y !== "number") return true; // unknown-year nodes always shown
  if (min != null && y < min) return false;
  if (max != null && y > max) return false;
  return true;
}

export function venueTierBucket(tier: unknown): number {
  if (typeof tier === "number") {
    if (tier >= 1 && tier <= 3) return tier;
    return 99;
  }
  if (typeof tier !== "string") return 99;
  const t = tier.trim().toLowerCase();
  if (t === "a+" || t === "aplus") return 1;
  if (t === "a") return 2;
  if (t === "preprint" || t === "") return 3;
  return 99;
}

export interface LayoutContext {
  parentsById: Map<string, Set<string>>;
  edgesByNode: Map<string, LineageEdge[]>;
  pagerank: Map<string, number>;
  placedX: Map<string, number>;
  /** #715: collection tier (audited exempts foundational cites from the
   * novelty hedge). Defaults to false (hedged). */
  audited?: boolean;
}

/** Scores a node for the given X-axis mode (lower = further left). The
 * "rank" mode is implemented by the caller (sort by citation_count
 * desc) and has no per-node score. */
export function scoreForMode(node: LineageNode, mode: XAxisMode, ctx: LayoutContext): number {
  switch (mode) {
    case "citation_log": {
      const c = typeof node.citation_count === "number" ? node.citation_count : 0;
      return -Math.log10(c + 1);
    }
    case "genealogy": {
      const parents = ctx.parentsById.get(node.id);
      if (!parents || parents.size === 0) return Number.POSITIVE_INFINITY;
      let sum = 0;
      let n = 0;
      for (const pid of parents) {
        const px = ctx.placedX.get(pid);
        if (typeof px === "number") {
          sum += px;
          n++;
        }
      }
      if (n === 0) return Number.POSITIVE_INFINITY;
      return sum / n;
    }
    case "centrality": {
      const r = ctx.pagerank.get(node.id) ?? 0;
      return -r;
    }
    case "venue": {
      const tier = venueTierBucket(node.venue_tier);
      const c = typeof node.citation_count === "number" ? node.citation_count : 0;
      return tier * 1e9 - c;
    }
    case "novelty": {
      const edges = ctx.edgesByNode.get(node.id) ?? [];
      let disrupt = 0;
      let incremental = 0;
      for (const e of edges) {
        if (e.dst !== node.id) continue; // only incoming edges describe this node's relation to its ancestors
        if (!countsForNovelty(e, ctx.audited ?? false)) continue;
        if (e.relation === "supersedes" || e.relation === "contrasts") disrupt += 1;
        else if (
          e.relation === "successor" ||
          e.relation === "extends" ||
          e.relation === "ablation"
        )
          incremental += 1;
      }
      if (disrupt === 0 && incremental === 0) {
        const c = typeof node.citation_count === "number" ? node.citation_count : 0;
        return -c * 1e-6;
      }
      return incremental - disrupt;
    }
    default: {
      const c = typeof node.citation_count === "number" ? node.citation_count : 0;
      return -c;
    }
  }
}

/** Damped PageRank over the lineage edges, reversed (child -> parent:
 * "descendants vote for the ancestor that influenced them") so a seed
 * paper with many descendants outranks a childless leaf. 20 iterations
 * is plenty for the graph sizes involved (typically well under 200
 * nodes). */
export function computePagerank(
  nodes: LineageNode[],
  edges: LineageEdge[],
  { damping = 0.85, iterations = 20 }: { damping?: number; iterations?: number } = {},
): Map<string, number> {
  const ids = nodes.map((n) => n.id);
  const N = ids.length;
  if (N === 0) return new Map();
  const rank = new Map<string, number>(ids.map((id) => [id, 1 / N]));
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  const outDeg = new Map<string, number>(ids.map((id) => [id, 0]));
  const validEdges = (edges || []).filter((e) => out.has(e.dst) && rank.has(e.src));
  for (const e of validEdges) {
    out.get(e.dst)?.push(e.src);
    outDeg.set(e.dst, (outDeg.get(e.dst) ?? 0) + 1);
  }
  const base = (1 - damping) / N;
  for (let iter = 0; iter < iterations; iter++) {
    const next = new Map<string, number>(ids.map((id) => [id, base]));
    let dangling = 0;
    for (const id of ids) {
      if ((outDeg.get(id) ?? 0) === 0) dangling += rank.get(id) ?? 0;
    }
    const danglingShare = (damping * dangling) / N;
    for (const id of ids) next.set(id, (next.get(id) ?? 0) + danglingShare);
    for (const id of ids) {
      const r = rank.get(id) ?? 0;
      const targets = out.get(id) ?? [];
      if (targets.length === 0) continue;
      const share = (damping * r) / targets.length;
      for (const t of targets) next.set(t, (next.get(t) ?? 0) + share);
    }
    for (const id of ids) rank.set(id, next.get(id) ?? 0);
  }
  return rank;
}

export function buildLayoutContext(
  nodes: LineageNode[],
  edges: LineageEdge[],
  audited = false,
): LayoutContext {
  const parentsById = new Map<string, Set<string>>(nodes.map((n) => [n.id, new Set<string>()]));
  const edgesByNode = new Map<string, LineageEdge[]>(nodes.map((n) => [n.id, []]));
  for (const e of edges || []) {
    parentsById.get(e.dst)?.add(e.src);
    edgesByNode.get(e.dst)?.push(e);
    edgesByNode.get(e.src)?.push(e);
  }
  const pagerank = computePagerank(nodes, edges || []);
  return { parentsById, edgesByNode, pagerank, placedX: new Map(), audited };
}

export interface PositionedNode extends LineageNode {
  _x: number;
  _y: number;
}

export interface YearLabel {
  label: string;
  /** Baseline of the label: the vertical centre of the band's first line. */
  y: number;
  isUnknown: boolean;
  importance: "regular" | "decade" | "decade-major";
  /** Year band extents in layout units: top of the first line of cards to
   * the bottom of the last one. */
  top: number;
  bottom: number;
  /** Papers in this year and the number of lines they wrap into. */
  count: number;
  lines: number;
}

export interface LayoutResult {
  positioned: PositionedNode[];
  yearLabels: YearLabel[];
  totalW: number;
  totalH: number;
  /** Cards per line actually used (the longest line). */
  perLine: number;
  /** Card height the layout used (NODE_H, or NODE_H_COMPACT on a phone). */
  nodeH: number;
}

/** Vertical gap between wrapped lines of the same year (smaller than
 * ROW_GAP, so one year's lines read as one band). */
export const LINE_GAP = 36;

export interface LayoutOptions {
  /** Wrap a year's cards onto several lines once it has more than this
   * many (row-major, ordering kept). Default: never wrap. */
  maxPerLine?: number;
  /** Card height in layout units (default NODE_H; see cardHeightFor). */
  nodeH?: number;
  /** #715: collection tier for the novelty sort (default false = hedged). */
  audited?: boolean;
}

/** Fit-to-width zoom the wrap aims for: phones (< 640px) and wider screens. */
/** #463: below this box width the tree is one card per line and fit to width. */
export const PHONE_BOX_WIDTH = 480;
export const WRAP_TARGET_ZOOM_NARROW = 0.42;
export const WRAP_TARGET_ZOOM_WIDE = 0.62;
/** Floors the 全体 (fit) zoom stays above for any theme once wrapped
 * (asserted by e2e for every published theme; targets minus scrollbar slack). */
export const FIT_ZOOM_FLOOR_NARROW = 0.35;
export const FIT_ZOOM_FLOOR_WIDE = 0.6;

/** Width (layout units) of a tree whose longest line has `perLine` cards. */
export function treeWidthFor(perLine: number): number {
  return YEAR_LABEL_W + perLine * (NODE_W + SIBLING_GAP) + PADDING;
}

/** #521 U7: card height for the tree box width -- compact on a phone (the
 * one-card-per-line layout of maxCardsPerLine), NODE_H otherwise and while
 * the width is unknown. */
export function cardHeightFor(boxWidth: number): number {
  if (!Number.isFinite(boxWidth) || boxWidth <= 0) return NODE_H;
  return boxWidth < PHONE_BOX_WIDTH ? NODE_H_COMPACT : NODE_H;
}

/** Cards per line for a tree shown in a box `boxWidth` px wide: as many as
 * fit while the fit-to-width zoom (`(boxWidth - 8) / totalW`, see the
 * 全体 button) stays at or above the target zoom for that width. At least
 * 1; `Infinity` (no wrapping) when the width is unknown (0 / not finite). */
export function maxCardsPerLine(boxWidth: number): number {
  if (!Number.isFinite(boxWidth) || boxWidth <= 0) return Number.POSITIVE_INFINITY;
  // #463: on a phone one card per line, so the tree fits the width at a
  // readable zoom (two 260px cards at 0.65 overflowed a 390px screen).
  if (boxWidth < PHONE_BOX_WIDTH) return 1;
  const target = boxWidth < 640 ? WRAP_TARGET_ZOOM_NARROW : WRAP_TARGET_ZOOM_WIDE;
  const usable = (boxWidth - 8) / target - YEAR_LABEL_W - PADDING;
  return Math.max(1, Math.floor(usable / (NODE_W + SIBLING_GAP)));
}

/** #461: only edges that carry a relation (extends / contrasts / supersedes …)
 * decide the line order. The 200+ plain citations of a theme would chain a
 * whole year into one column and double the tree's height; they are drawn
 * faint (#459), so a stray upward one costs little. */
function constrainsLayout(e: LineageEdge): boolean {
  return e.relation !== "baseline_only";
}

/** #461: depth of each paper inside one year's row = how many same-year
 * papers it (transitively) cites from this row. Edges run cited -> citing
 * (`src` -> `dst`). Cycle-safe: the relaxation stops after `row.length` passes. */
export function sameYearDepths(row: LineageNode[], edges: LineageEdge[]): Map<string, number> {
  const ids = new Set(row.map((n) => n.id));
  const inYear = edges.filter(
    (e) => e.src !== e.dst && ids.has(e.src) && ids.has(e.dst) && constrainsLayout(e),
  );
  const depth = new Map<string, number>(row.map((n) => [n.id, 0]));
  for (let pass = 0; pass < row.length; pass++) {
    let changed = false;
    for (const e of inYear) {
      const d = (depth.get(e.src) ?? 0) + 1;
      if (d > (depth.get(e.dst) ?? 0) && d < row.length) {
        depth.set(e.dst, d);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return depth;
}

/** Cuts a year's row into lines of at most `perLine` cards so that a paper
 * sits on a later line than every same-year paper it cites (lines run
 * downward). Papers are taken in depth order (stable, so the mode's order
 * survives within a depth) and each takes the earliest line below its
 * same-year parents that still has room; a year without same-year citations
 * wraps exactly as before. */
export function planYearLines(
  row: LineageNode[],
  edges: LineageEdge[],
  perLine: number,
): { ordered: LineageNode[]; lineOf: number[]; colOf: number[]; lines: number } {
  const depth = sameYearDepths(row, edges);
  const ids = new Set(row.map((n) => n.id));
  const parents = new Map<string, string[]>();
  for (const e of edges) {
    if (e.src === e.dst || !ids.has(e.src) || !ids.has(e.dst) || !constrainsLayout(e)) continue;
    const list = parents.get(e.dst);
    if (list) list.push(e.src);
    else parents.set(e.dst, [e.src]);
  }
  const byDepth = row
    .map((n, i) => ({ n, i }))
    .sort((a, b) => (depth.get(a.n.id) ?? 0) - (depth.get(b.n.id) ?? 0) || a.i - b.i)
    .map(({ n }) => n);
  const lineById = new Map<string, number>();
  const used: number[] = [];
  for (const n of byDepth) {
    let line = 0;
    for (const pid of parents.get(n.id) ?? []) {
      const pl = lineById.get(pid);
      // a parent not placed yet (a cycle) does not constrain
      if (pl !== undefined) line = Math.max(line, pl + 1);
    }
    while ((used[line] ?? 0) >= perLine) line++;
    used[line] = (used[line] ?? 0) + 1;
    lineById.set(n.id, line);
  }
  // Left to right inside a line: the mode's order (the row's original order).
  const order = new Map(row.map((n, i) => [n.id, i]));
  const ordered = [...row].sort(
    (a, b) =>
      (lineById.get(a.id) ?? 0) - (lineById.get(b.id) ?? 0) ||
      (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0),
  );
  const lineOf: number[] = [];
  const colOf: number[] = [];
  const seen: number[] = [];
  for (const n of ordered) {
    const l = lineById.get(n.id) ?? 0;
    lineOf.push(l);
    colOf.push(seen[l] ?? 0);
    seen[l] = (seen[l] ?? 0) + 1;
  }
  const lines = used.length;
  return { ordered, lineOf, colOf, lines };
}

/** Y axis = year (rank-based: every unique year occupies one band,
 * regardless of calendar gaps). X axis = `mode`. Edges run parent
 * (older, top) -> child (newer, bottom). Left-aligned rows so sparse
 * early years don't drift to the middle of a wide canvas. A year with
 * more than `maxPerLine` papers wraps row-major onto several lines inside
 * its band (R4-5: LoRA has 30 papers in 2024, ~8,800px in one line); the
 * left-to-right order, and genealogy mode's parent-x heuristic (computed
 * on the unwrapped slot), are the same as without wrapping. */
export function layoutChronological(
  nodes: LineageNode[],
  edges: LineageEdge[],
  mode: XAxisMode = DEFAULT_X_AXIS_MODE,
  options: LayoutOptions = {},
): LayoutResult {
  const maxPerLine =
    options.maxPerLine !== undefined && options.maxPerLine >= 1
      ? Math.floor(options.maxPerLine)
      : Number.POSITIVE_INFINITY;
  const effectiveMode: XAxisMode = X_AXIS_MODES.includes(mode) ? mode : DEFAULT_X_AXIS_MODE;
  const nodeH =
    options.nodeH !== undefined && Number.isFinite(options.nodeH) && options.nodeH > 0
      ? options.nodeH
      : NODE_H;

  const byYear = new Map<YearBucket, LineageNode[]>();
  for (const n of nodes) {
    const key = bucketYear(n.year);
    const bucket = byYear.get(key);
    if (bucket) bucket.push(n);
    else byYear.set(key, [n]);
  }

  const years: YearBucket[] = [...byYear.keys()]
    .filter((y): y is number => y !== UNKNOWN_YEAR)
    .sort((a, b) => a - b);
  if (byYear.has(UNKNOWN_YEAR)) years.push(UNKNOWN_YEAR);

  const ctx = buildLayoutContext(nodes, edges, options.audited ?? false);

  if (effectiveMode !== "genealogy") {
    for (const y of years) {
      const row = byYear.get(y);
      if (!row) continue;
      if (effectiveMode === "rank") {
        row.sort((a, b) => (b.citation_count ?? 0) - (a.citation_count ?? 0));
      } else {
        row.sort(
          (a, b) => scoreForMode(a, effectiveMode, ctx) - scoreForMode(b, effectiveMode, ctx),
        );
      }
    }
  }

  const maxRow = Math.max(0, ...[...byYear.values()].map((v) => v.length));
  const perLine = Math.min(maxRow, maxPerLine);
  const totalW = treeWidthFor(perLine);

  const positioned: PositionedNode[] = [];
  const yearLabels: YearLabel[] = [];

  const xStart = YEAR_LABEL_W + PADDING / 2;
  const step = NODE_W + SIBLING_GAP;
  let bandTop = PADDING;
  for (const year of years) {
    const row = byYear.get(year);
    if (!row) continue;
    if (effectiveMode === "genealogy") {
      row.sort((a, b) => {
        const sa = scoreForMode(a, effectiveMode, ctx);
        const sb = scoreForMode(b, effectiveMode, ctx);
        if (sa !== sb) return sa - sb;
        return (b.citation_count ?? 0) - (a.citation_count ?? 0);
      });
    }
    // #461: inside a year, a paper that cites another paper of the same year
    // sits on a later line, so every line runs downward. Lines break wherever
    // the depth changes; the left-to-right order within a depth is the mode's.
    const plan = planYearLines(row, edges, perLine);
    row.splice(0, row.length, ...plan.ordered);
    const lines = Math.max(1, plan.lines);
    const bandBottom = bandTop + lines * nodeH + (lines - 1) * LINE_GAP;
    let importance: YearLabel["importance"] = "regular";
    if (year !== UNKNOWN_YEAR) {
      if (year % 10 === 0) importance = "decade-major";
      else if (year % 5 === 0) importance = "decade";
    }
    yearLabels.push({
      label: year === UNKNOWN_YEAR ? "Unknown" : String(year),
      y: bandTop + nodeH / 2,
      isUnknown: year === UNKNOWN_YEAR,
      importance,
      top: bandTop,
      bottom: bandBottom,
      count: row.length,
      lines,
    });
    row.forEach((n, i) => {
      const line = plan.lineOf[i] as number;
      const col = plan.colOf[i] as number;
      const x = xStart + col * step;
      positioned.push({ ...n, _x: x, _y: bandTop + line * (nodeH + LINE_GAP) });
      // Genealogy mode places children under their parents' *slot* in the
      // unwrapped order, so wrapping never changes the ordering.
      ctx.placedX.set(n.id, xStart + i * step);
    });
    bandTop = bandBottom + ROW_GAP;
  }
  // Same as before wrapping existed: PADDING + one (band + ROW_GAP) per year + PADDING.
  const totalH = bandTop + PADDING;

  return { positioned, yearLabels, totalW, totalH, perLine, nodeH };
}

/** Nodes whose (in+out) degree clears the 90th percentile -- tagged as
 * "hub" papers. Returns an empty set on graphs too small to talk about
 * percentiles meaningfully (<5 non-isolated nodes). */
export function computeHubSet(nodes: LineageNode[], edges: LineageEdge[]): Set<string> {
  const degree = new Map<string, number>();
  for (const n of nodes) degree.set(n.id, 0);
  for (const e of edges) {
    if (degree.has(e.src)) degree.set(e.src, (degree.get(e.src) ?? 0) + 1);
    if (degree.has(e.dst)) degree.set(e.dst, (degree.get(e.dst) ?? 0) + 1);
  }
  const values = [...degree.values()].filter((d) => d > 0).sort((a, b) => a - b);
  if (values.length < 5) return new Set();
  const idx = Math.min(Math.ceil(values.length * 0.9) - 1, values.length - 1);
  const threshold = Math.max(values[idx] ?? 0, 4);
  const hubs = new Set<string>();
  for (const [id, d] of degree) if (d >= threshold) hubs.add(id);
  return hubs;
}

/** Nodes with no incident edge in the full relation graph (ignoring any
 * UI relation filter, so toggling filter chips never reshuffles which
 * nodes count as orphaned). */
export function computeOrphanSet(nodes: LineageNode[], edges: LineageEdge[]): Set<string> {
  const incident = new Set<string>();
  for (const e of edges || []) {
    if (e.src) incident.add(e.src);
    if (e.dst) incident.add(e.dst);
  }
  const orphans = new Set<string>();
  for (const n of nodes) if (!incident.has(n.id)) orphans.add(n.id);
  return orphans;
}

/** #67: citation-heat ceiling -- 500k matches the most-cited DL papers
 * (~226k ResNet, ~174k "Attention is all you need") so a single runaway
 * citation count doesn't saturate every other card's halo to white. */
export const CITATION_HEAT_CEILING = 500_001;

/** Log-normalised 0..1 "how often is this cited" weight (ported from
 * docs/assets/theme.js's inline `heat` calc in buildCardElement). */
export function computeCitationHeat(citationCount: number | null | undefined): number {
  const cit = typeof citationCount === "number" && citationCount > 0 ? citationCount : 0;
  if (cit === 0) return 0;
  return Math.min(1, Math.log10(cit + 1) / Math.log10(CITATION_HEAT_CEILING));
}

/** Number of discrete halo steps exposed as CSS classes (`heat0` ..
 * `heat{HEAT_BUCKET_COUNT - 1}`) in LineageTree.module.css. The original
 * sets a continuous `--card-heat` custom property via an inline
 * `style.setProperty(...)` call and lets a `box-shadow` `calc()` scale
 * off it; CSP `style-src 'self'` forbids inline `style=` here (P2
 * brief), so the continuous value is quantised into a small, fixed set
 * of pre-computed box-shadow classes instead. */
export const HEAT_BUCKET_COUNT = 6;

/** Which of the `HEAT_BUCKET_COUNT` discrete halo steps a citation count
 * falls into (0 = no citations, `HEAT_BUCKET_COUNT - 1` = at/above the
 * ceiling). Pure quantisation of `computeCitationHeat`. */
export function heatBucket(citationCount: number | null | undefined): number {
  const heat = computeCitationHeat(citationCount);
  return Math.round(heat * (HEAT_BUCKET_COUNT - 1));
}

/** Per-card visual hooks for the current X-axis mode (ported from
 * docs/assets/theme.js's `computeModeData`): a venue tier bucket, a
 * disrupt/incremental/neutral novelty bucket, or a lineage-ancestor hue
 * (0..359), keyed by node id. Modes without a dedicated visual hook
 * ("rank" / "citation_log" / "centrality") return an empty map -- the
 * card simply shows no extra accent for those. */
export type ModeDatum =
  | { kind: "tier"; value: 1 | 2 | 3 | null }
  | { kind: "novelty"; value: "disrupt" | "incremental" | "neutral" }
  | { kind: "lineage"; value: number };

export function computeModeData(
  nodes: LineageNode[],
  edges: LineageEdge[],
  mode: XAxisMode,
  audited = false,
): Map<string, ModeDatum> {
  const meta = new Map<string, ModeDatum>();

  if (mode === "venue") {
    for (const n of nodes) {
      const bucket = venueTierBucket(n.venue_tier);
      const value = bucket >= 1 && bucket <= 3 ? (bucket as 1 | 2 | 3) : null;
      meta.set(n.id, { kind: "tier", value });
    }
    return meta;
  }

  if (mode === "novelty") {
    const incoming = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
    for (const e of edges) {
      if (!countsForNovelty(e, audited)) continue;
      incoming.get(e.dst)?.push(e.relation);
    }
    for (const n of nodes) {
      let disrupt = 0;
      let incremental = 0;
      for (const rel of incoming.get(n.id) ?? []) {
        if (rel === "supersedes" || rel === "contrasts") disrupt += 1;
        else if (rel === "successor" || rel === "extends" || rel === "ablation") incremental += 1;
      }
      let value: "disrupt" | "incremental" | "neutral" = "neutral";
      if (disrupt > incremental) value = "disrupt";
      else if (incremental > disrupt) value = "incremental";
      meta.set(n.id, { kind: "novelty", value });
    }
    return meta;
  }

  if (mode === "genealogy") {
    // Walk each node up to its furthest ancestor reachable via parent
    // edges; the ancestor id becomes the lineage bucket. Cards in the
    // same bucket get the same hue offset.
    const parents = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
    for (const e of edges) {
      parents.get(e.dst)?.push(e.src);
    }
    const root = (id: string, seen: Set<string> = new Set<string>()): string => {
      if (seen.has(id)) return id;
      seen.add(id);
      const parentIds = parents.get(id) ?? [];
      if (parentIds.length === 0) return id;
      // Pick the parent with the smallest id deterministically so the
      // bucket assignment is stable across renders.
      const sorted = [...parentIds].sort();
      return root(sorted[0] as string, seen);
    };
    for (const n of nodes) {
      const ancestor = root(n.id);
      // Simple FNV-1a-ish string hash to a 0..359 hue offset -- quality
      // is fine for visual bucketing, not cryptographic.
      let h = 0;
      for (let i = 0; i < ancestor.length; i++) h = (h * 31 + ancestor.charCodeAt(i)) & 0xffff;
      meta.set(n.id, { kind: "lineage", value: h % 360 });
    }
    return meta;
  }

  return meta;
}

/** Thin-lineage thresholds (R2 UX review P2-8). A theme is "thin" when
 * it has very few relations, or fewer relations than papers (most papers
 * then hang off at most one line). Paper count alone is not a signal: a
 * 13-paper theme with 40 relations is dense. */
export const SPARSE_EDGE_THRESHOLD = 5;
export const SPARSE_EDGES_PER_NODE = 1;

export function isSparseLineage(nodeCount: number, edgeCount: number): boolean {
  if (nodeCount <= 0) return false;
  return edgeCount < SPARSE_EDGE_THRESHOLD || edgeCount / nodeCount < SPARSE_EDGES_PER_NODE;
}

/** One-line hint shown under a sparse lineage. There is no scheduled
 * regeneration (themes are rebuilt only on request / by an operator), so
 * the copy must not promise one (the old text claimed a weekly Sunday
 * rebuild). */
/** #463: a theme whose papers span this many years or more is probably a
 * broad / ambiguous name (State Space Models: 1982–2026, statistics and
 * Mamba mixed). The page says so instead of presenting one family. */
export const WIDE_SPAN_YEARS = 30;
export function wideSpanNotice(nodes: ReadonlyArray<{ year?: unknown }>): string | null {
  const years = nodes
    .map((n) => n.year)
    .filter((y): y is number => typeof y === "number" && Number.isFinite(y));
  if (years.length < 10) return null;
  const min = Math.min(...years);
  const max = Math.max(...years);
  if (max - min < WIDE_SPAN_YEARS) return null;
  return `🔎 この系譜は ${min}–${max} の ${max - min} 年にわたります。テーマ名が広く、別の分野の論文（同じ語を使う古い研究など）が混ざっている可能性があります。年で絞り込むか、より具体的なテーマ名（手法名など）で依頼し直すと読みやすくなります。`;
}

/** #473: the pipeline followed one sense of an ambiguous field name (the
 * majority subfield of the keyword seeds) and set aside surveys / method
 * papers from another sense. The page says which sense it shows. */
export function seedScopeNotice(meta: Record<string, unknown> | undefined): string | null {
  const scope = meta?.seed_scope;
  if (!scope || typeof scope !== "object") return null;
  const s = scope as Record<string, unknown>;
  const excluded =
    (Array.isArray(s.excluded_surveys) ? s.excluded_surveys.length : 0) +
    (typeof s.excluded_canonical === "number" ? s.excluded_canonical : 0);
  if (excluded === 0 || typeof s.subfield !== "string" || !s.subfield) return null;
  return `🧭 このテーマ名は複数の分野で使われています。検索で多く見つかった分野「${s.subfield}」の系譜を表示し、別の分野の文献 ${excluded} 件は種（出発点）から外しました。別の分野を見たい場合は、より具体的なテーマ名で依頼してください。`;
}

export function sparseLineageNotice(nodeCount: number, edgeCount: number): string {
  return `🌱 このテーマは家系図がまだ薄いです（${nodeCount} 論文 / ${edgeCount} 関係）。論文が少ないうちは家系図が薄くなります。作り直しで密になることがあります。`;
}
