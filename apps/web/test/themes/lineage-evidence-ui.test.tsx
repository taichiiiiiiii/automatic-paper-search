// @vitest-environment jsdom
//
// R2 UX review P0-1 / P0-2 / P2-8 / P2-9 on the theme viewer
// (components/themes/LineageTree.tsx): baseline_only edges are visible by
// default, a notice says how many relations a filter hides (with a
// show-all button), clicking / pressing Enter on an edge opens a pinned
// evidence panel with the quote as a blockquote, and a relation list
// renders under the graph.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LineageTree } from "../../components/themes/LineageTree";
import { ARTIFACT_VERSION } from "../../lib/lineage/core";
import type { LineageArtifact, LineageEdge } from "../../lib/themes-quality";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
}));

function prov(method: string): LineageEdge["provenance"] {
  return {
    producer: { name: "test", version: "1" },
    evidence: { source: "semantic_scholar", kind: "citation-context", sha256: "a".repeat(64) },
    classification: {
      method,
      provider: null,
      model: null,
      prompt_version: null,
      schema_version: "relation-classification-v1",
    },
  };
}

const QUOTE = "We adopt the sparsely-gated mixture-of-experts layer of Shazeer et al. [12].";

const ARTIFACT: LineageArtifact = {
  schema_version: ARTIFACT_VERSION,
  root: null,
  nodes: [
    { id: "p1", is_focus: true, title: "Outrageously Large Neural Networks", year: 2017 },
    {
      id: "p2",
      is_focus: false,
      title: "Switch Transformers",
      year: 2021,
      arxiv_id: "2101.03961",
      authors: ["William Fedus", "Barret Zoph", "Noam Shazeer"],
    },
    { id: "p3", is_focus: false, title: "GLaM", year: 2022 },
  ],
  edges: [
    {
      src: "p1",
      dst: "p2",
      relation: "baseline_only",
      confidence: 0.6,
      rationale: `「Switch Transformers」(2021) は「Outrageously Large…」(2017) を背景・関連研究として引用している（Semantic Scholar の引用文・引用の意図から規則で判定）。引用文: "${QUOTE}"`,
      provenance: prov("s2_context_rule"),
    },
    {
      src: "p1",
      dst: "p3",
      relation: "baseline_only",
      confidence: 0.6,
      rationale: "「GLaM」は「Outrageously Large…」を背景として引用している。",
      provenance: prov("s2_context_rule"),
    },
    {
      src: "p2",
      dst: "p3",
      relation: "contrasts",
      confidence: 0.5,
      rationale: "GLaM は Switch と異なる設計をとる。",
      provenance: prov("llm"),
    },
  ],
  clusters: [],
  meta: {},
};

