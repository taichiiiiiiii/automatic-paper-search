// @vitest-environment jsdom
/**
 * #715 (PR #716, Opus review revision): foundational/reference-list-derived
 * `extends` edges (`provenance.classification.method === "foundational_allowlist"`)
 * are shown as 「基礎文献として引用（手法の発展かは未確認）」 with a hedged
 * (thinner, fainter, short-dashed) line, and are NOT counted among 強い関係 in
 * UI counts/summaries — but ONLY for UNAUDITED collections. An audited tier
 * already means a human judged every strong edge correct, so audited
 * collections keep the pre-#715 display (plain 拡張, 人が確認済み note; the
 * 判定方法 field still shows 基礎文献リスト). The main path weights a
 * foundational cite at the successor level (2.5), which keeps KD's
 * Hinton → A Gift from KD → Born Again → … spine. Display-only: the published
 * data keeps `extends`.
 */
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemePositionSection } from "../../components/catalog/catalog-theme-position";
import { PublicationNotice } from "../../components/lineage/publication-badge";
import { RelationAuditProvider } from "../../components/lineage/relation-audit";
import { RelationList } from "../../components/lineage/relation-list";
import { EdgeEvidencePanel, EdgeRelationList } from "../../components/themes/EdgeEvidence";
import { LineageTree } from "../../components/themes/LineageTree";
import { PaperNeighborsPanel } from "../../components/themes/PaperNeighborsPanel";
import { ReadingGuide } from "../../components/themes/ReadingGuide";
import { ThemesClient } from "../../components/themes/ThemesClient";
import { ThemeTimeline } from "../../components/themes/ThemeTimeline";
import * as dataThemes from "../../lib/data-themes";
import { themeEdgesToCsv } from "../../lib/export-formats";
import {
  ARTIFACT_VERSION,
  type LineageArtifact as CoreLineageArtifact,
  QUALITY_VERSION,
  type QualityRow,
} from "../../lib/lineage/core";
import {
  edgeDash,
  edgeStyle,
  FOUNDATIONAL_DASH,
  NOT_DOWNWARD_DASH,
} from "../../lib/lineage/edge-style";
import { lineageFeedbackIssueUrl } from "../../lib/lineage/feedback";
import {
  countStrongRelations,
  edgeRelationLabelJa,
  FOUNDATIONAL_CITE_LABEL_JA,
  FOUNDATIONAL_CITE_NOTE_JA,
  foundationalRationaleOverride,
  isFoundationalCite,
} from "../../lib/lineage/foundational";
import { computeMainPath, FOUNDATIONAL_MAIN_PATH_WEIGHT } from "../../lib/lineage/main-path";
import { priorDerivative, shortestLineagePath } from "../../lib/lineage/paper-neighbors";
import { buildThemePositionIndex, lookupThemePositions } from "../../lib/lineage/theme-position";
import * as themesFeed from "../../lib/themes-feed";
import type { LineageArtifact, LineageEdge, LineageNode } from "../../lib/themes-quality";
import diffusionFixture from "./fixtures/diffusion-models-main-path-r715.json";
import kdExpected from "./fixtures/kd-main-path-r715.expected.json";
import kdFixture from "./fixtures/kd-main-path-r715.json";
import ssmFixture from "./fixtures/state-space-models-main-path-r715.json";
import vitFixture from "./fixtures/vit-audited-r715.json";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
}));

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

function e(
  src: string,
  dst: string,
  relation: string,
  method = "s2_context_rule",
  confidence = 0.8,
): LineageEdge {
  return {
    src,
    dst,
    relation,
    confidence,
    rationale:
      method === "foundational_allowlist"
        ? `「${dst}」は分野の基礎文献「${src}」を引用しており、その系譜に連なるものとして拡張関係で残している（基礎文献リストに基づく規則）。`
        : `${dst} cites ${src}. 引用文: "We build on ${src}."`,
    provenance: prov(method),
  } as LineageEdge;
}

const FOUNDATIONAL = e("h", "x", "extends", "foundational_allowlist", 0.65);
const SENTENCE_EXTENDS = e("h", "y", "extends", "s2_context_rule", 0.8);

const NODES = new Map<string, LineageNode>([
  ["h", { id: "h", is_focus: true, title: "Hinton 2015", year: 2015 }],
  ["x", { id: "x", is_focus: false, title: "X 2016", year: 2016 }],
  ["y", { id: "y", is_focus: false, title: "Y 2017", year: 2017 }],
] as [string, LineageNode][]);

