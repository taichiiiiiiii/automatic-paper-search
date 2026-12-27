// @vitest-environment jsdom
//
// R2-79 (#592): the edge's citation FUNCTION is shown by its measured tier
// (packages/core/src/citation-function/tiers.ts): `show` functions get a
// colour AND a line pattern, the hedged `compares` a lighter dashed line and
// 「（推定）」, every `hide` function stays the plain grey citation. Display
// only: a theme without `citation` renders exactly as before.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EdgeEvidencePanel } from "../../components/themes/EdgeEvidence";
import { LineageTree } from "../../components/themes/LineageTree";
import { ReadingGuide } from "../../components/themes/ReadingGuide";
import { ARTIFACT_VERSION } from "../../lib/lineage/core";
import type { LineageArtifact, LineageEdge, LineageNode } from "../../lib/themes-quality";

const url = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(url.search) }));

type Fn = string | undefined;

/** `basis` of the test citation: the default is a real S2 intent; #1008
 * passes `"none"` (no citation sentence identifies the cited paper). */
function edge(
  src: string,
  dst: string,
  relation: string,
  fn?: Fn,
  extra: Partial<LineageEdge> = {},
  basis: string = "s2_intent",
): LineageEdge {
  return {
    src,
    dst,
    relation,
    confidence: 0.7,
    rationale: `${dst} cites ${src}`,
    ...(fn ? { citation: { function: fn, basis, rule: "test_rule" } } : {}),
    ...extra,
    provenance: {
      producer: { name: "test", version: "1" },
      evidence: { source: "semantic_scholar", kind: "citation-context", sha256: "a".repeat(64) },
      classification: {
        method: "s2_context_rule",
        provider: null,
        model: null,
        prompt_version: null,
        schema_version: "relation-classification-v1",
      },
    },
  } as LineageEdge;
}

const NODES: LineageNode[] = [
  { id: "a", is_focus: true, title: "Alpha", year: 2015, citation_count: 5000 },
  { id: "b", is_focus: false, title: "Beta", year: 2017, citation_count: 800 },
  { id: "c", is_focus: false, title: "Gamma", year: 2018, citation_count: 40 },
  { id: "d", is_focus: false, title: "Delta", year: 2018, citation_count: 300 },
  { id: "e", is_focus: false, title: "Epsilon", year: 2020, citation_count: 90 },
  { id: "f", is_focus: false, title: "Zeta", year: 2021, citation_count: 12 },
] as LineageNode[];

/** A theme exercising every drawing branch: strong relations, plain
 * citations, the S2 influential mark and a not-downward (same-year) edge. */
function artifact(fns: Record<string, Fn> = {}, basis: string = "s2_intent"): LineageArtifact {
  const f = (k: string) => fns[k];
  return {
    schema_version: ARTIFACT_VERSION,
    root: null,
    nodes: NODES,
    edges: [
      edge("a", "b", "extends", f("ab"), {}, basis),
      edge("a", "c", "baseline_only", f("ac"), {}, basis),
      edge("a", "d", "baseline_only", f("ad"), { s2_signal: "influential_methodology" }, basis),
      edge("b", "e", "contrasts", f("be"), {}, basis),
      edge("c", "d", "baseline_only", f("cd"), {}, basis),
      edge("c", "e", "baseline_only", f("ce"), {}, basis),
      edge("d", "f", "baseline_only", f("df"), {}, basis),
      edge("e", "f", "baseline_only", f("ef"), {}, basis),
    ],
    clusters: [],
    meta: { generated_at: "2026-10-11T00:00:00Z" },
  };
}

/** Everything about how each edge is drawn and named. */
function edgeDrawing(): string[] {
  return [...document.querySelectorAll("svg g")]
    .filter((g) => g.querySelector(":scope > line[stroke-opacity]"))
    .map((g) => {
      const [vis, hit] = [...g.querySelectorAll(":scope > line")] as SVGLineElement[];
      const attrs = [...g.attributes]
        .filter((a) => a.name.startsWith("data-"))
        .map((a) => `${a.name}=${a.value}`)
        .sort()
        .join(" ");
      return [
        attrs,
        `class=${vis?.getAttribute("class")}`,
        `w=${vis?.getAttribute("stroke-width")}`,
        `o=${vis?.getAttribute("stroke-opacity")}`,
        `dash=${vis?.getAttribute("stroke-dasharray")}`,
        `hit=${hit?.getAttribute("class")}`,
        `label=${hit?.getAttribute("aria-label")}`,
      ].join(" | ");
    });
}

