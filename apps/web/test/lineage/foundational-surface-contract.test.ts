/**
 * #715 / PR #716 contract: every web source file that reads relation
 * semantics (the `extends` literal, relation label tables, strong-relation
 * sets, relation colour/stroke maps, main-path relation weights) is listed
 * here with how it treats foundational reference-list cites. Two review
 * rounds missed surfaces (timeline, novelty mode); this test makes a NEW
 * surface fail until someone decides whether it needs the hedge.
 *
 * - `helper`: draws/labels/counts edges with strong semantics → must import
 *   `lib/lineage/foundational` (isFoundationalCite / edgeRelationLabelJa /
 *   countStrongRelations / foundationalRationaleOverride / constants).
 * - `delegated`: produces a value another listed `helper` file hedges before
 *   it is shown (named in `hedgedBy`).
 * - `type-level`: talks about a relation TYPE (filter chip, legend row,
 *   static explainer), never about one edge's evidence.
 * - `layout-only`: placement heuristics with no visible relation claim.
 * - `definition`: the relation vocabulary / schema validation itself.
 * - `v2-focus`: the separate Focus View (/lineage) over v2 claim releases;
 *   `data/published/lineage-pilot-index-v1.json` has no entries, so no edge
 *   is shown today (follow-up when a pilot release is published).
 *
 * If this test fails for a file you added: route edge labels/counts/styles
 * through `lib/lineage/foundational.ts` (audited exemption:
 * `isFoundationalCite(e) && !audited`) and add the file as `helper`, or add
 * it with the kind and a reason that explains why no hedge is needed.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOTS = ["app", "components", "lib"];

/** Patterns that mean "this file reads relation semantics". */
const SIGNALS: readonly RegExp[] = [
  /["']extends["']/,
  /^\s*extends:\s/m,
  /\bRELATION_LABEL_JA\b/,
  /\bRELATION_LABELS\b/,
  /\brelationLabelFor\(/,
  /\brelationLabelJa\(/,
  /\blabelForRelation\(/,
  /\bisStrongRelation\(/,
  /\bGENEALOGY\b/,
  /\bMAIN_PATH_RELATION_WEIGHT\b/,
  /\bRELATION_(STROKE|BADGE|DOT)_CLASS\b/,
  /\brelationStrokeClass\(/,
  /\bRELATION_MEANING_JA\b/,
];

/** A strong-semantics comparison on the `extends` literal. */
const EXTENDS_COMPARISON =
  /(===|!==)\s*["']extends["']|["']extends["']\s*(===|!==)|case\s+["']extends["']/;

const HELPER_IMPORT =
  /from\s+["'][./]*(?:lib\/)?lineage\/foundational["']|from\s+["']\.\/foundational["']/;

type Kind = "helper" | "delegated" | "type-level" | "layout-only" | "definition" | "v2-focus";
interface Entry {
  kind: Kind;
  reason: string;
  hedgedBy?: string;
}

const SURFACES: Record<string, Entry> = {
  // ---- helper: edge-level labels / strokes / counts, hedged via foundational.ts
  "components/catalog/catalog-theme-position.tsx": {
    kind: "helper",
    reason: "系譜での位置 breakdown: own hedged bucket, `foundationalCount > 0 && !audited`",
  },
  "components/lineage/graph/graph-canvas.tsx": {
    kind: "helper",
    reason: "conference graph: on-canvas label, stroke, aria and tooltip",
  },
  "components/lineage/graph/legend.tsx": {
    kind: "helper",
    reason: "conference legend: foundational row when the graph has unaudited ones",
  },
  "components/lineage/relation-list.tsx": {
    kind: "helper",
    reason: "conference relation list: hedged badge + rationale override (chips are type-level)",
  },
  "components/themes/EdgeEvidence.tsx": {
    kind: "helper",
    reason: "evidence panel heading/note/rationale + theme relation list",
  },
  "components/themes/LineageTree.tsx": {
    kind: "helper",
    reason: "tree edges (stroke/dash/aria/tooltip), chip sub-count, novelty audited flag",
  },
  "components/themes/ReadingGuide.tsx": {
    kind: "helper",
    reason: "reading-guide legend: type-level rows + foundational row when present",
  },
  "components/themes/ThemeTimeline.tsx": {
    kind: "helper",
    reason: "timeline lines: edge-aware label, override rationale, hedged dash",
  },
  "lib/lineage/main-path.ts": {
    kind: "helper",
    reason: "main-path weight 2.5 for a foundational cite (path heuristic, tier-independent)",
  },
  "lib/lineage/paper-neighbors.ts": {
    kind: "helper",
    reason: "土台/発展 kinds, strong traversal, path cost and strongCount",
  },
  "lib/lineage/theme-position.ts": {
    kind: "helper",
    reason: "catalog position counts: foundational bucket, not strong (unaudited)",
  },
  "lib/themes-tree.ts": {
    kind: "helper",
    reason: "novelty mode: card colour (computeModeData) and sort (scoreForMode)",
  },
  // ---- delegated
  "lib/lineage/layout/view-model.ts": {
    kind: "delegated",
    reason: "GraphEdgeModel.label is the plain type label; the canvas replaces it per edge",
    hedgedBy: "components/lineage/graph/graph-canvas.tsx",
  },
  // ---- type-level
  "app/how-it-works/page.tsx": {
    kind: "type-level",
    reason: "static explainer of the relation types; already explains 基礎文献リスト",
  },
  "components/lineage/graph/relation-filter.tsx": {
    kind: "type-level",
    reason: "filter chips by relation type (filter semantics = data relation)",
  },
  "components/lineage/graph/relation-colors.ts": {
    kind: "type-level",
    reason: "relation → colour class map; hedging (dash/width) is applied by graph-canvas",
  },
  "lib/lineage/layout/edges.ts": {
    kind: "type-level",
    reason: "per-relation base stroke weight; graph-canvas overrides it for foundational cites",
  },
  // ---- layout-only
  "lib/lineage/layout/constants.ts": {
    kind: "layout-only",
    reason: "GENEALOGY set used only to place nodes around the focus (no label/count)",
  },
  "lib/lineage/layout/tree.ts": {
    kind: "layout-only",
    reason: "focus-tree BFS placement (`_rel` is never rendered)",
  },
  // ---- definition
  "lib/lineage/core.ts": { kind: "definition", reason: "artifact schema validation" },
  "lib/lineage/relations.ts": { kind: "definition", reason: "relation vocabulary + type labels" },
  "lib/lineage/foundational.ts": { kind: "definition", reason: "the helper itself" },
  // ---- v2 Focus View (no published pilot release today)
  "components/lineage/focus/ClaimList.tsx": { kind: "v2-focus", reason: "Focus View claim list" },
  "components/lineage/focus/Controls.tsx": { kind: "v2-focus", reason: "Focus View filter chips" },
  "components/lineage/focus/GraphView.tsx": { kind: "v2-focus", reason: "Focus View graph" },
  "lib/lineage/v2/artifact.ts": { kind: "v2-focus", reason: "v2 claim validation" },
  "lib/lineage/v2/constants.ts": { kind: "v2-focus", reason: "v2 vocabulary" },
  "lib/lineage/v2/fixture.ts": { kind: "v2-focus", reason: "v2 review fixture validation" },
  "lib/lineage/v2/index.ts": { kind: "v2-focus", reason: "v2 re-exports" },
  "lib/lineage/v2/layout.ts": { kind: "v2-focus", reason: "v2 labels" },
  "lib/lineage/v2/projection.ts": { kind: "v2-focus", reason: "v2 claim ordering" },
  "lib/lineage/v2/state.ts": { kind: "v2-focus", reason: "v2 default filters" },
};

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(p);
  }
}

function sources(): Map<string, string> {
  const files: string[] = [];
  for (const r of ROOTS) walk(join(WEB, r), files);
  return new Map(
    files.map((f) => [relative(WEB, f).split("\\").join("/"), readFileSync(f, "utf8")]),
  );
}

const SRC = sources();
const signalled = [...SRC].filter(([, s]) => SIGNALS.some((re) => re.test(s))).map(([f]) => f);

describe("foundational-cite surface contract (#715)", () => {
  it("finds the relation-reading files (sanity)", () => {
    expect(signalled.length).toBeGreaterThan(20);
  });

  it("every file that reads relation semantics is classified here", () => {
    const unlisted = signalled.filter((f) => !(f in SURFACES));
    expect(
      unlisted,
      "new relation-reading surface: route it through lib/lineage/foundational.ts or classify it in SURFACES",
    ).toEqual([]);
  });

  it("no stale entries (a listed file still exists and still reads relations)", () => {
    const stale = Object.keys(SURFACES).filter((f) => !signalled.includes(f));
    expect(stale).toEqual([]);
  });

  it("helper surfaces import lib/lineage/foundational", () => {
    const missing = Object.entries(SURFACES)
      .filter(([f, e]) => e.kind === "helper" && f !== "lib/lineage/foundational.ts")
      .filter(([f]) => !HELPER_IMPORT.test(SRC.get(f) ?? ""))
      .map(([f]) => f);
    expect(missing).toEqual([]);
  });

  it("delegated surfaces name a helper that hedges them", () => {
    for (const [f, e] of Object.entries(SURFACES)) {
      if (e.kind !== "delegated") continue;
      expect(e.hedgedBy, f).toBeDefined();
      expect(SURFACES[e.hedgedBy as string]?.kind, f).toBe("helper");
    }
  });

  it('a strong-semantics `=== "extends"` comparison lives only in helper/definition/v2 files', () => {
    const bad = [...SRC]
      .filter(([, s]) => EXTENDS_COMPARISON.test(s))
      .map(([f]) => f)
      .filter((f) => !["helper", "definition", "v2-focus"].includes(SURFACES[f]?.kind ?? ""));
    expect(bad).toEqual([]);
  });

  it("the novelty mode reads the foundational helper (regression for the missed surface)", () => {
    const tree = SRC.get("lib/themes-tree.ts") ?? "";
    expect(tree).toMatch(/isFoundationalCite/);
  });
});
