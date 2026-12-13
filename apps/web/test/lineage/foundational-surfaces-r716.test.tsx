// @vitest-environment jsdom
/**
 * #715 / PR #716 (systematic surface audit): the surfaces the first two
 * review rounds missed. Unaudited foundational reference-list `extends`
 * edges (`provenance.classification.method === "foundational_allowlist"`)
 * must not be read as a method development anywhere; audited collections
 * keep the pre-#715 display (`isFoundationalCite(e) && !audited`).
 *
 *  - novelty mode (`computeModeData` card colour AND `scoreForMode` sort)
 *  - PaperNeighborsPanel two-paper path step wording
 *  - conference graph canvas (on-canvas label + stroke), legend, relation list
 *  - catalog 系譜での位置 breakdown's own `&& !audited` guard
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemePositionSection } from "../../components/catalog/catalog-theme-position";
import { GraphCanvas } from "../../components/lineage/graph/graph-canvas";
import { Legend } from "../../components/lineage/graph/legend";
import { RelationAuditProvider } from "../../components/lineage/relation-audit";
import { RelationList } from "../../components/lineage/relation-list";
import { LineageTree, NOVELTY_FOUNDATIONAL_NOTE_JA } from "../../components/themes/LineageTree";
import { PaperNeighborsPanel } from "../../components/themes/PaperNeighborsPanel";
import {
  ARTIFACT_VERSION,
  type LineageArtifact as CoreLineageArtifact,
} from "../../lib/lineage/core";
import { FOUNDATIONAL_DASH } from "../../lib/lineage/edge-style";
import {
  FOUNDATIONAL_CITE_LABEL_JA,
  FOUNDATIONAL_CITE_LEGEND_JA,
} from "../../lib/lineage/foundational";
import type { GraphModel } from "../../lib/lineage/layout/view-model";
import { priorDerivative, shortestLineagePath } from "../../lib/lineage/paper-neighbors";
import type { ThemePosition } from "../../lib/lineage/theme-position";
import type { LineageEdge, LineageNode } from "../../lib/themes-quality";
import { computeModeData, layoutChronological } from "../../lib/themes-tree";
import kdFixture from "./fixtures/kd-main-path-r715.json";
import vitFixture from "./fixtures/vit-audited-r715.json";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
}));

afterEach(cleanup);

function prov(method: string): LineageEdge["provenance"] {
  return {
    producer: { name: "test", version: "1" },
    evidence: { source: "semantic_scholar", kind: "citation-metadata", sha256: "a".repeat(64) },
    classification: {
      method,
      provider: null,
      model: null,
      prompt_version: null,
      schema_version: "relation-classification-v1",
    },
  };
}

function e(src: string, dst: string, relation: string, method = "s2_context_rule"): LineageEdge {
  return {
    src,
    dst,
    relation,
    confidence: 0.7,
    rationale:
      method === "foundational_allowlist"
        ? `「${dst}」は分野の基礎文献「${src}」を引用しており、その系譜に連なるものとして拡張関係で残している。`
        : `${dst} cites ${src}.`,
    provenance: prov(method),
  } as LineageEdge;
}

const isFnd = (x: { relation: string; provenance?: unknown }) =>
  x.relation === "extends" &&
  (x.provenance as { classification?: { method?: string } } | undefined)?.classification?.method ===
    "foundational_allowlist";

type Fixture = { nodes: LineageNode[]; edges: LineageEdge[] };
const KD = kdFixture as unknown as Fixture;
const VIT = vitFixture as unknown as Fixture;

/** Same edges with the foundational marker replaced by a sentence method:
 * what an audited collection must look like (pre-#715 behaviour). */
function stripMarker(f: Fixture): Fixture {
  return {
    nodes: f.nodes,
    edges: f.edges.map((x) => (isFnd(x) ? { ...x, provenance: prov("s2_context_rule") } : x)),
  };
}