const OVERRIDE_HX =
  "「X 2016」は分野の基礎文献「Hinton 2015」を引用しています（参考文献リストで確認）。手法を発展させたかは確かめていません。";

afterEach(cleanup);

describe("isFoundationalCite / labels (#715)", () => {
  it("marks only extends edges whose classification method is foundational_allowlist", () => {
    expect(isFoundationalCite(FOUNDATIONAL)).toBe(true);
    expect(isFoundationalCite(SENTENCE_EXTENDS)).toBe(false);
    expect(isFoundationalCite(e("h", "x", "baseline_only", "foundational_allowlist"))).toBe(false);
    expect(isFoundationalCite(e("h", "x", "contrasts", "foundational_allowlist"))).toBe(false);
    expect(isFoundationalCite({ relation: "extends" })).toBe(false);
    expect(isFoundationalCite({ relation: "extends", provenance: null })).toBe(false);
  });

  it("the label is the approved plain Japanese wording, with no internal terms", () => {
    expect(FOUNDATIONAL_CITE_LABEL_JA).toBe("基礎文献として引用（手法の発展かは未確認）");
    for (const text of [FOUNDATIONAL_CITE_LABEL_JA, FOUNDATIONAL_CITE_NOTE_JA]) {
      expect(text).not.toMatch(/allowlist|provenance|method|rule|ルール|許可リスト/i);
    }
    expect(FOUNDATIONAL_CITE_NOTE_JA.length).toBeGreaterThan(10);
  });

  it("edgeRelationLabelJa: hedge only when UNAUDITED; audited keeps plain 拡張", () => {
    expect(edgeRelationLabelJa(FOUNDATIONAL, false)).toBe(FOUNDATIONAL_CITE_LABEL_JA);
    // audited exemption: a human judged every strong edge correct.
    expect(edgeRelationLabelJa(FOUNDATIONAL, true)).toBe("拡張");
    expect(edgeRelationLabelJa(SENTENCE_EXTENDS, false)).toBe("拡張（候補）");
    expect(edgeRelationLabelJa(SENTENCE_EXTENDS, true)).toBe("拡張");
    expect(edgeRelationLabelJa(e("h", "x", "baseline_only"), false)).toBe("参照（背景）");
  });

  it("foundationalRationaleOverride: plain reference-list wording, citing=dst / cited=src", () => {
    expect(foundationalRationaleOverride(FOUNDATIONAL, false, "X 2016", "Hinton 2015")).toBe(
      OVERRIDE_HX,
    );
    // audited → no override (the human-confirmed rationale stands)
    expect(foundationalRationaleOverride(FOUNDATIONAL, true, "X 2016", "Hinton 2015")).toBeNull();
    // non-foundational → no override
    expect(
      foundationalRationaleOverride(SENTENCE_EXTENDS, false, "Y 2017", "Hinton 2015"),
    ).toBeNull();
  });

  it("countStrongRelations excludes foundational only when UNAUDITED", () => {
    const edges = [
      FOUNDATIONAL,
      SENTENCE_EXTENDS,
      e("h", "x", "contrasts"),
      e("h", "x", "supersedes", "title_version"),
      e("h", "x", "baseline_only", "api_citation"),
      e("h", "x", "ablation"),
    ];
    expect(countStrongRelations(edges, false)).toBe(3);
    // audited: the foundational extends counts like any extends (4).
    expect(countStrongRelations(edges, true)).toBe(4);
    expect(countStrongRelations([FOUNDATIONAL], false)).toBe(0);
    expect(countStrongRelations([FOUNDATIONAL], true)).toBe(1);
    expect(countStrongRelations([])).toBe(0);
  });
});