function drawingOf(view: LineageArtifact): { edges: string[]; guide: string } {
  const { unmount } = render(<LineageTree artifact={view} slug="t" themeName="T" />);
  const edges = edgeDrawing();
  const guide = document.querySelector("[data-reading-guide]")?.innerHTML ?? "";
  unmount();
  return { edges, guide };
}

/** The drawn edge `src -> dst` (found by its accessible name). */
function group(src: string, dst: string): Element {
  const g = [...document.querySelectorAll("svg g")].find((el) =>
    el
      .querySelector(":scope > line[role=button]")
      ?.getAttribute("aria-label")
      ?.includes(`${dst} cites ${src}`),
  );
  if (!g) throw new Error(`edge ${src}->${dst} not drawn`);
  return g;
}

/** The edge's accessible name (the hit-area line's aria-label). */
function edgeName(src: string, dst: string): string {
  return (
    group(src, dst).querySelector(":scope > line[role=button]")?.getAttribute("aria-label") ?? ""
  );
}

beforeEach(() => {
  window.history.replaceState(null, "", "/themes/?theme=t");
  localStorage.setItem("pp.theme.onboarded", "1");
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  url.search = "";
});

describe("a theme without citation renders exactly as before (R2-79)", () => {
  it("draws every edge with the same classes, widths, opacities, dashes and names", () => {
    // The snapshot was written by the code BEFORE R2-79 (origin/develop) and
    // must not change.
    expect(drawingOf(artifact()).edges).toMatchSnapshot();
  });

  it("also with the main path off (the default plain-citation styling)", () => {
    url.search = "main=off";
    expect(drawingOf(artifact()).edges).toMatchSnapshot();
  });
});

describe("hidden functions change nothing (R2-79)", () => {
  it("draws mentions / uses_resource / follows_setup / s2_result / cited_only as the plain citation", () => {
    url.search = "main=off";
    const plain = drawingOf(artifact());
    const hidden = drawingOf(
      artifact({
        ac: "mentions",
        ad: "uses_resource",
        cd: "follows_setup",
        ce: "s2_result",
        df: "cited_only",
        ef: "mentions",
      }),
    );
    expect(hidden).toEqual(plain);
  });
});

