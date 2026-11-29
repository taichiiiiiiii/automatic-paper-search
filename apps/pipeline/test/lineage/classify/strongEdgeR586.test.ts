/**
 * #586: three error types found by reading the strong relations of the
 * published “Prompt Tuning” lineage. Each wrong sentence is no longer a
 * strong relation; each near-identical correct sentence still is.
 */
import { describe, expect, it } from "vitest";
import { classifyS2Pair, v1RelationFor } from "../../../src/lineage/classify/apiRelations.js";
import { namedOnlyInAuthorYearGroup } from "../../../src/lineage/classify/citedTarget.js";

const LESTER = {
  title: "The Power of Scale for Parameter-Efficient Prompt Tuning",
  year: 2021,
  authors: ["Brian Lester", "Rami Al-Rfou", "Noah Constant"],
};

function relationOf(
  cited: { title: string; year: number; authors: string[] },
  citing: string,
  sentence: string,
): string {
  const r = classifyS2Pair({
    found: true,
    intents: [],
    contexts: [sentence],
    isInfluential: false,
    citingTitle: citing,
    citingSurvey: false,
    cited: cited as never,
    citingAbstract: null,
  });
  return (
    v1RelationFor(r.relation, { contrast: r.contrast, targetsCited: r.singleTarget }) ??
    "baseline_only"
  );
}

describe("#586 strong-relation precision", () => {
  it("‘a variant of the T5 … model (Raffel; Lester)’ is usage of T5, not an extension of Lester", () => {
    const s =
      "We then train a variant of the T5 encoder-decoder model (Raffel et al., 2020; Lester et al., 2021) on a subset of the tasks.";
    expect(relationOf(LESTER, "Multitask Prompted Training", s)).toBe("baseline_only");
  });

  it("‘extends X’ stays an extension when X is the one cited work", () => {
    const s =
      "Our approach extends Lester et al. (2021), which tunes soft prompts on a frozen model.";
    expect(relationOf(LESTER, "Some Prompt Paper", s)).toBe("extends");
  });

  it("‘While we confirm X’s finding …, we also find …’ agrees; it is not a contrast", () => {
    const sanh = {
      title: "Multitask Prompted Training Enables Zero-Shot Task Generalization",
      year: 2022,
      authors: ["Victor Sanh"],
    };
    const s =
      "While we confirm Sanh et al. (2021)’s finding that instruction tuning improves robustness, we also find that instruction-tuned models can be too robust.";
    expect(relationOf(sanh, "Do Prompt-Based Models Really Understand", s)).toBe("baseline_only");
  });

  it("two values of one setting (9 vs 12 layers) are not a different method", () => {
    const maple = {
      title: "MaPLe: Multi-modal Prompt Learning",
      year: 2023,
      authors: ["Muhammad Uzair Khattak"],
    };
    const s =
      "While previous works like MaPLe [6] have shown the best results with 9 prompt layers, we observe that adding prompts on all 12 layers leads to the best accuracy.";
    expect(relationOf(maple, "Consistency-guided Prompt Learning", s)).toBe("baseline_only");
  });

  it("a real method contrast with one number each is still a contrast", () => {
    const prefix = {
      title: "Prefix-Tuning: Optimizing Continuous Prompts for Generation",
      year: 2021,
      authors: ["Xiang Lisa Li", "Percy Liang"],
    };
    const s =
      "While this is longer than the default 10-token prefix used by Li and Liang (2021), our method still uses fewer task-specific parameters, as we only tune the input layer, as opposed to overwriting activations in all network layers.";
    expect(relationOf(prefix, "The Power of Scale", s)).toBe("contrasts");
  });

  it("namedOnlyInAuthorYearGroup: only a group of two or more works, only by surname", () => {
    const id = { aliases: ["the power of scale"], surname: "lester", marker: null };
    expect(
      namedOnlyInAuthorYearGroup("a variant of T5 (Raffel et al., 2020; Lester et al., 2021)", id),
    ).toBe(true);
    expect(
      namedOnlyInAuthorYearGroup(
        "see Lester et al. (2021) and (Raffel et al., 2020; Lester et al., 2021)",
        id,
      ),
    ).toBe(false);
    expect(namedOnlyInAuthorYearGroup("as in (Lester et al., 2021)", id)).toBe(false);
    expect(
      namedOnlyInAuthorYearGroup(
        "the power of scale (Raffel et al., 2020; Lester et al., 2021)",
        id,
      ),
    ).toBe(false);
    expect(
      namedOnlyInAuthorYearGroup("(Raffel et al., 2020; Lester et al., 2021)", {
        ...id,
        surname: null,
      }),
    ).toBe(false);
  });
});