describe("novelty mode (computeModeData + sort) skips unaudited foundational cites", () => {
  const kdFndDst = [...new Set(KD.edges.filter(isFnd).map((x) => x.dst))];

  it("KD fixture has the 11 foundational cites this test relies on", () => {
    expect(KD.edges.filter(isFnd)).toHaveLength(11);
    expect(kdFndDst).toHaveLength(11);
  });

  it("unaudited KD: no foundational-cited paper is coloured 'incremental' by that cite", () => {
    const meta = computeModeData(KD.nodes, KD.edges, "novelty", false);
    const values = kdFndDst.map((id) => meta.get(id)?.kind === "novelty" && meta.get(id));
    const neutral = kdFndDst.filter(
      (id) => (meta.get(id) as { value?: string } | undefined)?.value === "neutral",
    );
    // 10 become neutral; the 11th had a contrasts edge balanced by the
    // foundational cite and now reads disrupt.
    expect(neutral).toHaveLength(10);
    for (const v of values) expect(v && v.value).not.toBe("incremental");
  });

  it("default (no audited argument) is the hedged, unaudited behaviour", () => {
    const a = computeModeData(KD.nodes, KD.edges, "novelty");
    const b = computeModeData(KD.nodes, KD.edges, "novelty", false);
    expect([...a.entries()]).toEqual([...b.entries()]);
  });

  it("audited ViT: identical to the pre-#715 colouring (foundational counted as extends)", () => {
    const audited = computeModeData(VIT.nodes, VIT.edges, "novelty", true);
    const legacy = computeModeData(VIT.nodes, stripMarker(VIT).edges, "novelty", true);
    expect([...audited.entries()]).toEqual([...legacy.entries()]);
    const vitFndDst = VIT.edges.filter(isFnd).map((x) => x.dst);
    // the plain-extends reading makes at least one of them incremental.
    expect(
      vitFndDst.some((id) => (audited.get(id) as { value: string }).value === "incremental"),
    ).toBe(true);
  });

  it("novelty SORT: an unaudited foundational cite does not move a paper toward 'incremental'", () => {
    const nodes = [
      { id: "h", is_focus: true, title: "H", year: 2015, citation_count: 9000 },
      { id: "a", is_focus: false, title: "A", year: 2016, citation_count: 10 },
      { id: "d", is_focus: false, title: "D", year: 2016, citation_count: 5 },
    ] as LineageNode[];
    // a: only a foundational cite. d: one contrasts + one sentence extends
    // (score 0). Unaudited a has no relation score (citation tie-break
    // ≈ -1e-5 < 0) → left of d; audited a scores incremental 1 > 0 → right.
    const edges = [
      e("h", "a", "extends", "foundational_allowlist"),
      e("h", "d", "contrasts"),
      e("h", "d", "extends"),
    ];
    const order = (audited: boolean) =>
      layoutChronological(nodes, edges, "novelty", { audited })
        .positioned.filter((p) => p.year === 2016)
        .sort((x, y) => x._x - y._x)
        .map((p) => p.id);
    expect(order(false)).toEqual(["a", "d"]);
    expect(order(true)).toEqual(["d", "a"]);
  });

  it("novelty SORT on KD: unaudited result equals the sort of KD without the foundational cites", () => {
    const withoutFnd = { nodes: KD.nodes, edges: KD.edges.filter((x) => !isFnd(x)) };
    const pos = (f: Fixture, audited: boolean) =>
      layoutChronological(f.nodes, f.edges, "novelty", { audited }).positioned.map((p) => [
        p.id,
        p._x,
        p._y,
      ]);
    expect(pos(KD, false)).toEqual(pos(withoutFnd, false));
    // audited keeps the pre-#715 sort.
    expect(pos(VIT, true)).toEqual(pos(stripMarker(VIT), true));
  });
});

describe("LineageTree novelty hint", () => {
  const ARTIFACT = {
    schema_version: ARTIFACT_VERSION,
    root: null,
    nodes: [
      { id: "h", is_focus: true, title: "H", year: 2015 },
      { id: "x", is_focus: false, title: "X", year: 2016 },
    ],
    edges: [e("h", "x", "extends", "foundational_allowlist")],
    clusters: [],
    meta: { generated_at: "2026-12-11T00:00:00Z" },
  } as never;
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("pp.theme.onboarded", "1");
  });
  const pickNovelty = (c: HTMLElement) => {
    const select = c.querySelector(
      'select[aria-describedby="theme-xaxis-hint"]',
    ) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "novelty" } });
  };

  it("unaudited: the novelty hint says foundational cites are not counted", () => {
    const { container } = render(<LineageTree artifact={ARTIFACT} slug="t" themeName="T" />);
    pickNovelty(container);
    const hint = container.querySelector("#theme-xaxis-hint")?.textContent ?? "";
    expect(hint).toContain(NOVELTY_FOUNDATIONAL_NOTE_JA);
  });

  it("audited: no note (foundational cites count as plain extends)", () => {
    const { container } = render(
      <RelationAuditProvider value={true}>
        <LineageTree artifact={ARTIFACT} slug="t" themeName="T" />
      </RelationAuditProvider>,
    );
    pickNovelty(container);
    const hint = container.querySelector("#theme-xaxis-hint")?.textContent ?? "";
    expect(hint).toContain("左端の色");
    expect(hint).not.toContain(NOVELTY_FOUNDATIONAL_NOTE_JA);
  });
});

