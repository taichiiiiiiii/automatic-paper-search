// #638: every pipeline surname reader treats "Family, Given" like "Given
// Family". Synthetic nodes only (never assert the shape of live published
// data: a rebuild may normalise it).
import { describe, expect, it } from "vitest";
import { authorOverlap, surnameKey } from "../../../src/catalog/abstractReplacements.js";
import { isAcronymVersionIncrement } from "../../../src/lineage/classify/classify.js";
import type { ThemeGraphNode } from "../../../src/lineage/shared/node.js";
import type { BibEntry } from "../../../src/lineage/theme/arxivHtml.js";
import { matchBibEntry } from "../../../src/lineage/theme/arxivHtml.js";
import { pickVenue } from "../../../src/lineage/theme/dblpVenues.js";
import { authorSurnames } from "../../../src/lineage/theme/dedup.js";
import { ownerMatchesAuthors } from "../../../src/lineage/theme/github.js";
import { correctNodeIdentity } from "../../../src/lineage/theme/s2CitationCounts.js";

describe("comma-form author names (#638)", () => {
  it("dedup: both name orders give one surname set", () => {
    expect([...authorSurnames(["Fu, Yicheng", "Xiao Liu"])]).toEqual(["fu", "liu"]);
    expect([...authorSurnames(["Yicheng Fu", { name: "Liu, Xiao" }])]).toEqual(["fu", "liu"]);
    expect([...authorSurnames(["Hamilton, William L."])]).toEqual(["hamilton"]);
  });

  it("arxivHtml: the first author's surname confirms a short-title bib match", () => {
    const bibs: BibEntry[] = [
      {
        key: "bib.bib1",
        text: "T. Dao, D. Y. Fu. FlashAttention. NeurIPS 2022.",
        arxiv: [],
        dois: [],
      },
      { key: "bib.bib2", text: "A. Other. Unrelated work. 2021.", arxiv: [], dois: [] },
    ];
    const cited = { title: "FlashAttention", authors: ["Dao, Tri", "Daniel Y. Fu"] };
    expect(matchBibEntry(bibs, cited)).toEqual({ key: "bib.bib1", how: "title" });
  });

  it("dblpVenues: an all-comma author list still matches DBLP's natural order", () => {
    const node = {
      title: "A Comprehensive Survey on Graph Neural Networks",
      year: 2020,
      authors: ["Wu, Z", "Pan, S", "Chen, F"],
    };
    const rec = {
      key: "journals/tnn/WuPCLZY21",
      title: "A Comprehensive Survey on Graph Neural Networks.",
      venue: "IEEE Trans. Neural Networks Learn. Syst.",
      year: 2021,
      authors: ["Zonghan Wu", "Shirui Pan", "Fengwen Chen 0001"],
    };
    expect(pickVenue(node, [rec])?.key).toBe("journals/tnn/WuPCLZY21");
  });

  it("s2CitationCounts: comma-form authors are not replaced as foreign", () => {
    const node = {
      id: "openalex:W1",
      title: "A Comprehensive Survey on Graph Neural Networks",
      authors: ["Wu, Z", "Pan, S", "Chen, F"],
      doi: "10.1109/tnnls.2020.2978386",
    } as unknown as ThemeGraphNode;
    const changed = correctNodeIdentity(node, {
      t: "A Comprehensive Survey on Graph Neural Networks",
      a: ["Zonghan Wu", "Shirui Pan", "Fengwen Chen"],
    });
    expect(changed).toEqual([]);
    expect(node.authors).toEqual(["Wu, Z", "Pan, S", "Chen, F"]);
    expect(node.doi).toBe("10.1109/tnnls.2020.2978386");
  });

  it("s2CitationCounts: punctuation variants of a surname still match", () => {
    // Keys join hyphen/apostrophe parts, so "Cohen-Or" (or U+2010
    // "Murray‐Smith", U+2019 "O’Donoghue") matches S2's "CohenOr" /
    // "Murray-Smith" / "O'Donoghue" and the authors are not replaced.
    for (const [mine, theirs] of [
      ["Daniel Cohen-Or", "Daniel CohenOr"],
      ["Cohen-Or, Daniel", "Daniel Cohen\u2013Or"],
      ["Roderick Murray\u2010Smith", "Roderick Murray-Smith"],
      ["Brendan O\u2019Donoghue", "Brendan O'Donoghue"],
      ["Daumé III, Hal", "Hal Daumé"],
    ] as const) {
      const node = {
        id: "openalex:W2",
        title: "A Paper Title About Shapes",
        authors: [mine],
        doi: "10.1/x",
      } as unknown as ThemeGraphNode;
      expect(
        correctNodeIdentity(node, { t: "A Paper Title About Shapes", a: [theirs] }),
        mine,
      ).toEqual([]);
      expect(node.authors).toEqual([mine]);
    }
    // A genuinely different author list is still replaced.
    const other = {
      id: "openalex:W3",
      title: "A Paper Title About Shapes",
      authors: ["Daniel Cohen-Or"],
    } as unknown as ThemeGraphNode;
    expect(
      correctNodeIdentity(other, { t: "A Paper Title About Shapes", a: ["Ada Lovelace"] }),
    ).toEqual(["authors"]);
  });

  it("classify: shared authors of an acronym version count across name orders", () => {
    const parent = {
      title: "PVT: Pyramid Vision Transformer",
      year: 2021,
      authors: ["Wenhai Wang", "Enze Xie"],
    };
    const child = {
      title: "PVT v2: Improved Baselines with Pyramid Vision Transformer",
      year: 2022,
      authors: ["Wang, Wenhai", "Xie, Enze"],
    };
    expect(isAcronymVersionIncrement(parent, child)).toBe(true);
  });

  it("github: the owner handle matches the surname of a comma-form name", () => {
    expect(ownerMatchesAuthors("Dao-AILab/flash-attention", ["Dao, Tri"])).toBe(true);
    expect(ownerMatchesAuthors("Dao-AILab/flash-attention", ["Tri Dao"])).toBe(true);
    expect(ownerMatchesAuthors("someone/flash-attention", ["Dao, Tri"])).toBe(false);
  });

  it("abstractReplacements: surname keys and overlap ignore the name order", () => {
    expect(surnameKey("Dao, Tri")).toBe("dao");
    expect(surnameKey("Tri Dao")).toBe("dao");
    expect(authorOverlap(["Dao, Tri", "Fu, Daniel Y."], ["Tri Dao", "Daniel Y. Fu"])).toBe(1);
    // Hyphen/apostrophe parts are joined, as before #638.
    expect(surnameKey("Daniel Cohen-Or")).toBe("cohenor");
    expect(surnameKey("O’Donoghue, Brendan")).toBe("odonoghue");
    expect(authorOverlap(["Daniel Cohen-Or"], ["Daniel CohenOr"])).toBe(1);
  });
});
