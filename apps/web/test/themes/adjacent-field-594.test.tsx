// @vitest-environment jsdom
//
// #594 (owner decision D9:A, option (c)): the hand-curated 隣接分野 mark.
// `data/config/theme_adjacent_nodes.json` is merged into the parsed theme
// artifact at load time as `field_note: "adjacent"`; the card shows a 隣接
// badge with an accessible name, and the reading guide explains it. Nodes,
// edges and the published bytes never change; unknown ids are ignored.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import curatedRaw from "../../../../data/config/theme_adjacent_nodes.json";
import { LineageTree } from "../../components/themes/LineageTree";
import {
  ADJACENT_KIND_JA,
  adjacentKindOf,
  applyAdjacentMarks,
  parseAdjacentConfig,
} from "../../lib/themes-adjacent";
import type { LineageArtifact } from "../../lib/themes-quality";
import { parseArtifact } from "../../lib/themes-quality";
import { FLAN, PPLM, ptArtifact, SEED } from "./fixtures/promptTuningAdjacent";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const marked = (a: LineageArtifact) =>
  a.nodes.filter((n) => n.field_note === "adjacent").map((n) => n.id);

describe("curated file", () => {
  it("seeds Prompt Tuning with the 9 nodes judged off-topic on 2026-12-03 (2 / 6 / 1 by type)", () => {
    const cfg = parseAdjacentConfig(curatedRaw);
    const pt = cfg.get("prompt-tuning");
    expect(pt?.size).toBe(9);
    const kinds = [...(pt?.values() ?? [])].map((e) => e.kind);
    expect(kinds.filter((k) => k === "instruction_tuning")).toHaveLength(2);
    expect(kinds.filter((k) => k === "icl_prompt_design")).toHaveLength(6);
    expect(kinds.filter((k) => k === "other")).toHaveLength(1);
    // The audited themes are never marked.
    for (const slug of [
      "flash-attention",
      "graph-neural-network",
      "mixture-of-experts",
      "vision-transformer",
    ]) {
      expect(cfg.has(slug)).toBe(false);
    }
  });

  it("skips malformed entries instead of throwing", () => {
    const cfg = parseAdjacentConfig({
      themes: {
        x: {
          nodes: [
            { id: "a", title: "A", kind: "instruction_tuning" },
            { id: "b", title: "B", kind: "off_topic" },
            { id: 3, title: "C", kind: "other" },
            null,
          ],
        },
        y: { nodes: "nope" },
      },
    });
    expect([...(cfg.get("x")?.keys() ?? [])]).toEqual(["a"]);
    expect(cfg.has("y")).toBe(false);
    expect(parseAdjacentConfig(null).size).toBe(0);
  });
});

describe("strict parse mirrors the schema enum (lineage-artifact-v1 node field_note)", () => {
  it("accepts adjacent and rejects any other value", () => {
    const withNote = (v: unknown) => {
      const raw = ptArtifact() as { nodes: Record<string, unknown>[] };
      (raw.nodes[0] as Record<string, unknown>).field_note = v;
      return parseArtifact(raw, { kind: "theme" });
    };
    expect(withNote("adjacent")).not.toBeNull();
    for (const bad of ["off_topic", "Adjacent", true, null]) expect(withNote(bad)).toBeNull();
  });
});