describe("hedged edge style (#715)", () => {
  const base = {
    confidence: 0.65,
    influential: false,
    selected: false,
    onMain: false,
    onPath: false,
    showMainPath: false,
    focusId: null,
    src: "h",
    dst: "x",
  };

  it("draws a foundational extends thinner and fainter than a sentence extends", () => {
    const strong = edgeStyle({ ...base, relation: "extends" });
    const hedged = edgeStyle({ ...base, relation: "extends", foundational: true });
    expect(hedged.width).toBeLessThan(strong.width);
    expect(hedged.opacity).toBeLessThan(strong.opacity);
    expect(hedged.opacity).toBeLessThan(0.9);
    // slightly less faint than the first draft (0.5) so the dash reads, but
    // still clearly below a confirmed extends (0.9).
    expect(hedged.opacity).toBeGreaterThanOrEqual(0.55);
  });

  it("keeps a selected foundational edge visible", () => {
    const sel = edgeStyle({ ...base, relation: "extends", foundational: true, selected: true });
    expect(sel.opacity).toBe(1);
    expect(sel.width).toBeGreaterThanOrEqual(4);
  });

  it("fades foundational edges of other papers when one paper is focused", () => {
    const other = edgeStyle({ ...base, relation: "extends", foundational: true, focusId: "z" });
    expect(other.opacity).toBeLessThan(0.2);
  });

  it("uses a short dash, alternated with the not-downward dash when both apply", () => {
    expect(FOUNDATIONAL_DASH).not.toBe(NOT_DOWNWARD_DASH);
    expect(edgeDash(null, false, true)).toBe(FOUNDATIONAL_DASH);
    expect(edgeDash(null, true, true)).toBe(`${FOUNDATIONAL_DASH} ${NOT_DOWNWARD_DASH}`);
    expect(edgeDash(null, false)).toBeUndefined();
    expect(edgeDash(null, true)).toBe(NOT_DOWNWARD_DASH);
  });
});

describe("main path weight 2.5 (#715)", () => {
  it("weights a foundational cite at the successor level (2.5)", () => {
    expect(FOUNDATIONAL_MAIN_PATH_WEIGHT).toBe(2.5);
  });

  // r(2015) → m(2016) → s(2017) vs r → a(2016) → s. All SPC equal.
  // foundational r→m (conf .65) at 2.5 → 1.625; sentence r→a (conf .5) at 3 → 1.5.
  const N = [
    { id: "r", year: 2015 },
    { id: "m", year: 2016 },
    { id: "a", year: 2016 },
    { id: "s", year: 2017 },
  ];
  const mk = (fConf: number, sConf: number) => [
    e("r", "m", "extends", "foundational_allowlist", fConf),
    e("m", "s", "baseline_only", "api_citation", 0.5),
    e("r", "a", "extends", "s2_context_rule", sConf),
    e("a", "s", "baseline_only", "api_citation", 0.5),
  ];

  it("a foundational cite (2.5) beats a lower-confidence sentence branch", () => {
    const r = computeMainPath(N, mk(0.65, 0.5));
    expect(r.edges.map((x) => `${x.src}>${x.dst}`)).toEqual(["r>m", "m>s"]);
  });

  it("a higher-confidence sentence extends (3) still beats a foundational cite (2.5)", () => {
    const r = computeMainPath(N, mk(0.5, 0.6));
    expect(r.edges.map((x) => `${x.src}>${x.dst}`)).toEqual(["r>a", "a>s"]);
  });

  it("KD real data: the main path is the Hinton → A Gift from KD → Born Again → … spine", () => {
    const r = computeMainPath(kdFixture.nodes, kdFixture.edges);
    const title = new Map(kdFixture.nodes.map((n) => [n.id, n.title]));
    expect(r.nodeIds.map((id) => title.get(id))).toEqual(kdExpected);
    // the first hop is the foundational Hinton → A Gift from KD edge.
    expect(r.edges[0]?.provenance?.classification?.method).toBe("foundational_allowlist");
  });

  it.each([
    ["diffusion-models", diffusionFixture],
    ["state-space-models", ssmFixture],
    ["vision-transformer", vitFixture],
  ])(
    "%s: the 2.5 weight leaves the main path unchanged (== pre-PR extends weight)",
    (_slug, fix) => {
      const withProv = computeMainPath(fix.nodes, fix.edges);
      // stripping the foundational marker makes those edges plain extends (3),
      // i.e. the pre-#715 weight; the path must be identical.
      const stripped = fix.edges.map((ed) => ({ ...ed, provenance: null }));
      const without = computeMainPath(fix.nodes, stripped);
      expect(withProv.nodeIds).toEqual(without.nodeIds);
    },
  );
});