describe("#1008: a basis-none edge is the plain citation on every surface", () => {
  // The functions R2-79 names, each on its relation, but with no citation
  // sentence behind the label (`basis: "none"`, #684: 47 published `surveyed`
  // edges whose only ground is that the citing paper is a survey).
  const NONE = artifact(
    { ab: "builds_on", ac: "surveyed", ad: "compares", be: "contrasts" },
    "none",
  );
  const BACKED = artifact(
    { ab: "builds_on", ac: "surveyed", ad: "compares", be: "contrasts" },
    "sentence",
  );

  /** The theme with every edge from `src` re-based to `"none"`. */
  function withBasisNone(view: LineageArtifact, src: string): LineageArtifact {
    return {
      ...view,
      edges: view.edges.map(
        (e): LineageEdge =>
          e.citation && e.src === src ? { ...e, citation: { ...e.citation, basis: "none" } } : e,
      ),
    };
  }

  it("draws surveyed / compares exactly like a theme without citation (line, name, guide)", () => {
    url.search = "main=off";
    const plain = drawingOf(artifact());
    expect(drawingOf(artifact({ ac: "surveyed", ad: "compares", cd: "mentions" }, "none"))).toEqual(
      plain,
    );
    expect(drawingOf(NONE).guide).toBe(plain.guide);
  });

  it("keeps a strong relation's colour but names no function (builds_on, contrasts)", () => {
    render(<LineageTree artifact={NONE} slug="t" themeName="T" />);
    expect(group("a", "b").querySelector(":scope > line")?.getAttribute("class")).toContain(
      "--rel-extends",
    );
    expect(group("b", "e").querySelector(":scope > line")?.getAttribute("class")).toContain(
      "--rel-contrasts",
    );
    for (const [s, d] of [
      ["a", "b"],
      ["b", "e"],
      ["a", "c"],
      ["a", "d"],
    ] as const) {
      expect(edgeName(s, d), `${s}-${d}`).not.toContain("引用の働き");
      expect(group(s, d).getAttribute("data-citation-look"), `${s}-${d}`).toBeNull();
    }
    // the relation's own name stays
    expect(edgeName("a", "c")).toContain("参照（背景）");
    expect(edgeName("a", "b")).toContain("拡張");
  });

  it("names no function in the hover tooltip", () => {
    render(<LineageTree artifact={NONE} slug="t" themeName="T" />);
    for (const [s, d] of [
      ["a", "c"],
      ["a", "d"],
      ["a", "b"],
    ] as const) {
      fireEvent.pointerEnter(group(s, d), { pointerType: "mouse" });
      expect(screen.getByRole("tooltip"), `${s}-${d}`).toBeTruthy();
      expect(document.querySelector("[data-tooltip-citation]"), `${s}-${d}`).toBeNull();
      fireEvent.pointerLeave(group(s, d), { pointerType: "mouse" });
    }
  });

  it("lists no citation legend row unless a shown function has a basis", () => {
    const { unmount } = render(<LineageTree artifact={NONE} slug="t" themeName="T" />);
    expect(document.querySelector("[data-citation-legend]")).toBeNull();
    unmount();
    // one surveyed edge with a sentence keeps the row (each published theme has both)
    render(
      <LineageTree
        artifact={withBasisNone(artifact({ ac: "surveyed", ce: "surveyed" }), "c")}
        slug="t"
        themeName="T"
      />,
    );
    expect(
      [...document.querySelectorAll("[data-citation-kind]")].map((li) =>
        li.getAttribute("data-citation-kind"),
      ),
    ).toEqual(["surveyed"]);
  });

  it("reads a sentence basis exactly like an S2 intent (today's display, unchanged)", () => {
    url.search = "main=off";
    expect(drawingOf(BACKED)).toEqual(
      drawingOf(artifact({ ab: "builds_on", ac: "surveyed", ad: "compares", be: "contrasts" })),
    );
  });
});

