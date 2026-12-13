// @vitest-environment jsdom
//
// #521 perf: the first render guesses the tree box width from the window
// (`innerWidth - 34`) and the measured width arrives one layout effect later.
// Drawing the cards and lines with the guess laid out every card, then moved
// all of them to the measured layout in the same long task (NeRF 1280: the
// biggest load task 264ms). The cards are now drawn only once the measured
// width and the initial zoom are settled: every card is inserted once, at its
// final position, and never moved afterwards. A box that cannot be measured
// (hidden on the first render) still draws with the guess.

let search = "";
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search),
}));

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LineageTree } from "../../components/themes/LineageTree";
import { ARTIFACT_VERSION } from "../../lib/lineage/core";
import type { LineageArtifact, LineageEdge } from "../../lib/themes-quality";

function edge(src: string, dst: string): LineageEdge {
  return {
    src,
    dst,
    relation: "extends",
    confidence: 0.8,
    rationale: `${dst} cites ${src}`,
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

const N = 12;
function artifact(): LineageArtifact {
  return {
    schema_version: ARTIFACT_VERSION,
    root: null,
    nodes: [
      { id: "root", is_focus: true, title: "Root", year: 2020, citation_count: 500 },
      ...Array.from({ length: N }, (_, i) => ({
        id: `p${i}`,
        is_focus: false,
        title: `Paper ${i}`,
        year: 2021,
        citation_count: 100 - i,
      })),
    ],
    edges: Array.from({ length: N }, (_, i) => edge("root", `p${i}`)),
    clusters: [],
    meta: { generated_at: "2026-10-11T00:00:00Z", keywords: ["test"] },
  };
}

// A 1280px window guesses a 1246px box (six cards per line), but the box is
// measured narrower (a side panel / page padding), so the measured layout
// wraps the 2021 row differently from the guess.
const WINDOW_W = 1280;
let boxWidth = 700;
let scrollWidth = 678;
const restore: Array<() => void> = [];

beforeEach(() => {
  search = "";
  boxWidth = 700;
  scrollWidth = 678;
  localStorage.setItem("pp.theme.onboarded", "1");
  const innerDesc = Object.getOwnPropertyDescriptor(window, "innerWidth");
  Object.defineProperty(window, "innerWidth", { configurable: true, value: WINDOW_W });
  const cwDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("overflow-auto") ? scrollWidth : boxWidth;
    },
  });
  const roDesc = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    writable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
  restore.push(() => {
    if (innerDesc) Object.defineProperty(window, "innerWidth", innerDesc);
    if (cwDesc) Object.defineProperty(HTMLElement.prototype, "clientWidth", cwDesc);
    if (roDesc) Object.defineProperty(globalThis, "ResizeObserver", roDesc);
    else delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  });
});

afterEach(() => {
  cleanup();
  while (restore.length) restore.pop()?.();
  localStorage.clear();
  vi.restoreAllMocks();
});

const CARD_ATTRS = ["x", "y", "width", "height"];

/** Renders the tree while recording card insertions and card moves. */
function renderRecorded() {
  // Distinct card elements per node id (a re-mount would add a second one).
  const seen = new Set<Element>();
  const inserted = new Map<string, number>();
  const moved: string[] = [];
  const isCardBox = (n: Node): n is Element =>
    n instanceof Element &&
    n.localName === "foreignObject" &&
    n.parentElement?.hasAttribute("data-node-id") === true;
  const note = (records: MutationRecord[]) => {
    for (const r of records) {
      if (r.type === "childList") {
        for (const n of r.addedNodes) {
          if (!(n instanceof Element)) continue;
          const cards = [
            ...(n.matches("g[data-node-id]") ? [n] : []),
            ...n.querySelectorAll("g[data-node-id]"),
          ];
          for (const c of cards) {
            if (seen.has(c)) continue;
            seen.add(c);
            const id = c.getAttribute("data-node-id") ?? "";
            inserted.set(id, (inserted.get(id) ?? 0) + 1);
          }
        }
      } else if (r.type === "attributes" && isCardBox(r.target) && r.oldValue !== null) {
        moved.push(`${r.target.parentElement?.getAttribute("data-node-id")}.${r.attributeName}`);
      }
    }
  };
  const mo = new MutationObserver(note);
  mo.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: CARD_ATTRS,
    attributeOldValue: true,
  });
  render(<LineageTree artifact={artifact()} slug="t" themeName="Test" />);
  note(mo.takeRecords());
  mo.disconnect();
  return { inserted, moved };
}

describe("#521 perf: the cards are drawn once, at the measured width", () => {
  it("every card is inserted once and never moved after the box is measured", () => {
    const { inserted, moved } = renderRecorded();
    const svg = screen.getByRole("group", { name: /時系列家系図/ });
    // The final layout uses the measured box, not the window guess.
    expect(Number(svg.getAttribute("data-per-line"))).toBeLessThan(6);
    expect(svg.querySelectorAll("g[data-node-id]")).toHaveLength(N + 1);
    expect([...inserted.values()].every((c) => c === 1)).toBe(true);
    expect(inserted.size).toBe(N + 1);
    expect(moved).toEqual([]);
  });

  it("with ?q= and ?node= both in the URL, the permalink is still the last scroll", () => {
    search = "theme=t&q=Paper%2011&node=p0";
    const order: string[] = [];
    const sivDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value(this: Element) {
        order.push(`match:${this.getAttribute("data-node-id")}`);
      },
    });
    restore.push(() => {
      if (sivDesc) Object.defineProperty(Element.prototype, "scrollIntoView", sivDesc);
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    });
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(() => {
      order.push("permalink");
    });
    render(<LineageTree artifact={artifact()} slug="t" themeName="Test" />);
    expect(order).toContain("match:p11");
    expect(order).toContain("permalink");
    expect(order[order.length - 1]).toBe("permalink");
  });

  it("a box that cannot be measured on the first render still draws the cards", () => {
    boxWidth = 0;
    scrollWidth = 0;
    render(<LineageTree artifact={artifact()} slug="t" themeName="Test" />);
    const svg = screen.getByRole("group", { name: /時系列家系図/ });
    expect(svg.querySelectorAll("g[data-node-id]")).toHaveLength(N + 1);
    expect(svg.getAttribute("aria-busy")).toBe("false");
  });

  // The frame (svg, year bands) is visible before the cards exist, so
  // "the tree is visible" no longer means "the cards are there" (a firefox
  // E2E read the card layout in between and got no cards). The tree says
  // it is still loading with aria-busy until the cards are drawn.
  it("the tree is aria-busy while its cards are not drawn yet, and not after", () => {
    const busy: Array<string | null> = [];
    const mo = new MutationObserver(() => {});
    mo.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-busy"],
      attributeOldValue: true,
    });
    render(<LineageTree artifact={artifact()} slug="t" themeName="Test" />);
    for (const r of mo.takeRecords()) {
      if ((r.target as Element).getAttribute("role") === "group") busy.push(r.oldValue);
    }
    mo.disconnect();
    const svg = screen.getByRole("group", { name: /時系列家系図/ });
    // It was busy at first (the frame was drawn without cards) ...
    expect(busy).toContain("true");
    // ... and once the cards are drawn it is not.
    expect(svg.querySelectorAll("g[data-node-id]")).toHaveLength(N + 1);
    expect(svg.getAttribute("aria-busy")).toBe("false");
  });
});