describe("PaperNeighborsPanel path wording", () => {
  const N = [
    { id: "h", title: "H", year: 2015 },
    { id: "x", title: "X", year: 2016 },
    { id: "y", title: "Y", year: 2017 },
  ];
  const E = [e("h", "x", "extends", "foundational_allowlist"), e("x", "y", "extends")];
  const nodeById = new Map(N.map((n) => [n.id, n as LineageNode]));
  const base = {
    nodes: N as LineageNode[],
    nodeById,
    selectedId: "h",
    onSelectPaper: () => {},
    pathToId: "y",
    onPathTo: () => {},
    onShowEvidence: () => {},
    mainPathNodeIds: new Set<string>(),
  };
  const steps = (c: HTMLElement) =>
    [...c.querySelectorAll("[data-lineage-path-result] ol li div span:not([aria-hidden])")].map(
      (s) => s.textContent ?? "",
    );

  it("unaudited: a foundational step says 引用, not 基にした", () => {
    const path = shortestLineagePath(N, E, "h", "y", false);
    const { container } = render(
      <PaperNeighborsPanel {...base} neighbors={priorDerivative(N, E, "h")} path={path} />,
    );
    const s = steps(container);
    expect(s[0]).toBe(`次の論文がこの論文を引用: ${FOUNDATIONAL_CITE_LABEL_JA}`);
    expect(s[1]).toBe("次の論文がこの論文を基にした: 拡張（候補）");
  });

  it("unaudited backward step: この論文が次の論文を引用", () => {
    const path = shortestLineagePath(N, E, "y", "h", false);
    const { container } = render(
      <PaperNeighborsPanel
        {...base}
        selectedId="y"
        pathToId="h"
        neighbors={priorDerivative(N, E, "y")}
        path={path}
      />,
    );
    const s = steps(container);
    expect(s).toContain(`この論文が次の論文を引用: ${FOUNDATIONAL_CITE_LABEL_JA}`);
    expect(s.join("\n")).not.toContain(`基にした: ${FOUNDATIONAL_CITE_LABEL_JA}`);
  });

  it("audited: the foundational step keeps 基にした: 拡張", () => {
    const path = shortestLineagePath(N, E, "h", "y", true);
    const { container } = render(
      <RelationAuditProvider value={true}>
        <PaperNeighborsPanel {...base} neighbors={priorDerivative(N, E, "h", true)} path={path} />
      </RelationAuditProvider>,
    );
    expect(steps(container)[0]).toBe("次の論文がこの論文を基にした: 拡張");
  });
});