beforeEach(() => {
  localStorage.clear();
  // Skip the onboarding coach-mark so it does not interfere.
  localStorage.setItem("pp.theme.onboarded", "1");
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function edgeButtons(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('line[role="button"]')];
}

describe("LineageTree evidence UX (R2 UX P0-1 / P0-2)", () => {
  it("draws baseline_only and contrasts edges by default (#463) and announces hidden ones after a filter", () => {
    render(<LineageTree artifact={ARTIFACT} slug="mixture-of-experts" />);
    // All three edges (two baseline_only, one contrasts) are drawn.
    expect(edgeButtons()).toHaveLength(3);
    expect(screen.queryByTestId("hidden-edges-notice")).toBeNull();
    // Hiding contrasts through the filter shows the notice and the reset.
    fireEvent.click(screen.getByRole("button", { name: "絞り込み" }));
    fireEvent.click(screen.getByRole("button", { name: /^対立/ }));
    expect(edgeButtons()).toHaveLength(2);
    const notice = screen.getByTestId("hidden-edges-notice");
    expect(notice.textContent).toContain("1 件の関係を非表示中");
    // While filtered, the active-filter chip uses Japanese labels, never raw keys.
    const status = screen.getByText(/🔗 関係:/);
    expect(status.textContent).toContain("参照（背景）");
    expect(status.textContent).not.toMatch(/baseline_only|contrasts|supersedes/);
    fireEvent.click(within(notice).getByRole("button", { name: "すべての関係を表示" }));
    expect(edgeButtons()).toHaveLength(3);
    expect(screen.queryByTestId("hidden-edges-notice")).toBeNull();
  });

  it("opens a pinned evidence panel on click with the quote as a blockquote", () => {
    render(<LineageTree artifact={ARTIFACT} slug="mixture-of-experts" />);
    const first = edgeButtons().find((l) => l.getAttribute("aria-label")?.includes("Switch"));
    expect(first).toBeTruthy();
    fireEvent.click(first as HTMLElement);
    const panel = screen.getByTestId("edge-evidence-panel");
    expect(within(panel).getByRole("heading").textContent).toContain("参照（背景）");
    const quote = panel.querySelector("blockquote");
    expect(quote?.textContent).toContain(QUOTE);
    expect(panel.textContent).toContain("出典: Semantic Scholar");
    // R2-26: the source line names the quoted paper's authors (art. 48(2)).
    expect(panel.textContent).toContain("Fedus et al.「Switch Transformers」より 1 文を引用");
    expect(panel.textContent).toContain("Semantic Scholar の引用文");
    expect(panel.textContent).toContain("確信度");
    expect(panel.textContent).toContain("0.60");
    const hrefs = [...panel.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("https://arxiv.org/abs/2101.03961");
    const s2 = hrefs.filter((h) => h?.startsWith("https://www.semanticscholar.org/"));
    expect(s2.length).toBeGreaterThan(0);
    for (const h of s2) expect(new URL(h as string).searchParams.get("utm_source")).toBe("api");
    // Focus moves to the panel heading so keyboard/screen-reader users land on it.
    expect(document.activeElement).toBe(within(panel).getByRole("heading"));
    fireEvent.click(within(panel).getByRole("button", { name: "根拠パネルを閉じる" }));
    expect(screen.queryByTestId("edge-evidence-panel")).toBeNull();
  });

  it("is keyboard accessible: Enter on a focused edge opens it, Escape closes it", () => {
    const { container } = render(<LineageTree artifact={ARTIFACT} slug="mixture-of-experts" />);
    // #521 U1: lines are not tab stops until their paper is selected.
    const line = edgeButtons()[0] as HTMLElement;
    expect(line.getAttribute("tabindex")).toBe("-1");
    const card = container.querySelector("[data-node-card]") as HTMLElement;
    fireEvent.click(card);
    expect(edgeButtons().some((l) => (l as HTMLElement).getAttribute("tabindex") === "0")).toBe(
      true,
    );
    fireEvent.keyDown(line, { key: "Enter" });
    expect(screen.getByTestId("edge-evidence-panel")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("edge-evidence-panel")).toBeNull();
  });

  it("#521 U1: arrow keys move the focus between cards", () => {
    const { container } = render(<LineageTree artifact={ARTIFACT} slug="mixture-of-experts" />);
    const cards = [...container.querySelectorAll<HTMLElement>("[data-node-card]")];
    expect(cards.length).toBeGreaterThan(1);
    const first = cards[0] as HTMLElement;
    first.focus();
    let moved = false;
    for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"]) {
      first.focus();
      fireEvent.keyDown(first, { key });
      if (document.activeElement !== first && cards.includes(document.activeElement as HTMLElement))
        moved = true;
    }
    expect(moved).toBe(true);
    // Non-arrow keys leave the focus where it is.
    first.focus();
    fireEvent.keyDown(first, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });

  it("#521 U2: a search shows the match count and marks the current match", () => {
    const { container } = render(<LineageTree artifact={ARTIFACT} slug="mixture-of-experts" />);
    const input = screen.getByLabelText("タイトル・著者で論文を検索") as HTMLInputElement;
    const firstTitle = (container.querySelector("[data-node-card]") as HTMLElement).getAttribute(
      "aria-label",
    ) as string;
    const word = firstTitle.split(/[\s:（]/)[0] as string;
    fireEvent.change(input, { target: { value: word } });
    const status = container.querySelector("[data-search-matches] [role=status]") as HTMLElement;
    expect(status.textContent).toMatch(/件一致（1 件目）/);
    expect(container.querySelectorAll("[data-search-current]")).toHaveLength(1);
    fireEvent.change(input, { target: { value: "zzzz-no-such-paper" } });
    expect(
      (container.querySelector("[data-search-matches] [role=status]") as HTMLElement).textContent,
    ).toBe("一致なし");
  });

  it("lists the visible relations under the graph and opens evidence from the list", () => {
    render(<LineageTree artifact={ARTIFACT} slug="mixture-of-experts" />);
    expect(screen.getByText("関係の一覧（3 件）")).toBeTruthy();
    const list = screen.getByTestId("edge-relation-list");
    expect(list.querySelectorAll("li")).toHaveLength(3);
    expect(list.textContent).toContain("（引用文あり）");
    fireEvent.click(within(list).getAllByRole("button", { name: "根拠を表示" })[0] as HTMLElement);
    expect(screen.getByTestId("edge-evidence-panel")).toBeTruthy();
  });

  it("uses Japanese UI strings (no X-axis / Export / confidence leftovers)", () => {
    const { container } = render(<LineageTree artifact={ARTIFACT} slug="mixture-of-experts" />);
    expect(container.textContent).not.toMatch(/X-axis|Export|confidence|edges\)/);
    expect(container.innerHTML).not.toMatch(/hub paper|citation velocity/);
    // Thin-lineage banner: 3 papers / 3 relations -> 3 < 5 relations.
    expect(container.textContent).toContain("（3 論文 / 3 関係）");
  });
});