describe("shown functions on the tree (R2-79)", () => {
  const THEME = artifact({
    ab: "builds_on",
    ac: "surveyed",
    ad: "compares",
    be: "contrasts",
    cd: "mentions",
  });

  it("gives surveyed a teal dotted line and compares a light long-dashed line", () => {
    render(<LineageTree artifact={THEME} slug="t" themeName="T" />);
    const surveyed = group("a", "c").querySelector(":scope > line") as SVGLineElement;
    expect(group("a", "c").getAttribute("data-citation-look")).toBe("surveyed");
    expect(surveyed.getAttribute("class")).toContain("--rel-surveyed");
    expect(surveyed.getAttribute("stroke-dasharray")).toBe("0.1 4");
    const compares = group("a", "d").querySelector(":scope > line") as SVGLineElement;
    expect(group("a", "d").getAttribute("data-citation-look")).toBe("compares");
    expect(compares.getAttribute("class")).toContain("--rel-compares");
    expect(compares.getAttribute("stroke-dasharray")).toBe("9 5");
    // S2 influential mark keeps the thicker line on top of the look
    expect(group("a", "d").getAttribute("data-s2-influential")).toBe("1");
    expect(Number(compares.getAttribute("stroke-width"))).toBe(3);
  });

  it("keeps builds_on / contrasts in their relation colours and mentions grey", () => {
    render(<LineageTree artifact={THEME} slug="t" themeName="T" />);
    const ab = group("a", "b").querySelector(":scope > line") as SVGLineElement;
    expect(ab.getAttribute("class")).toContain("--rel-extends");
    expect(group("a", "b").getAttribute("data-citation-look")).toBeNull();
    const be = group("b", "e").querySelector(":scope > line") as SVGLineElement;
    expect(be.getAttribute("class")).toContain("--rel-contrasts");
    const cd = group("c", "d").querySelector(":scope > line") as SVGLineElement;
    expect(cd.getAttribute("class")).toContain("--rel-baseline");
    expect(group("c", "d").getAttribute("data-citation-look")).toBeNull();
  });

  it("names the function in the edge's accessible name, hedged for compares", () => {
    render(<LineageTree artifact={THEME} slug="t" themeName="T" />);
    const name = (s: string, d: string) =>
      group(s, d).querySelector(":scope > line[role=button]")?.getAttribute("aria-label") ?? "";
    expect(name("a", "c")).toContain("（引用の働き: 概説で紹介）");
    expect(name("a", "d")).toContain("（引用の働き: 比較の対象（推定））");
    expect(name("a", "b")).toContain("（引用の働き: 手法を発展）");
    expect(name("b", "e")).toContain("（引用の働き: 違いを指摘）");
    expect(name("c", "d")).not.toContain("引用の働き");
  });

  it("shows the function in the hover tooltip", () => {
    render(<LineageTree artifact={THEME} slug="t" themeName="T" />);
    const g = group("a", "c");
    fireEvent.pointerEnter(g, { pointerType: "mouse" });
    const tip = document.querySelector("[data-tooltip-citation]");
    expect(tip?.textContent).toBe("引用の働き: 概説で紹介");
    fireEvent.pointerLeave(g, { pointerType: "mouse" });
    fireEvent.pointerEnter(group("c", "d"), { pointerType: "mouse" });
    expect(screen.getByRole("tooltip")).toBeTruthy();
    expect(document.querySelector("[data-tooltip-citation]")).toBeNull();
    fireEvent.pointerLeave(group("c", "d"), { pointerType: "mouse" });
    fireEvent.pointerEnter(group("a", "d"), { pointerType: "mouse" });
    expect(document.querySelector("[data-tooltip-citation]")?.textContent).toBe(
      "引用の働き: 比較の対象（推定）（おおむね 4 本に 3 本が正しい）",
    );
  });

  it("keeps the not-downward cue on a styled edge (patterns alternate)", () => {
    // d and c are both 2018: c -> d runs sideways (not downward).
    render(<LineageTree artifact={artifact({ cd: "surveyed" })} slug="t" themeName="T" />);
    const g = group("c", "d");
    expect(g.getAttribute("data-not-downward")).toBe("1");
    expect(g.getAttribute("data-citation-look")).toBe("surveyed");
    const line = g.querySelector(":scope > line") as SVGLineElement;
    expect(line.getAttribute("stroke-dasharray")).toBe("0.1 4 5 4");
  });

  it("does not style a function the display table hides even with a raw tier (mentions, follows_setup)", () => {
    render(
      <LineageTree
        artifact={artifact({ ac: "mentions", cd: "follows_setup" })}
        slug="t"
        themeName="T"
      />,
    );
    for (const [s, d] of [
      ["a", "c"],
      ["c", "d"],
    ] as const) {
      const g = group(s, d);
      expect(g.getAttribute("data-citation-look")).toBeNull();
      expect(g.querySelector(":scope > line")?.getAttribute("class")).toContain("--rel-baseline");
      expect(
        g.querySelector(":scope > line[role=button]")?.getAttribute("aria-label"),
      ).not.toContain("引用の働き");
    }
  });

  it("lists only the kinds present in the theme in the reading guide", () => {
    render(<LineageTree artifact={THEME} slug="t" themeName="T" />);
    const kinds = [...document.querySelectorAll("[data-citation-kind]")].map((li) =>
      li.getAttribute("data-citation-kind"),
    );
    expect(kinds).toEqual(["surveyed", "builds_on", "contrasts", "compares"]);
  });

  it("has no citation legend for a theme without shown functions", () => {
    render(<LineageTree artifact={artifact({ ac: "mentions" })} slug="t" themeName="T" />);
    expect(document.querySelector("[data-citation-legend]")).toBeNull();
  });
});