describe("paper neighbors / path (#715)", () => {
  const N = [
    { id: "h", title: "H", year: 2015 },
    { id: "x", title: "X", year: 2016 },
    { id: "y", title: "Y", year: 2017 },
    { id: "z", title: "Z", year: 2018 },
  ];
  const E = [
    e("h", "x", "extends", "foundational_allowlist", 0.65),
    e("x", "y", "extends", "s2_context_rule", 0.8),
    e("h", "z", "baseline_only", "api_citation", 0.5),
  ];

  it("unaudited: a direct foundational cite is its own kind, not a strong relation", () => {
    const r = priorDerivative(N, E, "x", false);
    expect(r.prior.find((i) => i.id === "h")?.kind).toBe("foundational");
    expect(r.prior.map((i) => i.kind)).not.toContain("strong");
  });

  it("unaudited: foundational edges are not traversed for indirect strong chains", () => {
    expect(priorDerivative(N, E, "y", false).prior.map((i) => i.id)).toEqual(["x"]);
  });

  it("unaudited: path strongCount excludes foundational steps; they cost like references", () => {
    const p = shortestLineagePath(N, E, "h", "y", false);
    expect(p?.nodeIds).toEqual(["h", "x", "y"]);
    expect(p?.strongCount).toBe(1);
    expect(p?.cost).toBe(3); // foundational 2 + strong 1
  });

  it("audited: a foundational cite is strong (kind, traversal, path cost/count)", () => {
    const r = priorDerivative(N, E, "x", true);
    expect(r.prior.find((i) => i.id === "h")?.kind).toBe("strong");
    // indirect chain now runs through the foundational edge.
    expect(priorDerivative(N, E, "y", true).prior.map((i) => i.id)).toEqual(["x", "h"]);
    const p = shortestLineagePath(N, E, "h", "y", true);
    expect(p?.strongCount).toBe(2);
    expect(p?.cost).toBe(2);
  });

  it("a sentence-only path is unchanged", () => {
    const E2 = [e("h", "x", "extends", "s2_context_rule", 0.65), e("x", "y", "extends")];
    const p = shortestLineagePath(N, E2, "h", "y");
    expect(p?.strongCount).toBe(2);
    expect(p?.cost).toBe(2);
  });
});

describe("evidence panel / relation lists (#715)", () => {
  it("unaudited: foundational heading, note and the overridden rationale", () => {
    render(<EdgeEvidencePanel edge={FOUNDATIONAL} nodeById={NODES} onClose={() => {}} />);
    const panel = screen.getByTestId("edge-evidence-panel");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      `関係の根拠: ${FOUNDATIONAL_CITE_LABEL_JA}`,
    );
    expect(panel.querySelector("[data-relation-note]")?.getAttribute("data-relation-note")).toBe(
      "foundational",
    );
    expect(panel.textContent).toContain(FOUNDATIONAL_CITE_NOTE_JA);
    expect(panel.textContent).toContain(OVERRIDE_HX);
    expect(panel.textContent).not.toContain("拡張関係で残している");
    expect(panel.textContent).not.toContain("候補");
    // the 判定方法 field still names the pipeline rule.
    expect(
      panel.querySelector("[data-evidence-method]")?.getAttribute("data-evidence-method"),
    ).toBe("foundational_allowlist");
  });

  it("audited: plain 拡張 heading + 人が確認済み note (pre-#715 display), method unchanged", () => {
    render(
      <RelationAuditProvider value={true}>
        <EdgeEvidencePanel edge={FOUNDATIONAL} nodeById={NODES} onClose={() => {}} />
      </RelationAuditProvider>,
    );
    const panel = screen.getByTestId("edge-evidence-panel");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("関係の根拠: 拡張");
    expect(panel.querySelector("[data-relation-note]")?.getAttribute("data-relation-note")).toBe(
      "audited",
    );
    expect(panel.textContent).toContain("人が確認済み");
    expect(panel.textContent).not.toContain(FOUNDATIONAL_CITE_LABEL_JA);
    expect(panel.textContent).not.toContain(OVERRIDE_HX);
    expect(
      panel.querySelector("[data-evidence-method]")?.getAttribute("data-evidence-method"),
    ).toBe("foundational_allowlist");
  });

  it("a sentence extends keeps the candidate/audited wording", () => {
    render(<EdgeEvidencePanel edge={SENTENCE_EXTENDS} nodeById={NODES} onClose={() => {}} />);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toContain("候補");
  });

  it("theme relation list badge shows the foundational label + overridden summary", () => {
    render(
      <EdgeRelationList
        edges={[FOUNDATIONAL, SENTENCE_EXTENDS]}
        nodeById={NODES}
        selectedKey={null}
        onSelect={() => {}}
      />,
    );
    const list = screen.getByTestId("edge-relation-list");
    expect(list.textContent).toContain(FOUNDATIONAL_CITE_LABEL_JA);
    expect(list.textContent).toContain("拡張（候補）");
    expect(list.textContent).toContain(OVERRIDE_HX);
  });

  it("audited theme relation list keeps plain 拡張 for the foundational edge", () => {
    render(
      <RelationAuditProvider value={true}>
        <EdgeRelationList
          edges={[FOUNDATIONAL]}
          nodeById={NODES}
          selectedKey={null}
          onSelect={() => {}}
        />
      </RelationAuditProvider>,
    );
    const list = screen.getByTestId("edge-relation-list");
    expect(list.textContent).toContain("拡張");
    expect(list.textContent).not.toContain(FOUNDATIONAL_CITE_LABEL_JA);
  });

  it("conference relation list badge shows the foundational label", () => {
    const artifact = {
      schema_version: ARTIFACT_VERSION,
      root: null,
      nodes: [...NODES.values()],
      edges: [FOUNDATIONAL],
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
    expect(screen.getByText(FOUNDATIONAL_CITE_LABEL_JA)).toBeTruthy();
  });
});

