"use client";

/**
 * SVG canvas for the tree/timeline layouts -- ported from the edge +
 * marker + node-card half of docs/assets/lineage.js `drawSvg`. Takes a
 * `GraphModel` (lib/lineage/layout/view-model.ts, already positioned
 * and geometry-resolved) and draws it; no layout math happens here.
 *
 * Edge hover/focus highlighting mirrors `highlightConnectedEdges`:
 * connected edges go to full opacity + a touch wider, everything else
 * dims, instead of the original's `.edge--highlight`/`.edge--dim`
 * classes (done here with plain attributes computed from the hovered
 * node id, since there is no CSS sibling-combinator equivalent without
 * a shared ancestor class per node).
 *
 * Edge tooltip: the original (`#tooltip` in docs/iclr-2026/lineage.html
 * + `onEdgeHover`/`onEdgeMove`/`onEdgeLeave` in lineage.js) is a
 * cursor-following `<div>` positioned via `tooltip.style.left/top` --
 * impossible under this app's CSP (`style-src 'self'`, no inline
 * style). Instead this is a `<foreignObject>` anchored to the edge's
 * midpoint (`path.labelX/labelY`, the same point the relation-label
 * chip already uses), positioned via SVG `x`/`y` attributes and
 * clamped to stay inside the canvas -- the same approach
 * components/themes/LineageTree.tsx already uses for its edge tooltip
 * and card popover. Same content (relation, rationale, confidence) and
 * same instant show-on-hover/focus, hide-on-leave/blur timing as the
 * original; only the anchor point (edge midpoint vs. cursor position)
 * differs.
 *
 * Marker colors are literal `oklch(...)` strings (ported verbatim from
 * lineage.js's `markers` array), not CSS custom properties -- `fill`/
 * `stroke` are plain presentation attributes here, so this is not an
 * inline `style=` attribute and is unaffected by the CSP.
 */
import { forwardRef, useState } from "react";
import { FOUNDATIONAL_DASH } from "../../../lib/lineage/edge-style";
import {
  edgeRelationLabelJa,
  FOUNDATIONAL_CITE_SHORT_JA,
  foundationalRationaleOverride,
  isFoundationalCite,
} from "../../../lib/lineage/foundational";
import { NODE_W } from "../../../lib/lineage/layout/constants";
import type { GraphModel } from "../../../lib/lineage/layout/view-model";
import { useRelationAudited } from "../relation-audit";
import { NodeCard } from "./node-card";
import { relationStrokeClass } from "./relation-colors";

type MarkerShape = "filled" | "hollow" | "dot" | "cross";

const MARKERS: readonly [string, string, MarkerShape][] = [
  ["supersedes", "oklch(55% 0.14 75)", "filled"],
  ["successor", "oklch(72% 0.13 80)", "filled"],
  ["extends", "oklch(62% 0.14 145)", "filled"],
  ["ablation", "oklch(60% 0.13 240)", "hollow"],
  ["baseline", "oklch(60% 0.02 270)", "dot"],
  ["contrasts", "oklch(58% 0.20 25)", "cross"],
];

const TOOLTIP_W = 220;
const TOOLTIP_H = 92;
const TOOLTIP_GAP = 10;

function edgeKey(edge: { src: string; dst: string; relation: string }): string {
  return `${edge.src}\u0000${edge.dst}\u0000${edge.relation}`;
}

export interface GraphCanvasProps {
  graph: GraphModel;
  onSelect: (id: string) => void;
  registerCard: (id: string, el: HTMLButtonElement | null) => void;
}

