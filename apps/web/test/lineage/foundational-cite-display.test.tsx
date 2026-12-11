// @vitest-environment jsdom
/**
 * #715: foundational/reference-list-derived `extends` edges
 * (`provenance.classification.method === "foundational_allowlist"`) are shown
 * as 「基礎文献として引用（手法の発展かは未確認）」 with a hedged (thinner,
 * fainter, short-dashed) line, and are NOT counted among 強い関係 in UI
 * counts/summaries (few-relations note, path strongCount, main-path weight).
 * Display-only: the published data keeps `extends`.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelationAuditProvider } from "../../components/lineage/relation-audit";
import { RelationList } from "../../components/lineage/relation-list";
import { EdgeEvidencePanel, EdgeRelationList } from "../../components/themes/EdgeEvidence";
import { LineageTree } from "../../components/themes/LineageTree";
import { ReadingGuide } from "../../components/themes/ReadingGuide";
import { themeEdgesToCsv } from "../../lib/export-formats";
import {
  ARTIFACT_VERSION,
  type LineageArtifact as CoreLineageArtifact,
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
  isFoundationalCite,
} from "../../lib/lineage/foundational";
import { computeMainPath } from "../../lib/lineage/main-path";
import { priorDerivative, shortestLineagePath } from "../../lib/lineage/paper-neighbors";
import type { LineageArtifact, LineageEdge, LineageNode } from "../../lib/themes-quality";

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

  it("edgeRelationLabelJa: foundational label regardless of audited; others unchanged", () => {
    expect(edgeRelationLabelJa(FOUNDATIONAL, false)).toBe(FOUNDATIONAL_CITE_LABEL_JA);
    expect(edgeRelationLabelJa(FOUNDATIONAL, true)).toBe(FOUNDATIONAL_CITE_LABEL_JA);
    expect(edgeRelationLabelJa(SENTENCE_EXTENDS, false)).toBe("拡張（候補）");
    expect(edgeRelationLabelJa(SENTENCE_EXTENDS, true)).toBe("拡張");
    expect(edgeRelationLabelJa(e("h", "x", "baseline_only"), false)).toBe("参照（背景）");
  });

  it("countStrongRelations excludes foundational extends (and baseline/ablation)", () => {
    const edges = [
      FOUNDATIONAL,
      SENTENCE_EXTENDS,
      e("h", "x", "contrasts"),
      e("h", "x", "supersedes", "title_version"),
      e("h", "x", "baseline_only", "api_citation"),
      e("h", "x", "ablation"),
    ];
    expect(countStrongRelations(edges)).toBe(3);
    expect(countStrongRelations([FOUNDATIONAL])).toBe(0);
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
  });

  it("keeps a selected foundational edge visible", () => {
    const sel = edgeStyle({ ...base, relation: "extends", foundational: true, selected: true });
    expect(sel.opacity).toBe(1);
    expect(sel.width).toBeGreaterThanOrEqual(4);
  });

  it("fades foundational edges of other papers when one paper is focused", () => {
    const other = edgeStyle({
      ...base,
      relation: "extends",
      foundational: true,
      focusId: "z",
    });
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

describe("main path weight (#715)", () => {
  // r(2015) → m(2016) → s(2017) vs r → a(2016) → s. All SPC equal.
  // The foundational r→m (conf .65) outweighs the sentence r→a (conf .5)
  // at the extends weight 3, but not at the reference weight 1.
  const N = [
    { id: "r", year: 2015 },
    { id: "m", year: 2016 },
    { id: "a", year: 2016 },
    { id: "s", year: 2017 },
  ];
  const mk = (method: string) => [
    e("r", "m", "extends", method, 0.65),
    e("m", "s", "baseline_only", "api_citation", 0.5),
    e("r", "a", "extends", "s2_context_rule", 0.5),
    e("a", "s", "baseline_only", "api_citation", 0.5),
  ];

  it("does not run the main path through a foundational extends when a sentence branch exists", () => {
    const r = computeMainPath(N, mk("foundational_allowlist"));
    expect(r.edges.map((x) => `${x.src}>${x.dst}`)).toEqual(["r>a", "a>s"]);
  });

  it("a sentence extends of the same shape still wins (no provenance = unchanged)", () => {
    const r = computeMainPath(N, mk("s2_context_rule"));
    expect(r.edges.map((x) => `${x.src}>${x.dst}`)).toEqual(["r>m", "m>s"]);
  });
});

describe("paper neighbors / path (#715)", () => {
  // h(2015) ─foundational extends→ x(2016) ─sentence extends→ y(2017)
  // h ─baseline→ z(2018)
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

  it("lists a direct foundational cite as its own kind, not a strong relation", () => {
    const r = priorDerivative(N, E, "x");
    const h = r.prior.find((i) => i.id === "h");
    expect(h?.kind).toBe("foundational");
    expect(r.prior.map((i) => i.kind)).not.toContain("strong");
  });

  it("does not traverse foundational edges for indirect strong chains", () => {
    const r = priorDerivative(N, E, "y");
    expect(r.prior.map((i) => i.id)).toEqual(["x"]);
  });

  it("sorts foundational cites after strong relations and before references", () => {
    const E2 = [...E, e("h", "x", "contrasts", "s2_context_rule", 0.7)];
    const r = priorDerivative(N, E2, "x");
    // the stronger direct claim (contrasts) supersedes the foundational one
    // for the same paper.
    expect(r.prior.map((i) => [i.id, i.kind])).toEqual([["h", "strong"]]);
    const E3 = [
      e("h", "x", "extends", "foundational_allowlist", 0.65),
      e("h", "z", "baseline_only", "api_citation", 0.5),
      e("q", "x", "extends", "s2_context_rule", 0.8),
    ];
    const N3 = [...N, { id: "q", title: "Q", year: 2014 }];
    const r3 = priorDerivative(N3, E3, "x");
    expect(r3.prior.map((i) => [i.id, i.kind])).toEqual([
      ["q", "strong"],
      ["h", "foundational"],
    ]);
  });

  it("path strongCount excludes foundational steps; they cost like references", () => {
    const p = shortestLineagePath(N, E, "h", "y");
    expect(p?.nodeIds).toEqual(["h", "x", "y"]);
    expect(p?.strongCount).toBe(1);
    expect(p?.cost).toBe(3); // foundational 2 + strong 1
  });

  it("a sentence-only path is unchanged", () => {
    const E2 = [e("h", "x", "extends", "s2_context_rule", 0.65), e("x", "y", "extends")];
    const p = shortestLineagePath(N, E2, "h", "y");
    expect(p?.strongCount).toBe(2);
    expect(p?.cost).toBe(2);
  });
});

describe("evidence panel / relation lists (#715)", () => {
  it("unaudited: foundational heading and note instead of the candidate wording", () => {
    render(<EdgeEvidencePanel edge={FOUNDATIONAL} nodeById={NODES} onClose={() => {}} />);
    const panel = screen.getByTestId("edge-evidence-panel");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      `関係の根拠: ${FOUNDATIONAL_CITE_LABEL_JA}`,
    );
    expect(panel.querySelector("[data-relation-note]")?.getAttribute("data-relation-note")).toBe(
      "foundational",
    );
    expect(panel.textContent).toContain(FOUNDATIONAL_CITE_NOTE_JA);
    expect(panel.textContent).not.toContain("候補");
  });

  it("audited: the foundational hedge still applies (owner decision 12/11)", () => {
    render(
      <RelationAuditProvider value={true}>
        <EdgeEvidencePanel edge={FOUNDATIONAL} nodeById={NODES} onClose={() => {}} />
      </RelationAuditProvider>,
    );
    const panel = screen.getByTestId("edge-evidence-panel");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      `関係の根拠: ${FOUNDATIONAL_CITE_LABEL_JA}`,
    );
    expect(panel.textContent).not.toContain("人が確認済み");
    expect(panel.textContent).toContain(FOUNDATIONAL_CITE_NOTE_JA);
  });

  it("a sentence extends keeps the candidate/audited wording", () => {
    render(<EdgeEvidencePanel edge={SENTENCE_EXTENDS} nodeById={NODES} onClose={() => {}} />);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toContain("候補");
  });

  it("theme relation list badge shows the foundational label", () => {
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

  it("draws the foundational edge dashed and labels it in aria + tooltip + guide", () => {
    const { container } = render(<LineageTree artifact={ARTIFACT} slug="t" themeName="Test" />);
    const groups = [...container.querySelectorAll("g[data-foundational-cite]")];
    expect(groups).toHaveLength(1);
    const g = groups[0] as Element;
    const visible = g.querySelector("line:not([role])");
    expect(visible?.getAttribute("stroke-dasharray")).toBe(FOUNDATIONAL_DASH);
    const hit = g.querySelector('line[role="button"]');
    expect(hit?.getAttribute("aria-label")).toContain(FOUNDATIONAL_CITE_LABEL_JA);
    expect(hit?.getAttribute("aria-label")).not.toContain("拡張（候補）");
    // the sentence extends keeps its solid strong line
    const solid = [
      ...container.querySelectorAll("g:not([data-foundational-cite]) line:not([role])"),
    ];
    expect(solid.some((l) => l.getAttribute("stroke-dasharray") === null)).toBe(true);
    // the reading guide carries the legend row
    expect(container.querySelector("[data-foundational-legend]")).not.toBeNull();
  });
});

describe("export / feedback (#715)", () => {
  it("CSV relation_ja carries the foundational label", () => {
    const csv = themeEdgesToCsv([FOUNDATIONAL, SENTENCE_EXTENDS], NODES, () => false, false);
    const rows = csv.trim().split("\n");
    expect(rows[1]).toContain(`extends,${FOUNDATIONAL_CITE_LABEL_JA},`);
    expect(rows[2]).toContain("extends,拡張（候補）,");
    const audited = themeEdgesToCsv([FOUNDATIONAL], NODES, () => false, true);
    expect(audited.trim().split("\n")[1]).toContain(`extends,${FOUNDATIONAL_CITE_LABEL_JA},`);
  });

  it("the error-report issue title carries the foundational label", () => {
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
});