describe("reading guide legend (#715)", () => {
  it("shows the foundational legend row only when the theme has such edges", () => {
    const { container, rerender } = render(
      <ReadingGuide
        open={true}
        onToggle={() => {}}
        mainPathCount={0}
        hasCodeLinks={false}
        hasFoundational={true}
      />,
    );
    const row = container.querySelector("[data-foundational-legend]");
    expect(row?.textContent).toContain(FOUNDATIONAL_CITE_LABEL_JA);
    expect(row?.textContent).toContain("破線");
    rerender(
      <ReadingGuide
        open={true}
        onToggle={() => {}}
        mainPathCount={0}
        hasCodeLinks={false}
        hasFoundational={false}
      />,
    );
    expect(container.querySelector("[data-foundational-legend]")).toBeNull();
  });

  it("the swatch uses a butt cap so the short dash is visible", () => {
    const { container } = render(
      <ReadingGuide
        open={true}
        onToggle={() => {}}
        mainPathCount={0}
        hasCodeLinks={false}
        hasFoundational={true}
      />,
    );
    const line = container.querySelector("[data-foundational-legend] svg line");
    expect(line?.getAttribute("stroke-linecap")).toBe("butt");
    expect(line?.getAttribute("stroke-dasharray")).toBe(FOUNDATIONAL_DASH);
  });
});

describe("LineageTree drawing (#715)", () => {
  const ARTIFACT: LineageArtifact = {
    schema_version: ARTIFACT_VERSION,
    root: null,
    nodes: [...NODES.values()],
    edges: [FOUNDATIONAL, SENTENCE_EXTENDS],
    clusters: [],
    meta: { generated_at: "2026-12-11T00:00:00Z" },
  };

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("pp.theme.onboarded", "1");
  });
  afterEach(() => localStorage.clear());

  it("draws the foundational edge dashed (butt cap), labels it in aria + tooltip + guide", () => {
    const { container } = render(<LineageTree artifact={ARTIFACT} slug="t" themeName="Test" />);
    const groups = [...container.querySelectorAll("g[data-foundational-cite]")];
    expect(groups).toHaveLength(1);
    const g = groups[0] as Element;
    const visible = g.querySelector("line:not([role])");
    expect(visible?.getAttribute("stroke-dasharray")).toBe(FOUNDATIONAL_DASH);
    expect(visible?.getAttribute("stroke-linecap")).toBe("butt");
    const hit = g.querySelector('line[role="button"]');
    expect(hit?.getAttribute("aria-label")).toContain(FOUNDATIONAL_CITE_LABEL_JA);
    expect(hit?.getAttribute("aria-label")).toContain(OVERRIDE_HX);
    expect(hit?.getAttribute("aria-label")).not.toContain("拡張（候補）");
    expect(container.querySelector("[data-foundational-legend]")).not.toBeNull();
  });

  it("the extends filter chip carries the foundational sub-count when unaudited", () => {
    const { container } = render(<LineageTree artifact={ARTIFACT} slug="t" themeName="Test" />);
    const chip = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("うち基礎文献として引用"),
    );
    expect(chip).toBeTruthy();
    expect(chip?.textContent).toContain("拡張（候補）");
    expect(chip?.textContent).toContain("うち基礎文献として引用 1");
    expect(chip?.getAttribute("title")).toContain("うち基礎文献として引用 1");
  });

  it("audited: no hedge, plain 拡張 aria, no chip sub-count, no legend row", () => {
    const { container } = render(
      <RelationAuditProvider value={true}>
        <LineageTree artifact={ARTIFACT} slug="t" themeName="Test" />
      </RelationAuditProvider>,
    );
    expect(container.querySelectorAll("g[data-foundational-cite]")).toHaveLength(0);
    expect(container.querySelector("[data-foundational-legend]")).toBeNull();
    const hits = [...container.querySelectorAll('line[role="button"]')];
    expect(hits.some((l) => l.getAttribute("aria-label")?.includes("拡張"))).toBe(true);
    expect(
      hits.some((l) => l.getAttribute("aria-label")?.includes(FOUNDATIONAL_CITE_LABEL_JA)),
    ).toBe(false);
    expect(
      [...container.querySelectorAll("button")].some((b) =>
        b.textContent?.includes("うち基礎文献として引用"),
      ),
    ).toBe(false);
  });
});