export const GraphCanvas = forwardRef<SVGSVGElement, GraphCanvasProps>(function GraphCanvas(
  { graph, onSelect, registerCard },
  ref,
) {
  const audited = useRelationAudited();
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string | null>(null);
  const { positioned, edges, svgSize } = graph;
  // #715: an UNAUDITED foundational reference-list cite shows plain
  // reference-list wording instead of the rule's over-claiming rationale.
  const titleById = new Map(positioned.map((n) => [n.id, n.title ?? n.id]));
  const rationaleOf = (edge: GraphModel["edges"][number]["edge"]): string =>
    foundationalRationaleOverride(
      edge,
      audited,
      String(titleById.get(edge.dst) ?? edge.dst),
      String(titleById.get(edge.src) ?? edge.src),
    ) ?? edge.rationale;

  if (positioned.length === 0) {
    return (
      <p className="py-8 text-center text-sm text-ink-subtle">表示できるデータがありません。</p>
    );
  }

  const width = Math.max(svgSize.width, 320);
  const height = Math.max(svgSize.height, 200);
  const hoveredEdge = hoveredEdgeKey
    ? edges.find(({ edge }) => edgeKey(edge) === hoveredEdgeKey)
    : null;

  return (
    <svg
      ref={ref}
      role="img"
      aria-label="Paper lineage graph showing relationships between research papers"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="block"
    >
      <title>論文の系譜グラフ</title>
      <defs>
        {MARKERS.map(([key, color, kind]) => (
          <marker
            key={key}
            id={`arrow-${key}`}
            viewBox="0 0 10 10"
            refX={9}
            refY={5}
            markerWidth={7}
            markerHeight={7}
            orient="auto-start-reverse"
          >
            {kind === "filled" && <path d="M0,0 L10,5 L0,10 z" fill={color} />}
            {kind === "hollow" && (
              <circle cx={5} cy={5} r={3} fill="white" stroke={color} strokeWidth={1.5} />
            )}
            {kind === "dot" && <circle cx={5} cy={5} r={1.8} fill={color} />}
            {kind === "cross" && (
              <path d="M0,0 L10,10 M10,0 L0,10" stroke={color} strokeWidth={1.8} fill="none" />
            )}
          </marker>
        ))}
      </defs>
      <g id="edges">
        {edges.map(({ edge, markerClass, label, path, style }) => {
          const connected =
            hoveredId !== null && (edge.src === hoveredId || edge.dst === hoveredId);
          const dimmed = hoveredId !== null && !connected;
          // #715: an UNAUDITED foundational reference-list cite is drawn
          // hedged (thin, faint, short dash — same look as the theme tree)
          // and its on-canvas label is 引用, not the plain relation label.
          const foundational = isFoundationalCite(edge) && !audited;
          const baseOpacity = foundational ? 0.5 : style ? Number(style.opacity) : 0.9;
          const baseWidth = foundational ? 1.2 : style ? Number(style.width) : 1.4;
          const opacity = dimmed ? baseOpacity * 0.25 : connected ? 1 : baseOpacity;
          const strokeWidth = connected ? baseWidth + 0.6 : baseWidth;
          const key = edgeKey(edge);
          const tooltipLabel = `${label ? edgeRelationLabelJa(edge, audited) : edge.relation}: ${rationaleOf(edge)}${
            typeof edge.confidence === "number" ? ` (confidence ${edge.confidence.toFixed(2)})` : ""
          }`;
          return (
            // biome-ignore lint/a11y/noStaticElementInteractions: mirrors hover/focus bubbling from the focusable hit-area <path> below (tabIndex + aria-label) to show the tooltip, same pattern as components/themes/LineageTree.tsx's edge <g>.
            <g
              key={key}
              data-foundational-cite={foundational ? "" : undefined}
              onMouseEnter={() => setHoveredEdgeKey(key)}
              onMouseLeave={() =>
                setHoveredEdgeKey((current) => (current === key ? null : current))
              }
              onFocus={() => setHoveredEdgeKey(key)}
              onBlur={() => setHoveredEdgeKey((current) => (current === key ? null : current))}
            >
              <path
                d={path.d}
                className={relationStrokeClass(markerClass)}
                fill="none"
                strokeWidth={strokeWidth}
                strokeOpacity={opacity}
                strokeDasharray={foundational ? FOUNDATIONAL_DASH : undefined}
                strokeLinecap={foundational ? "butt" : undefined}
                markerEnd={`url(#arrow-${markerClass})`}
              />
              {/* Wider invisible hit-area, keyboard-focusable, so hovering/
                  tabbing to a thin edge is not required pixel-perfect --
                  same rationale as LineageTree.tsx's `.edgeHit`. */}
              <path
                d={path.d}
                fill="none"
                stroke="transparent"
                strokeWidth={14}
                className="cursor-pointer"
                tabIndex={0}
                aria-label={tooltipLabel}
              />
              {label && (
                <g opacity={dimmed ? 0.4 : 1}>
                  <rect
                    x={path.labelX - 14}
                    y={path.labelY - 8}
                    width={28}
                    height={16}
                    rx={3}
                    className={`fill-[var(--color-surface)] ${relationStrokeClass(markerClass)}`}
                    strokeWidth={1}
                    strokeDasharray={foundational ? FOUNDATIONAL_DASH : undefined}
                  />
                  <text
                    x={path.labelX}
                    y={path.labelY + 4}
                    textAnchor="middle"
                    className="fill-ink-subtle text-[0.6rem]"
                  >
                    {foundational ? FOUNDATIONAL_CITE_SHORT_JA : label}
                  </text>
                </g>
              )}
            </g>
          );
        })}
      </g>
      <g id="nodes">
        {positioned.map((node) => (
          <NodeCard
            key={node.id}
            node={node}
            width={NODE_W}
            height={node._h}
            isFocus={node.id === graph.focusId}
            onSelect={onSelect}
            onHoverChange={(id, hovered) => setHoveredId(hovered ? id : null)}
            ref={(el) => registerCard(node.id, el)}
          />
        ))}
      </g>
      {hoveredEdge &&
        (() => {
          const { edge, markerClass, label, path } = hoveredEdge;
          const flip = path.labelY - TOOLTIP_H - TOOLTIP_GAP < 0;
          const ttX = Math.max(0, Math.min(path.labelX - TOOLTIP_W / 2, width - TOOLTIP_W));
          const ttY = flip
            ? Math.min(path.labelY + TOOLTIP_GAP, height - TOOLTIP_H)
            : path.labelY - TOOLTIP_H - TOOLTIP_GAP;
          return (
            <foreignObject x={ttX} y={Math.max(0, ttY)} width={TOOLTIP_W} height={TOOLTIP_H}>
              <div
                role="tooltip"
                className="pointer-events-none rounded-md bg-ink px-3 py-2 text-xs text-paper shadow-lg"
              >
                <div className="text-[0.65rem] tracking-wide text-paper/70 uppercase">
                  {label ? edgeRelationLabelJa(edge, audited) : markerClass}
                </div>
                <p className="mt-1 line-clamp-3 leading-snug">{rationaleOf(edge)}</p>
                {typeof edge.confidence === "number" && (
                  <div className="mt-1 text-[0.65rem] text-paper/60">
                    confidence {edge.confidence.toFixed(2)}
                  </div>
                )}
              </div>
            </foreignObject>
          );
        })()}
    </svg>
  );
});
