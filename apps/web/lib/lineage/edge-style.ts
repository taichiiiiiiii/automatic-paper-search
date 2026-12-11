/**
 * #459: how one edge of the family tree is drawn.
 *
 * A theme can have 200+ plain-citation edges; drawn all alike they bury the
 * few strong relations and the main path. Edges are layered (plain citations
 * under strong relations under the main path), plain citations are thin and
 * faint, and pointing at a paper (hover or selection) brings its own edges
 * forward and fades the rest.
 */

import { relationForCitationFunction } from "@paperpilot/core/citation-function";
import type { CitationTier } from "@paperpilot/core/citation-function/tiers";
import { type CitationFunctionDisplay, citationFunctionDisplay } from "./citation-function";

export interface EdgeStyleInput {
  relation: string;
  /** R2-79: the tier of `citationFunctionDisplay(edge.citation)` (the single
   * gate; `null` display = `hide`), never the raw tier of the function. */
  citationTier?: CitationTier;
  /** #715: the edge is a foundational reference-list cite
   * (`isFoundationalCite`): drawn hedged (thinner, fainter, short dash). */
  foundational?: boolean;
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
  // #715: a foundational reference-list cite is an unconfirmed method
  // development: thinner and fainter than a sentence-backed strong relation,
  // with its own short dash (edgeDash). Explicit selection / path highlights
  // stay visible; on the main path it stays lighter than a confirmed edge.
  if (i.foundational && !plain) {
    const w = 1.2;
    if (i.selected) return { width: i.onMain || i.onPath ? 7 : 4, opacity: 1 };
    if (i.onPath) return { width: 6, opacity: 1 };
    if (i.onMain) return { width: 2.5, opacity: 0.85 };
    if (i.focusId !== null) {
      const touches = i.src === i.focusId || i.dst === i.focusId;
      if (touches) return { width: 2.2, opacity: 0.9 };
      return { width: w, opacity: 0.12 };
    }
    if (i.showMainPath) return { width: w, opacity: 0.36 };
    return { width: w, opacity: 0.58 };
  }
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
 * drawn. Every input is the DISPLAY returned by `citationFunctionDisplay`
 * (`./citation-function`, the one gate reading core's display tiers), never
 * a raw function. Colour is never the only cue: each look also has its own
 * line pattern. `builds_on` / `contrasts` sit on `extends` / `contrasts`
 * edges and keep that relation's colour, so they need no look of their own;
 * a hidden function (display `null`) stays the plain grey citation.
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

/** #715: the short dash of a foundational reference-list cite (hedged
 * extends). Distinct from the not-downward dash and every citation look. */
export const FOUNDATIONAL_DASH = "2 3";

export function citationLook(
  relation: string,
  display: CitationFunctionDisplay | null,
): CitationLook | null {
  if (relation !== "baseline_only" || display === null) return null;
  const fn = display.function;
  if (fn !== "surveyed" && fn !== "compares") return null;
  return CITATION_LOOKS[fn];
}

/**
 * The edge's dash pattern. Both cues survive when both apply (decision,
 * design 41 R2-79): a citation look on a not-downward edge ALTERNATES the
 * look's segment with the not-downward dash (surveyed 「0.1 4 5 4」 = dot,
 * dash; compares 「9 5 5 4」 = long dash, short dash), so neither the
 * function's pattern nor the #461 not-downward cue is silently replaced and
 * colour is never the only cue. The reading guide says so.
 *
 * #715: a foundational reference-list cite (`foundational`) gets its own
 * short dash, alternated with the not-downward dash the same way. It sits on
 * an `extends` edge, so a citation look never applies at the same time.
 */
export function edgeDash(
  look: CitationLook | null,
  notDownward: boolean,
  foundational = false,
): string | undefined {
  if (foundational) {
    return notDownward ? `${FOUNDATIONAL_DASH} ${NOT_DOWNWARD_DASH}` : FOUNDATIONAL_DASH;
  }
  if (look) return notDownward ? `${look.dash} ${NOT_DOWNWARD_DASH}` : look.dash;
  return notDownward ? NOT_DOWNWARD_DASH : undefined;
}

/** Legend order of the functions the viewer names. Every function core's
 * display table does not hide must be here (a test checks it), so a function
 * moved to `show`/`hedged` cannot go missing from the legend. */
export const CITATION_LEGEND_ORDER = ["surveyed", "builds_on", "contrasts", "compares"] as const;
export type CitationLegendKind = (typeof CITATION_LEGEND_ORDER)[number];

/**
 * The named functions present in a theme (one pass over its edges), in
 * legend order: every function whose display is not hidden and that sits on
 * the relation the parser allows for it (`relationForCitationFunction`; the
 * same check `citationDetailProblem` applies when the file is read).
 */
export function citationLegendKinds(
  edges: readonly { relation: string; citation?: unknown }[],
): CitationLegendKind[] {
  const seen = new Set<string>();
  for (const e of edges) {
    const d = citationFunctionDisplay(e.citation);
    if (d !== null && relationForCitationFunction(d.function) === e.relation) seen.add(d.function);
  }
  return CITATION_LEGEND_ORDER.filter((fn) => seen.has(fn));
}