describe("ThemeTimeline (#715 defect: edge-aware label + hedged stroke)", () => {
  const TL_NODES: LineageNode[] = [
    { id: "h", is_focus: true, title: "Hinton 2015", year: 2015, citation_count: 20000 },
    { id: "x", is_focus: false, title: "X 2016", year: 2016, citation_count: 500 },
    { id: "y", is_focus: false, title: "Y 2017", year: 2017, citation_count: 300 },
  ];
  const props = {
    nodes: TL_NODES,
    edges: [FOUNDATIONAL, SENTENCE_EXTENDS],
    selectedId: null,
    onSelectPaper: () => {},
    mainPathKeys: null,
    mainPathNodeIds: null,
    pathKeys: new Set<string>(),
    pathNodeIds: new Set<string>(),
    matchSet: null,
  };

  it("unaudited: the foundational line uses the edge-aware label, override rationale and a hedged dash", () => {
    const { container } = render(<ThemeTimeline {...props} />);
    const fnd = container.querySelector("line[data-foundational-cite]");
    expect(fnd).toBeTruthy();
    expect(fnd?.getAttribute("stroke-dasharray")).toBe(FOUNDATIONAL_DASH);
    expect(fnd?.getAttribute("stroke-linecap")).toBe("butt");
    const title = fnd?.querySelector("title")?.textContent ?? "";
    expect(title).toContain(FOUNDATIONAL_CITE_LABEL_JA);
    expect(title).toContain(OVERRIDE_HX);
    expect(title).not.toContain("拡張（候補）");
    // the sentence extends keeps a solid line and the candidate label.
    const solid = [...container.querySelectorAll("line:not([data-foundational-cite])")].find((l) =>
      l.querySelector("title")?.textContent?.includes("拡張（候補）"),
    );
    expect(solid?.getAttribute("stroke-dasharray")).toBeNull();
  });

  it("audited: plain 拡張 title, no hedged dash", () => {
    const { container } = render(
      <RelationAuditProvider value={true}>
        <ThemeTimeline {...props} />
      </RelationAuditProvider>,
    );
    expect(container.querySelectorAll("line[data-foundational-cite]")).toHaveLength(0);
    const titles = [...container.querySelectorAll("line title")].map((t) => t.textContent ?? "");
    expect(titles.some((t) => t.startsWith("拡張:"))).toBe(true);
    expect(titles.some((t) => t.includes(FOUNDATIONAL_CITE_LABEL_JA))).toBe(false);
  });
});

describe("PaperNeighborsPanel path summary (#715)", () => {
  const N = [
    { id: "h", title: "H", year: 2015 },
    { id: "x", title: "X", year: 2016 },
    { id: "y", title: "Y", year: 2017 },
  ];
  const E = [
    e("h", "x", "extends", "foundational_allowlist", 0.65),
    e("x", "y", "extends", "s2_context_rule", 0.8),
  ];
  const nodeById = new Map(N.map((n) => [n.id, n as LineageNode]));
  const base = {
    nodes: N as LineageNode[],
    nodeById,
    selectedId: "h",
    onSelectPaper: () => {},
    neighbors: priorDerivative(N, E, "h"),
    pathToId: "y",
    onPathTo: () => {},
    onShowEvidence: () => {},
    mainPathNodeIds: new Set<string>(),
  };

  it("unaudited: the summary lists 基礎文献として引用 Z 本 separately", () => {
    const path = shortestLineagePath(N, E, "h", "y", false);
    const { container } = render(<PaperNeighborsPanel {...base} path={path} />);
    const summary = container.querySelector("[data-lineage-path-result] p");
    expect(summary?.textContent).toContain("強い関係 1 本");
    expect(summary?.textContent).toContain("基礎文献として引用 1 本");
    expect(summary?.textContent).toContain("参照（背景）0 本");
  });

  it("audited: the foundational step counts as 強い関係, no separate sub-count", () => {
    const path = shortestLineagePath(N, E, "h", "y", true);
    const { container } = render(
      <RelationAuditProvider value={true}>
        <PaperNeighborsPanel {...base} neighbors={priorDerivative(N, E, "h", true)} path={path} />
      </RelationAuditProvider>,
    );
    const summary = container.querySelector("[data-lineage-path-result] p");
    expect(summary?.textContent).toContain("強い関係 2 本");
    expect(summary?.textContent).not.toContain("基礎文献として引用");
  });
});

