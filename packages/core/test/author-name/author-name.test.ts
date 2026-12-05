import { describe, expect, it } from "vitest";
import {
  authorFamilyName,
  authorGivenInitial,
  authorNameText,
  authorSurnameKey,
  parseAuthorName,
} from "../../src/author-name/index.js";

// Comma-form names sampled from published theme lineages (#638: 79 of
// 703 nodes carry at least one): flash-attention, graph-neural-network,
// mixture-of-experts, chain-of-thought-prompting, prompt-tuning,
// retrieval-augmented-generation, contrastive-learning.
const COMMA_FORM: [string, string, string][] = [
  ["Dao, Tri", "Dao", "dao"],
  ["Shah, Jay", "Shah", "shah"],
  ["Hamilton, William L.", "Hamilton", "hamilton"],
  ["Wu, Z", "Wu", "wu"],
  ["Casanova, A", "Casanova", "casanova"],
  ["Tong, Simon", "Tong", "tong"],
  ["Wei, Jason", "Wei", "wei"],
  ["Fu, Yicheng", "Fu", "fu"],
  ["Yao, Shunyu", "Yao", "yao"],
  ["Es, Shahul", "Es", "es"],
  ["Wang, Tongzhou", "Wang", "wang"],
  ["Köpf, Andreas", "Köpf", "kopf"],
  ["Lin, Bill Yuchen", "Lin", "lin"],
  ["Brown, Tom B.", "Brown", "brown"],
];

describe("author-name (#638)", () => {
  it.each(COMMA_FORM)("reads the family name of %s", (name, family, key) => {
    expect(authorFamilyName(name)).toBe(family);
    expect(authorSurnameKey(name)).toBe(key);
  });

  it("gives the same key for both name orders", () => {
    for (const [a, b] of [
      ["Dao, Tri", "Tri Dao"],
      ["Hamilton, William L.", "William L. Hamilton"],
      ["Fu, Yicheng", "Yicheng Fu"],
      ["Wu, Z", "Z. Wu"],
      ["Veličković, Petar", "Petar Veličković"],
      ["van der Maaten, Laurens", "Laurens van der Maaten"],
    ]) {
      expect(authorSurnameKey(a)).toBe(authorSurnameKey(b));
      expect(authorGivenInitial(a)).toBe(authorGivenInitial(b));
    }
  });

  it("reads natural order, middle initials and accents", () => {
    expect(parseAuthorName("Tri Dao")).toEqual({ given: "Tri", family: "Dao", suffix: "" });
    expect(parseAuthorName("Daniel Y. Fu")).toEqual({
      given: "Daniel Y.",
      family: "Fu",
      suffix: "",
    });
    expect(authorSurnameKey("Petar Veličković")).toBe("velickovic");
    expect(authorFamilyName("Petar Veličković")).toBe("Veličković");
    expect(authorFamilyName("Yann LeCun")).toBe("LeCun");
    expect(authorFamilyName("yann lecun")).toBe("lecun");
    expect(authorFamilyName("OpenAI")).toBe("OpenAI");
  });

  it("keeps lowercase particles with the family name", () => {
    expect(authorFamilyName("Laurens van der Maaten")).toBe("van der Maaten");
    expect(authorFamilyName("Aäron van den Oord")).toBe("van den Oord");
    expect(authorFamilyName("Ludwig von Mises")).toBe("von Mises");
    expect(authorFamilyName("Luis da Silva")).toBe("da Silva");
    expect(authorFamilyName("Maria de la Cruz")).toBe("de la Cruz");
    expect(authorSurnameKey("Aäron van den Oord")).toBe("oord");
    // A capitalised "Van" is a given/family word, not a particle.
    expect(authorFamilyName("Vincent Van Gogh")).toBe("Gogh");
  });

  it("skips generational suffixes", () => {
    expect(parseAuthorName("John Smith Jr.")).toEqual({
      given: "John",
      family: "Smith",
      suffix: "Jr.",
    });
    expect(parseAuthorName("John Smith, Jr.")).toEqual({
      given: "John",
      family: "Smith",
      suffix: "Jr.",
    });
    expect(parseAuthorName("Smith, Jr., John")).toEqual({
      given: "John",
      family: "Smith",
      suffix: "Jr.",
    });
    expect(authorFamilyName("Henry Ford III")).toBe("Ford");
    // "Ii" is a Japanese surname, not the numeral.
    expect(authorFamilyName("Naoki Ii")).toBe("Ii");
  });

  it("accepts S2-shape objects and rejects non-names", () => {
    expect(authorNameText({ name: "Dao, Tri" })).toBe("Dao, Tri");
    expect(authorSurnameKey({ name: "Dao, Tri" })).toBe("dao");
    expect(parseAuthorName("")).toBeNull();
    expect(parseAuthorName("   ")).toBeNull();
    expect(parseAuthorName(null)).toBeNull();
    expect(parseAuthorName({ name: 3 })).toBeNull();
    expect(authorSurnameKey(undefined)).toBe("");
    expect(authorGivenInitial("Dao")).toBe("");
    expect(authorGivenInitial("Dao, Tri")).toBe("t");
  });

  it("joins hyphen, dash and apostrophe parts in the surname key", () => {
    // Joining (not splitting) keeps punctuation variants of one name on
    // one key: "Cohen-Or" vs "CohenOr", "O’Donoghue" vs "O'Donoghue".
    for (const [name, key] of [
      ["Daniel Cohen-Or", "cohenor"],
      ["Daniel CohenOr", "cohenor"],
      ["Cohen-Or, Daniel", "cohenor"],
      ["Daniel Cohen\u2010Or", "cohenor"],
      ["Daniel Cohen\u2011Or", "cohenor"],
      ["Daniel Cohen\u2012Or", "cohenor"],
      ["Daniel Cohen\u2013Or", "cohenor"],
      ["Brendan O\u2019Donoghue", "odonoghue"],
      ["Brendan O'Donoghue", "odonoghue"],
      ["O\u2019Donoghue, Brendan", "odonoghue"],
      ["Roderick Murray\u2010Smith", "murraysmith"],
      ["Roderick Murray-Smith", "murraysmith"],
      ["Jean-Baptiste Alayrac", "alayrac"],
      ["Aäron van den Oord", "oord"],
    ] as const) {
      expect(authorSurnameKey(name), name).toBe(key);
    }
    // Display keeps the punctuation.
    expect(authorFamilyName("Daniel Cohen-Or")).toBe("Cohen-Or");
  });

  it("drops a generational suffix from the family segment of the comma form", () => {
    expect(parseAuthorName("Daumé III, Hal")).toEqual({
      given: "Hal",
      family: "Daumé",
      suffix: "III",
    });
    expect(authorSurnameKey("Daumé III, Hal")).toBe("daume");
    expect(authorSurnameKey("Hal Daumé III")).toBe("daume");
    expect(authorSurnameKey("Smith Jr., John")).toBe("smith");
    expect(authorSurnameKey("King Sr, Martin")).toBe("king");
    expect(authorSurnameKey("Ford IV, Henry")).toBe("ford");
    expect(authorSurnameKey("Gates II, Bill")).toBe("gates");
    // A lone suffix-looking family segment stays the family name.
    expect(authorFamilyName("III, Hal")).toBe("III");
    // "Ii" is a surname, not the numeral, in the comma form too.
    expect(authorSurnameKey("Ii, Naoki")).toBe("ii");
  });

  it("treats a leading comma or empty family as natural order", () => {
    expect(authorFamilyName(", Tri")).toBe("Tri");
    expect(authorFamilyName("Tri Dao,")).toBe("Dao");
  });
});