describe("applyAdjacentMarks", () => {
  it("marks curated id+title matches only; unknown ids and changed titles are ignored", () => {
    const a = parseArtifact(ptArtifact(), { kind: "theme" }) as LineageArtifact;
    expect(a).not.toBeNull();
    const out = applyAdjacentMarks("prompt-tuning", a);
    expect(marked(out).sort()).toEqual([FLAN.id, PPLM.id].sort());
    expect(out.nodes).toHaveLength(a.nodes.length);
    expect(out.edges).toBe(a.edges);
    expect(adjacentKindOf(out.nodes.find((n) => n.id === FLAN.id) as never, "prompt-tuning")).toBe(
      "instruction_tuning",
    );
  });

  it("never mutates the input and returns it unchanged when nothing applies", () => {
    const a = parseArtifact(ptArtifact(), { kind: "theme" }) as LineageArtifact;
    const before = JSON.stringify(a);
    applyAdjacentMarks("prompt-tuning", a);
    expect(JSON.stringify(a)).toBe(before);
    expect(applyAdjacentMarks("low-rank-adaptation", a)).toBe(a);
    const noMatch = parseAdjacentConfig({
      themes: { "prompt-tuning": { nodes: [{ id: "openalex:W0", title: "X", kind: "other" }] } },
    });
    expect(applyAdjacentMarks("prompt-tuning", a, noMatch)).toBe(a);
  });

  it("leaves the published Prompt Tuning bytes unchanged (merge happens in memory)", () => {
    const path = join(__dirname, "../../../../data/published/themes/prompt-tuning/lineage.json");
    const bytes = readFileSync(path);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const parsed = parseArtifact(JSON.parse(bytes.toString("utf8")), { kind: "theme" });
    if (parsed === null) return; // the theme may be rebuilt / withdrawn; nothing to check
    expect(parsed.nodes.some((n) => "field_note" in n)).toBe(false); // the file never carries it
    const out = applyAdjacentMarks("prompt-tuning", parsed);
    expect(out.nodes.map((n) => n.id)).toEqual(parsed.nodes.map((n) => n.id));
    expect(out.edges).toBe(parsed.edges);
    const cfg = parseAdjacentConfig(curatedRaw).get("prompt-tuning");
    for (const id of marked(out)) expect(cfg?.has(id)).toBe(true);
    expect(createHash("sha256").update(readFileSync(path)).digest("hex")).toBe(sha);
  });
});

describe("隣接 badge on the card (a11y)", () => {
  function renderTree(slug: string) {
    const a = parseArtifact(ptArtifact(), { kind: "theme" }) as LineageArtifact;
    const shown = applyAdjacentMarks(slug, a);
    return render(<LineageTree artifact={shown} slug={slug} themeName="Prompt Tuning" />);
  }

  it("names the badge and the card for assistive tech, and explains it in the guide", () => {
    const { container } = renderTree("prompt-tuning");
    const card = container.querySelector(
      `button[data-node-card][data-node-id="${FLAN.id}"]`,
    ) as HTMLElement;
    expect(card).not.toBeNull();
    const badge = within(card).getByRole("img", {
      name: `隣接分野（${ADJACENT_KIND_JA.instruction_tuning}）: 人が読んで、このテーマの手法そのものではなく隣の分野の論文と判定`,
    });
    expect(badge.textContent).toBe("隣接");
    expect(badge.getAttribute("title")).toContain("隣接分野");
    expect(card.getAttribute("aria-label")).toContain("隣接分野の論文");
    const pplm = container.querySelector(
      `button[data-node-card][data-node-id="${PPLM.id}"]`,
    ) as HTMLElement;
    expect(
      within(pplm).getByRole("img", { name: /隣接分野（文脈内学習・プロンプト設計）/ }),
    ).toBeTruthy();
    // Unmarked nodes: no badge, unchanged accessible name.
    const seed = container.querySelector(
      `button[data-node-card][data-node-id="${SEED.id}"]`,
    ) as HTMLElement;
    expect(seed.querySelector('[data-badge="adjacent"]')).toBeNull();
    expect(seed.getAttribute("aria-label")).not.toContain("隣接");
    const other = container.querySelector(
      'button[data-node-card][data-node-id="openalex:W4281483047"]',
    );
    expect(other?.querySelector('[data-badge="adjacent"]')).toBeNull();
    expect(container.querySelector("[data-adjacent-legend]")?.textContent).toContain(
      "家系図からは外していません",
    );
  });

  it("a theme without curated marks shows no badge and no legend line", () => {
    const { container } = renderTree("low-rank-adaptation");
    expect(container.querySelector('[data-badge="adjacent"]')).toBeNull();
    expect(container.querySelector("[data-adjacent-legend]")).toBeNull();
    expect(screen.queryByRole("img", { name: /隣接分野/ })).toBeNull();
  });
});