describe("catalog 系譜での位置 (#715 latent over-claim)", () => {
  const nodes = [
    { id: "h", title: "Hinton 2015", year: 2015, arxiv_id: "1503.02531" },
    { id: "x", title: "X 2016", year: 2016 },
    { id: "y", title: "Y 2017", year: 2017 },
  ];
  const edges = [
    e("h", "x", "extends", "foundational_allowlist", 0.65),
    e("h", "y", "extends", "s2_context_rule", 0.8),
  ];
  function positionsFor(tier: string) {
    const index = buildThemePositionIndex([
      { slug: "kd", theme: "Knowledge Distillation", tier, artifact: { nodes, edges } },
    ]);
    return lookupThemePositions(index, { arxiv_id: "1503.02531" });
  }

  it("unaudited: foundational cites get their own label, not 拡張（候補）, and are not strong", () => {
    const [pos] = positionsFor("unaudited");
    expect(pos?.foundationalDerivedCount).toBe(1);
    expect(pos?.derivedBy.extends).toBe(1); // only the sentence extends
    expect(pos?.strongDerivativeCount).toBe(1); // foundational excluded
    expect(pos?.derivativeCount).toBe(2); // both papers still cite it
    const { container } = render(<ThemePositionSection positions={[pos!]} />);
    const text = container.querySelector("[data-theme-position]")?.textContent ?? "";
    expect(text).toContain(FOUNDATIONAL_CITE_LABEL_JA);
    expect(text).toContain("拡張（候補） 1");
    expect(text).not.toContain("拡張（候補） 2");
  });

  it("audited: plain 拡張, foundational counted as strong, no hedge label", () => {
    const [pos] = positionsFor("audited");
    expect(pos?.foundationalDerivedCount).toBe(0);
    expect(pos?.derivedBy.extends).toBe(2);
    expect(pos?.strongDerivativeCount).toBe(2);
    const { container } = render(<ThemePositionSection positions={[pos!]} />);
    const text = container.querySelector("[data-theme-position]")?.textContent ?? "";
    expect(text).toContain("拡張 2");
    expect(text).not.toContain(FOUNDATIONAL_CITE_LABEL_JA);
    expect(text).not.toContain("（候補）");
  });
});