describe("citation legend (ReadingGuide, R2-79)", () => {
  it("gives every swatch an accessible name with colour, pattern and label", () => {
    render(
      <ReadingGuide
        open
        onToggle={() => {}}
        mainPathCount={0}
        hasCodeLinks={false}
        citationKinds={["surveyed", "compares"]}
      />,
    );
    expect(screen.getByRole("img", { name: "青緑の点々の線: 概説で紹介" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "紫の長い破線: 比較の対象（推定）" })).toBeTruthy();
    expect(screen.queryByRole("img", { name: /手法を発展/ })).toBeNull();
    const legend = document.querySelector("[data-citation-legend]");
    // Words, not decimals: only the hedged kind says how often it is right.
    expect(legend?.textContent).toContain("比較の対象（推定）");
    expect(legend?.textContent).toContain("おおむね 4 本に 3 本が正しい");
    expect(legend?.textContent).not.toMatch(/\d\.\d/);
    expect(legend?.textContent).toContain("2026-12-06");
    expect(legend?.textContent).toContain("強い関係の数は変わりません");
    // the relation legend is unchanged
    expect(document.querySelectorAll("[data-relation-legend] li").length).toBe(6);
  });

  it("renders nothing extra without kinds", () => {
    render(<ReadingGuide open onToggle={() => {}} mainPathCount={0} hasCodeLinks={false} />);
    expect(document.querySelector("[data-citation-legend]")).toBeNull();
  });
});

describe("evidence panel (R2-79)", () => {
  const BY_ID = new Map(NODES.map((n) => [n.id, n]));

  it("shows a shown function with its precision", () => {
    render(
      <EdgeEvidencePanel
        edge={edge("a", "c", "baseline_only", "surveyed")}
        nodeById={BY_ID}
        onClose={() => {}}
      />,
    );
    const dd = document.querySelector("[data-evidence-citation-function]");
    expect(dd?.getAttribute("data-evidence-citation-function")).toBe("surveyed");
    expect(dd?.getAttribute("data-citation-tier")).toBe("show");
    expect(dd?.textContent).toContain("概説で紹介");
    // a shown function carries no number (no 「1.00」)
    expect(dd?.textContent).not.toMatch(/\d/);
  });

  it("hedges compares", () => {
    render(
      <EdgeEvidencePanel
        edge={edge("a", "c", "baseline_only", "compares")}
        nodeById={BY_ID}
        onClose={() => {}}
      />,
    );
    const dd = document.querySelector("[data-evidence-citation-function]");
    expect(dd?.getAttribute("data-citation-tier")).toBe("hedged");
    expect(dd?.textContent).toContain("比較の対象（推定）");
    expect(dd?.textContent).toContain("おおむね 4 本に 3 本が正しい");
    expect(dd?.textContent).not.toMatch(/\d\.\d/);
  });

  it("does not name a hidden function", () => {
    for (const fn of ["mentions", "uses_resource", "follows_setup", "s2_result", "cited_only"]) {
      const { unmount } = render(
        <EdgeEvidencePanel
          edge={edge("a", "c", "baseline_only", fn)}
          nodeById={BY_ID}
          onClose={() => {}}
        />,
      );
      expect(document.querySelector("[data-evidence-citation-function]"), fn).toBeNull();
      expect(screen.getByTestId("edge-evidence-panel").textContent).not.toContain("引用の働き");
      unmount();
    }
  });

  it("#1008: does not name a basis-none function; the edge reads as before R2-79", () => {
    for (const [relation, fn] of [
      ["baseline_only", "surveyed"],
      ["baseline_only", "compares"],
      ["extends", "builds_on"],
      ["contrasts", "contrasts"],
      ["baseline_only", "mentions"],
    ] as const) {
      const { unmount } = render(
        <EdgeEvidencePanel
          edge={edge("a", "c", relation, fn, {}, "none")}
          nodeById={BY_ID}
          onClose={() => {}}
        />,
      );
      expect(document.querySelector("[data-evidence-citation-function]"), fn).toBeNull();
      const text = screen.getByTestId("edge-evidence-panel").textContent ?? "";
      expect(text, fn).not.toContain("引用の働き");
      expect(text, fn).not.toContain("自動推定");
      unmount();
    }
  });
});