describe("conference graph canvas / legend / relation list (no data today; guarded)", () => {
  const nodes = [
    { id: "h", title: "Hinton 2015", year: 2015 },
    { id: "x", title: "X 2016", year: 2016 },
    { id: "y", title: "Y 2017", year: 2017 },
  ];
  const FND = e("h", "x", "extends", "foundational_allowlist");
  const SENT = e("h", "y", "extends");
  const graph = {
    focusId: "h",
    positioned: nodes.map((n, i) => ({ ...n, is_focus: i === 0, _x: i * 300, _y: 0, _h: 120 })),
    edges: [FND, SENT].map((edge, i) => ({
      edge,
      markerClass: "extends",
      label: "拡張",
      path: { d: `M0,0 L${i + 1},1`, labelX: 50 + i * 100, labelY: 50 },
      style: { opacity: "0.800", width: "2.00" },
    })),
    svgSize: { width: 900, height: 300 },
  } as unknown as GraphModel;

  const edgeGroups = (c: HTMLElement) => [...c.querySelectorAll("#edges > g")];

  it("unaudited: the foundational edge gets a hedged on-canvas label and a dashed thin stroke", () => {
    const { container } = render(
      <GraphCanvas graph={graph} onSelect={() => {}} registerCard={() => {}} />,
    );
    const [fnd, sent] = edgeGroups(container);
    expect(fnd?.hasAttribute("data-foundational-cite")).toBe(true);
    const stroke = fnd?.querySelector("path");
    expect(stroke?.getAttribute("stroke-dasharray")).toBe(FOUNDATIONAL_DASH);
    expect(Number(stroke?.getAttribute("stroke-width"))).toBeLessThan(2);
    // on-canvas text is not the plain relation label
    expect(fnd?.querySelector("text")?.textContent).not.toBe("拡張");
    expect(fnd?.querySelector("text")?.textContent).toBe("引用");
    expect(fnd?.querySelector("[aria-label]")?.getAttribute("aria-label")).toContain(
      FOUNDATIONAL_CITE_LABEL_JA,
    );
    // the sentence extends is unchanged
    expect(sent?.hasAttribute("data-foundational-cite")).toBe(false);
    expect(sent?.querySelector("path")?.getAttribute("stroke-dasharray")).toBeNull();
    expect(sent?.querySelector("text")?.textContent).toBe("拡張");
  });

  it("audited: no hedge on the canvas", () => {
    const { container } = render(
      <RelationAuditProvider value={true}>
        <GraphCanvas graph={graph} onSelect={() => {}} registerCard={() => {}} />
      </RelationAuditProvider>,
    );
    for (const g of edgeGroups(container)) {
      expect(g.hasAttribute("data-foundational-cite")).toBe(false);
      expect(g.querySelector("text")?.textContent).toBe("拡張");
      expect(g.querySelector("path")?.getAttribute("stroke-dasharray")).toBeNull();
    }
  });

  it("legend: a foundational row only when the graph has such edges and is unaudited", () => {
    const { rerender } = render(<Legend hasFoundational={true} />);
    expect(screen.getByText(FOUNDATIONAL_CITE_LEGEND_JA, { exact: false })).toBeTruthy();
    rerender(<Legend hasFoundational={false} />);
    expect(screen.queryByText(FOUNDATIONAL_CITE_LEGEND_JA, { exact: false })).toBeNull();
    rerender(
      <RelationAuditProvider value={true}>
        <Legend hasFoundational={true} />
      </RelationAuditProvider>,
    );
    expect(screen.queryByText(FOUNDATIONAL_CITE_LEGEND_JA, { exact: false })).toBeNull();
  });

  it("relation list: the foundational badge is hedged (muted, dashed), not the solid extends colour", () => {
    const artifact = {
      schema_version: ARTIFACT_VERSION,
      root: null,
      nodes,
      edges: [FND, SENT],
      clusters: [],
      meta: {},
    } as unknown as CoreLineageArtifact;
    render(
      <RelationList
        artifact={artifact}
        visibleRelations={new Set(["extends"] as never)}
        onToggleRelation={() => {}}
      />,
    );
    const badge = screen.getByText(FOUNDATIONAL_CITE_LABEL_JA);
    expect(badge.getAttribute("data-foundational-cite")).not.toBeNull();
    expect(badge.className).not.toContain("bg-[var(--rel-extends)]");
    expect(badge.className).toContain("border-dashed");
    const plain = screen.getByText("拡張（候補）", { selector: "li span" });
    expect(plain.className).toContain("bg-[var(--rel-extends)]");
  });
});

describe("catalog 系譜での位置: the component's own `&& !audited` guard", () => {
  const pos = (tier: string): ThemePosition => ({
    slug: "kd",
    theme: "KD",
    tier,
    nodeId: "h",
    title: "H",
    year: 2015,
    derivedBy: { extends: 1 },
    buildsOn: {},
    derivativeCount: 3,
    priorCount: 0,
    strongDerivativeCount: 1,
    // a hand-built position: the guard must hold even if a caller passes a
    // non-zero foundational count for an audited theme.
    foundationalDerivedCount: 2,
    foundationalPriorCount: 0,
    onMainPath: false,
  });

  it("unaudited: hedged label with its count", () => {
    const { container } = render(<ThemePositionSection positions={[pos("unaudited")]} />);
    expect(container.textContent).toContain(`${FOUNDATIONAL_CITE_LABEL_JA} 2`);
  });

  it("audited: never shows the hedged label", () => {
    const { container } = render(<ThemePositionSection positions={[pos("audited")]} />);
    expect(container.textContent).not.toContain(FOUNDATIONAL_CITE_LABEL_JA);
    expect(container.textContent).toContain("拡張 1");
  });
});