describe("ThemesClient / PublicationNotice strongRelationCount wiring (#715)", () => {
  it("PublicationNotice: the few-relations note depends on the audited-aware count", () => {
    const edges = [FOUNDATIONAL, e("h", "x", "contrasts")];
    // unaudited: foundational excluded → 1 strong → note shown.
    const { container, rerender } = render(
      <PublicationNotice
        tier="unaudited"
        strongRelationCount={countStrongRelations(edges, false)}
      />,
    );
    expect(container.querySelector("[data-few-relations]")?.textContent).toContain("1 件だけ");
    // audited: the few-relations note never shows (the tier is human-checked),
    // and the foundational extends is counted as strong (2).
    rerender(
      <PublicationNotice tier="audited" strongRelationCount={countStrongRelations(edges, true)} />,
    );
    expect(container.querySelector("[data-few-relations]")).toBeNull();
  });

  function qualityRow(slug: string, tier: "audited" | "unaudited"): QualityRow {
    const golden = tier === "audited" ? "passed" : "unknown";
    return {
      collection_id: `theme:${slug}`,
      kind: "theme",
      slug,
      label: "Knowledge Distillation",
      path: `themes/${slug}/lineage.json`,
      availability: "ready",
      audit_status: tier === "audited" ? "passed" : "unknown",
      freshness: "fresh",
      generated_at: "2026-12-11T00:00:00Z",
      snapshot_date: null,
      node_count: 3,
      edge_count: 2,
      artifact_schema_version: ARTIFACT_VERSION,
      input_sha256: "b".repeat(64),
      audit: {
        fixture_sha256: "9".repeat(64),
        evaluated_at: "2026-12-11T00:00:00Z",
        actor: "ci:audit-v1",
        checks: [
          {
            name: "artifact_contract_v1",
            status: "passed",
            observed: 0,
            expected: 0,
            evidence: [],
          },
          {
            name: "golden_fixture",
            status: golden,
            observed: "fixture-sha",
            expected: "matching frozen fixture",
            evidence: [],
          },
        ],
      },
    } as QualityRow;
  }

  const ARTIFACT: LineageArtifact = {
    schema_version: ARTIFACT_VERSION,
    root: null,
    nodes: [...NODES.values()],
    // two foundational extends only → unaudited strong count 0, audited 2.
    edges: [FOUNDATIONAL, e("h", "y", "extends", "foundational_allowlist", 0.65)],
    clusters: [],
    meta: { generated_at: "2026-12-11T00:00:00Z" },
  };

  function mockData(tier: "audited" | "unaudited") {
    vi.spyOn(dataThemes, "fetchThemesManifest").mockResolvedValue({
      status: "ok",
      data: [
        { slug: "kd", theme: "Knowledge Distillation", paper_count: 3, year_range: [2015, 2017] },
      ],
    });
    vi.spyOn(dataThemes, "fetchThemeQualityRollup").mockResolvedValue({});
    vi.spyOn(dataThemes, "fetchLineageQualityManifest").mockResolvedValue({
      schema_version: QUALITY_VERSION,
      as_of: "2026-12-11T00:00:00Z",
      audit_version: "audit-v1",
      collections: [qualityRow("kd", tier)],
    });
    vi.spyOn(dataThemes, "fetchThemeArtifact").mockResolvedValue(ARTIFACT);
    vi.spyOn(dataThemes, "fetchThemeApiState").mockResolvedValue({
      accepting: false,
      paused: true,
      freshOn: false,
    });
    vi.spyOn(themesFeed, "fetchThemeNewPapers").mockResolvedValue({
      window: { from: "2026-11-01", to: "2026-12-11" },
      minLineageCites: 2,
      items: [],
    } as never);
    vi.spyOn(themesFeed, "fetchThemeCodeLinks").mockResolvedValue({} as never);
  }

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("pp.theme.onboarded", "1");
    window.history.replaceState(null, "", "/themes/?theme=kd");
  });
  afterEach(() => vi.restoreAllMocks());

  it("unaudited KD: the few-relations note counts 0 (foundational extends excluded)", async () => {
    mockData("unaudited");
    render(<ThemesClient />);
    await screen.findByRole("heading", { level: 1 });
    const note = document.querySelector("[data-few-relations]");
    expect(note?.textContent).toContain("0 件だけ");
  });

  it("audited KD: no few-relations note (foundational extends counted as strong)", async () => {
    mockData("audited");
    render(<ThemesClient />);
    await screen.findByRole("heading", { level: 1 });
    expect(document.querySelector("[data-few-relations]")).toBeNull();
    expect(
      document.querySelector("[data-publication-notice]")?.getAttribute("data-publication-notice"),
    ).toBe("audited");
  });
});

describe("export / feedback (#715)", () => {
  it("CSV relation_ja carries the foundational label when unaudited, plain 拡張 when audited", () => {
    const csv = themeEdgesToCsv([FOUNDATIONAL, SENTENCE_EXTENDS], NODES, () => false, false);
    const rows = csv.trim().split("\n");
    expect(rows[1]).toContain(`extends,${FOUNDATIONAL_CITE_LABEL_JA},`);
    expect(rows[2]).toContain("extends,拡張（候補）,");
    const audited = themeEdgesToCsv([FOUNDATIONAL], NODES, () => false, true);
    expect(audited.trim().split("\n")[1]).toContain("extends,拡張,");
  });

  it("the error-report issue title carries the foundational label when unaudited", () => {
    const url = lineageFeedbackIssueUrl({
      theme: { name: "Knowledge Distillation", slug: "knowledge-distillation" },
      edge: FOUNDATIONAL,
      older: { id: "h", title: "Hinton 2015", year: 2015 },
      newer: { id: "x", title: "X 2016", year: 2016 },
      audited: false,
    });
    const title = new URL(url).searchParams.get("title") ?? "";
    expect(title).toContain(FOUNDATIONAL_CITE_LABEL_JA);
    expect(title).not.toContain("拡張（候補）");
  });

  it("audited: the error-report relation is plain 拡張, not a candidate", () => {
    const url = lineageFeedbackIssueUrl({
      theme: { name: "Vision Transformer", slug: "vision-transformer" },
      edge: FOUNDATIONAL,
      older: { id: "h", title: "Hinton 2015", year: 2015 },
      newer: { id: "x", title: "X 2016", year: 2016 },
      audited: true,
    });
    const params = new URL(url).searchParams;
    expect(params.get("title")).toContain("拡張");
    expect(params.get("title")).not.toContain(FOUNDATIONAL_CITE_LABEL_JA);
    expect(params.get("relation")).toBe("拡張（extends）");
  });
});
