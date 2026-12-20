/**
 * R2-74 (#592): the citation-function table (design §1.1) and its helpers.
 */
import {
  CITATION_FUNCTION_TIERS,
  CITATION_FUNCTIONS,
  relationForCitationFunction,
  writeCitationFunction,
} from "@paperpilot/core/citation-function";
import { describe, expect, it } from "vitest";
import {
  API_RELATIONS,
  type ApiRelation,
  CUE_RULES,
  classifyS2Pair,
  type V1MappedRelation,
} from "../../../src/lineage/classify/apiRelations.js";
import {
  type CitationRuleInput,
  canonicalIntents,
  citationBasisFor,
  citationDetailEnabled,
  citationDetailFor,
  citationFunctionFor,
  knownIntents,
  NON_CUE_RULES,
  sha256Hex,
} from "../../../src/lineage/classify/citationFunction.js";

const MAPPED: V1MappedRelation[] = ["extends", "contrasts", "baseline_only"];

describe("citationFunctionFor (design §1.1 table)", () => {
  it("maps every rule id classifyS2Pair can emit (cue + non-cue), except the no-edge ones", () => {
    const rules = [...CUE_RULES, ...NON_CUE_RULES];
    const mappedRules = new Set<string>();
    for (const rule of rules) {
      for (const relation of API_RELATIONS) {
        for (const mapped of MAPPED) {
          if (citationFunctionFor({ rule, relation }, mapped) !== null) mappedRules.add(rule);
        }
      }
    }
    expect(rules.filter((r) => !mappedRules.has(r)).sort()).toEqual([
      "s2_no_context",
      "s2_pair_missing",
    ]);
  });

  it("follows the table", () => {
    const f = (rule: string, relation: ApiRelation, mapped: V1MappedRelation) =>
      citationFunctionFor({ rule, relation }, mapped);
    expect(f("phrase_build", "builds_on", "extends")).toBe("builds_on");
    expect(f("abstract_build", "builds_on", "extends")).toBe("builds_on");
    expect(f("phrase_contrast", "compares_with", "contrasts")).toBe("contrasts");
    expect(f("abstract_contrast", "compares_with", "contrasts")).toBe("contrasts");
    expect(f("phrase_usage", "uses_resource", "baseline_only")).toBe("uses_resource");
    expect(f("phrase_resource", "uses_resource", "baseline_only")).toBe("uses_resource");
    expect(f("phrase_protocol", "uses_resource", "baseline_only")).toBe("follows_setup");
    expect(f("phrase_protocol", "compares_with", "baseline_only")).toBe("compares");
    expect(f("phrase_compare", "compares_with", "baseline_only")).toBe("compares");
    expect(f("phrase_ablation", "compares_with", "baseline_only")).toBe("compares");
    expect(f("table_row", "compares_with", "baseline_only")).toBe("compares");
    expect(f("phrase_contrast", "compares_with", "baseline_only")).toBe("mentions");
    expect(f("context_no_cue", "background", "baseline_only")).toBe("mentions");
    expect(f("intent_methodology_influential", "background", "baseline_only")).toBe("mentions");
    expect(f("citing_survey", "background", "baseline_only")).toBe("surveyed");
    expect(f("intent_result", "compares_with", "baseline_only")).toBe("s2_result");
  });

  it("never labels a combination the table does not name (fail closed)", () => {
    // The synthetic downgrade of `baseline_with_hint` (build rule on a
    // compares_with baseline) and unknown rule ids get no label.
    expect(
      citationFunctionFor({ rule: "phrase_build", relation: "compares_with" }, "baseline_only"),
    ).toBeNull();
    expect(
      citationFunctionFor({ rule: "phrase_compare", relation: "compares_with" }, "extends"),
    ).toBeNull();
    expect(
      citationFunctionFor({ rule: "brand_new_rule", relation: "background" }, "baseline_only"),
    ).toBeNull();
  });

  it("only ever returns a function whose relation is the mapping it was given", () => {
    for (const rule of [...CUE_RULES, ...NON_CUE_RULES]) {
      for (const relation of API_RELATIONS) {
        for (const mapped of MAPPED) {
          const fn = citationFunctionFor({ rule, relation }, mapped);
          if (fn !== null) expect(relationForCitationFunction(fn)).toBe(mapped);
        }
      }
    }
    expect(CITATION_FUNCTIONS).toHaveLength(9);
  });
});

