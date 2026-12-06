/**
 * #459: how one edge of the family tree is drawn.
 *
 * A theme can have 200+ plain-citation edges; drawn all alike they bury the
 * few strong relations and the main path. Edges are layered (plain citations
 * under strong relations under the main path), plain citations are thin and
 * faint, and pointing at a paper (hover or selection) brings its own edges
 * forward and fades the rest.
 */

import {
  CITATION_FUNCTION_TIERS,
  type CitationTier,
  citationTierOf,
} from "@paperpilot/core/citation-function/tiers";

export interface EdgeStyleInput {
  relation: string;
  /** R2-79: display tier of the edge's `citation.function` (absent = `hide`). */
  citationTier?: CitationTier;
  confidence: number;
  influential: boolean;
  selected: boolean;
  onMain: boolean;
  onPath: boolean;
  showMainPath: boolean;
  /** The paper under the pointer / selected, if any. */
  focusId: string | null;
  src: string;
  dst: string;
}

export interface EdgeStyle {
  width: number;
  opacity: number;
}

/** Draw order: plain citations first (bottom), strong relations, then the main path. */
export function edgeLayer(relation: string, onMain: boolean): 0 | 1 | 2 {
  if (onMain) return 2;
  return relation === "baseline_only" ? 0 : 1;
}

export function edgeStyle(i: EdgeStyleInput): EdgeStyle {
  const plain = i.relation === "baseline_only";
  const base = i.influential ? 3 : Math.max(1, i.confidence * 2);
  // R2-79: a plain citation whose function is shown gets a line wide enough
  // for its dot/dash pattern to read; it stays on the plain-citation layer.
  const tier = plain ? (i.citationTier ?? "hide") : "hide";
  const plainWidth = tier === "show" ? 2 : tier === "hedged" ? 1.5 : 1;
  const baseWidth = plain && !i.influential ? plainWidth : base;
  if (i.selected) return { width: i.onMain || i.onPath ? 7 : 4, opacity: 1 };
  if (i.onPath) return { width: 6, opacity: 1 };
  if (i.onMain) return { width: 5, opacity: 1 };
  if (i.focusId !== null) {
    const touches = i.src === i.focusId || i.dst === i.focusId;
    if (touches) return { width: Math.max(2, baseWidth + 1), opacity: 1 };
    return { width: baseWidth, opacity: plain ? 0.05 : 0.2 };
  }
  if (i.showMainPath) {
    return { width: baseWidth, opacity: plain ? (tier === "hide" ? 0.18 : 0.3) : 0.45 };
  }
  if (plain) {
    const tierOpacity = tier === "show" ? 0.7 : tier === "hedged" ? 0.5 : 0.28;
    return { width: baseWidth, opacity: i.influential ? Math.max(0.55, tierOpacity) : tierOpacity };
  }
  return { width: baseWidth, opacity: 0.9 };
}

export interface Box {
  x: number;
  y: number;
}

export interface EdgeAnchors {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** The citing paper is not on a lower line than the cited one (a year that
   * disagrees with the citation, or two papers of one year). */
  notDownward: boolean;
}

/**
 * #461: where an edge leaves the cited paper's card (`src`) and meets the
 * citing paper's card (`dst`). The usual case runs bottom-centre to top-centre.
 * When the citing card is on the same line or above, joining bottom to top
 * would run through the cards themselves, so the edge joins the facing sides
 * instead (side to side on one line; top to bottom when the citing card is
 * above).
 */
export function edgeAnchors(src: Box, dst: Box, w: number, h: number): EdgeAnchors {
  if (dst.y > src.y) {
    return { x1: src.x + w / 2, y1: src.y + h, x2: dst.x + w / 2, y2: dst.y, notDownward: false };
  }
  if (dst.y < src.y) {
    return { x1: src.x + w / 2, y1: src.y, x2: dst.x + w / 2, y2: dst.y + h, notDownward: true };
  }
  const right = dst.x >= src.x;
  return {
    x1: right ? src.x + w : src.x,
    y1: src.y + h / 2,
    x2: right ? dst.x : dst.x + w,
    y2: dst.y + h / 2,
    notDownward: true,
  };
}

/**
 * R2-79 (#592): how a plain citation whose citation FUNCTION is shown is
 * drawn. Colour is never the only cue: each look also has its own line
 * pattern. `builds_on` / `contrasts` sit on `extends` / `contrasts` edges and
 * keep that relation's colour, so they need no look of their own; every
 * `hide`-tier function stays the plain grey citation.
 *
 * Tailwind only ships class names it sees written out in full, so the
 * stroke classes are literal strings.
 */
export type CitationLookKind = "surveyed" | "compares";

export interface CitationLook {
  kind: CitationLookKind;
  strokeClass: string;
  /** SVG `stroke-dasharray` (round caps turn the 0.1 dashes into dots). */
  dash: string;
}

export const CITATION_LOOKS: Readonly<Record<CitationLookKind, CitationLook>> = {
  surveyed: { kind: "surveyed", strokeClass: "stroke-[var(--rel-surveyed)]", dash: "0.1 4" },
  compares: { kind: "compares", strokeClass: "stroke-[var(--rel-compares)]", dash: "9 5" },
};

/** The dashed pattern of a citation that runs up or sideways (#461). */
export const NOT_DOWNWARD_DASH = "5 4";

export function citationLook(relation: string, fn: string | undefined | null): CitationLook | null {
  if (relation !== "baseline_only") return null;
  if (fn !== "surveyed" && fn !== "compares") return null;
  if (citationTierOf(fn) === "hide") return null;
  return CITATION_LOOKS[fn];
}

/** The edge's dash pattern: a citation look's pattern wins over the
 * not-downward dashes (the look is what the legend names). */
export function edgeDash(look: CitationLook | null, notDownward: boolean): string | undefined {
  if (look) return look.dash;
  return notDownward ? NOT_DOWNWARD_DASH : undefined;
}

/** Legend order of the functions the viewer names. */
export const CITATION_LEGEND_ORDER = ["surveyed", "builds_on", "contrasts", "compares"] as const;
export type CitationLegendKind = (typeof CITATION_LEGEND_ORDER)[number];

/**
 * The named functions present in a theme (one pass over its edges), in
 * legend order. Only functions whose tier is not `hide` and that sit on a
 * relation they may sit on are counted.
 */
export function citationLegendKinds(
  edges: readonly { relation: string; citation?: { function: string } }[],
): CitationLegendKind[] {
  const seen = new Set<string>();
  for (const e of edges) {
    const fn = e.citation?.function;
    if (fn !== undefined && citationTierOf(fn) !== "hide") seen.add(fn);
  }
  return CITATION_LEGEND_ORDER.filter((fn) => seen.has(fn));
}

/** Measured precision of `fn` for display (e.g. "0.67"), or null. */
export function citationPrecisionText(fn: string): string | null {
  if (!Object.hasOwn(CITATION_FUNCTION_TIERS, fn)) return null;
  const p = CITATION_FUNCTION_TIERS[fn as keyof typeof CITATION_FUNCTION_TIERS].precision;
  return p === null ? null : p.toFixed(2);
}