describe("citation basis, intents, detail", () => {
  const r = (o: Partial<{ rule: string; cue: boolean; fromAbstract: boolean }>) => ({
    rule: "context_no_cue",
    cue: false,
    fromAbstract: false,
    ...o,
  });

  it("says what the label rests on", () => {
    expect(citationBasisFor(r({}), "a sentence", "semantic_scholar")).toBe("sentence");
    expect(citationBasisFor(r({ fromAbstract: true, cue: true }), "s", "semantic_scholar")).toBe(
      "abstract_sentence",
    );
    expect(citationBasisFor(r({ cue: true }), "s", "arxiv_html")).toBe("arxiv_html_sentence");
    expect(citationBasisFor(r({ cue: true }), null, "semantic_scholar")).toBe(
      "sentence_unquotable",
    );
    expect(citationBasisFor(r({ rule: "intent_result" }), "s", "semantic_scholar")).toBe(
      "s2_intent",
    );
    expect(citationBasisFor(r({}), null, "semantic_scholar")).toBe("none");
  });

  it("keeps only documented S2 intents, deduplicated and lower-cased", () => {
    expect(knownIntents(["Methodology", "result", "novelty", "methodology"])).toEqual([
      "methodology",
      "result",
    ]);
    expect(knownIntents([])).toEqual([]);
  });

  it("hashes exactly the quoted text, and only for a sentence basis", () => {
    const d = citationDetailFor(
      { relation: "uses_resource", rule: "phrase_protocol", cue: true, fromAbstract: false },
      "baseline_only",
      { intents: ["methodology", "x"], isInfluential: null },
      "We follow the X benchmark protocol [3].",
    );
    expect(d).toEqual({
      function: "follows_setup",
      basis: "sentence",
      rule: "phrase_protocol",
      intents: ["methodology"],
      influential: null,
      quote_sha256: sha256Hex("We follow the X benchmark protocol [3]."),
    });
    // S2's own intent decides an `intent_result` label: no quote hash.
    expect(
      citationBasisFor(
        { rule: "intent_result", cue: false, fromAbstract: false },
        "Some [3].",
        "semantic_scholar",
      ),
    ).toBe("s2_intent");
  });

  it("R2-78b: never writes a function the tier table marks write: false", () => {
    const usage = citationDetailFor(
      { relation: "uses_resource", rule: "phrase_usage", cue: true, fromAbstract: false },
      "baseline_only",
      { intents: [], isInfluential: null },
      "We use the X benchmark [3].",
    );
    expect(usage).toBeNull();
    const s2 = citationDetailFor(
      {
        relation: "compares_with",
        rule: "intent_result",
        cue: false,
        fromAbstract: false,
        evidence: "Our results are better than those of [3].",
      },
      "baseline_only",
      { intents: ["result"], isInfluential: false },
      "Our results are better than those of [3].",
    );
    expect(s2).toBeNull();
    for (const fn of CITATION_FUNCTIONS) {
      if (writeCitationFunction(fn)) continue;
      expect(CITATION_FUNCTION_TIERS[fn].tier).toBe("hide");
    }
  });

  it("is on by default and off only for PAPERPILOT_CITATION_DETAIL=off", () => {
    expect(citationDetailEnabled({})).toBe(true);
    expect(citationDetailEnabled({ PAPERPILOT_CITATION_DETAIL: "on" })).toBe(true);
    expect(citationDetailEnabled({ PAPERPILOT_CITATION_DETAIL: " OFF " })).toBe(false);
  });
});

// #778: Semantic Scholar returns the same intents in a different order on
// every request, so a rebuild moved `citation.intents` (and nothing else).
// The written detail and every rule read the intents as a set.
describe("#778: S2 intents in a fixed order", () => {
  // The three orders one flash-attention rebuild actually returned.
  const ORDERS = [
    ["methodology", "background", "result"],
    ["result", "background", "methodology"],
    ["result", "methodology", "background"],
  ];
  const SORTED = ["background", "methodology", "result"];
  const CONTEXT_NO_CUE: CitationRuleInput = {
    relation: "background",
    rule: "context_no_cue",
    cue: false,
    fromAbstract: false,
  };

  it("canonicalIntents: every string once, ascending; null, an absent list and an empty list stay what they are", () => {
    expect(canonicalIntents(["result", "background", "methodology"])).toEqual(SORTED);
    expect(canonicalIntents(["b", "a", "b"])).toEqual(["a", "b"]);
    expect(canonicalIntents([])).toEqual([]);
    expect(canonicalIntents(null)).toBeNull();
    expect(canonicalIntents(undefined)).toBeNull();
    // Not a list at all is "no intents", never an error (fail closed).
    expect(canonicalIntents("methodology")).toBeNull();
  });

  it("knownIntents returns the same list whatever order S2 answers in", () => {
    for (const order of ORDERS) expect(knownIntents(order)).toEqual(SORTED);
    expect(knownIntents(["Result", "result", "Background"])).toEqual(["background", "result"]);
  });

  it("citationDetailFor writes the same citation (label, rule, intents, quote hash) for every order", () => {
    const quote = "Prior work such as [3] uses a transformer.";
    const details = ORDERS.map((intents) =>
      citationDetailFor(CONTEXT_NO_CUE, "baseline_only", { intents, isInfluential: null }, quote),
    );
    for (const detail of details) expect(detail).toEqual(details[0]);
    expect(details[0]).toEqual({
      function: "mentions",
      basis: "sentence",
      rule: "context_no_cue",
      intents: SORTED,
      influential: null,
      quote_sha256: sha256Hex(quote),
    });
  });

  it("classifyS2Pair's rule, relation, confidence and evidence do not depend on the order", () => {
    const results = ORDERS.map((intents) =>
      classifyS2Pair({
        found: true,
        intents,
        contexts: ["We build on the method of [3]."],
        isInfluential: true,
      }),
    );
    for (const result of results) expect(result).toEqual(results[0]);
    // Rule set v3 reads `result` before `methodology` + influential; the
    // rule itself is not what this test is about — the order is.
    expect(results[0]?.rule).toBe("intent_result");
  });
});
