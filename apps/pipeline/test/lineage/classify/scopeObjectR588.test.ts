/**
 * #588 type 5 (owner decision D8:A, design 41 R2-31 narrowed): the R2-31
 * scope build-on (“While X …, our <application> of …” → extends) only holds
 * when the object of “our <application> of” is what the while-clause says
 * the cited work uses (Shazeer et al. <- Eigen et al.: “two stacked MoEs …
 * our convolutional application of the MoE”, audited Mixture-of-Experts,
 * unchanged). With a different object the pair is neither a build-on nor a
 * targeted contrast: strong may only become non-strong.
 */
import { describe, expect, it } from "vitest";
import {
  classifyS2Pair,
  type PairSignals,
  v1RelationFor,
} from "../../../src/lineage/classify/apiRelations.js";

const vaswani = {
  title: "Attention Is All You Need",
  authors: ["Ashish Vaswani", "Noam Shazeer"],
  year: 2017,
};

function rel(contexts: string[], extra: Partial<PairSignals> = {}) {
  const r = classifyS2Pair({
    found: true,
    intents: ["methodology"],
    contexts,
    isInfluential: true,
    cited: vaswani,
    citingTitle: "Rotary Position Embeddings for Long-Context Transformers",
    ...extra,
  });
  return {
    r,
    v1: v1RelationFor(r.relation, { contrast: r.contrast, targetsCited: r.singleTarget }),
  };
}

const DIFFERENT =
  "While Vaswani et al. (2017) use sinusoidal position encodings, our use of rotary embeddings allows the model to extrapolate to longer sequences.";

describe("#588 type 5: the scope build-on needs a shared object", () => {
  it("Shazeer <- Eigen (audited MoE) stays extends", () => {
    const { v1, r } = rel(
      [
        "While Eigen et al. (2013) uses two stacked MoEs allowing for two sets of gating decisions, our convolutional application of the MoE allows for different gating decisions at each position in the text.",
      ],
      {
        cited: {
          title: "Learning Factored Representations in a Deep Mixture of Experts",
          authors: ["David Eigen", "Marc'Aurelio Ranzato", "Ilya Sutskever"],
          year: 2013,
        },
        citingTitle:
          "Outrageously Large Neural Networks: The Sparsely-Gated Mixture-of-Experts Layer",
      },
    );
    expect(v1).toBe("extends");
    expect(r.rule).toBe("phrase_build");
  });

  it("a different object (“our use of rotary embeddings”) is not strong", () => {
    const { v1, r } = rel([DIFFERENT]);
    expect(v1).toBe("baseline_only");
    expect(r.relation).toBe("compares_with");
    expect(r.rule).toBe("phrase_compare");
    expect(r.contrast).toBe(false);
    expect(r.evidence).toBe(DIFFERENT);
  });

  it("strict: the abstract is not consulted after the demotion", () => {
    const { v1 } = rel([DIFFERENT], {
      citingAbstract:
        "We build on the Transformer of Vaswani et al. and propose rotary position embeddings.",
    });
    expect(v1).toBe("baseline_only");
  });

  it("an explicit contrast elsewhere in the pair still wins (unchanged R2-31 exception)", () => {
    const { v1 } = rel([
      DIFFERENT,
      "Unlike Vaswani et al. (2017), we do not add position information to the token embeddings.",
    ]);
    expect(v1).toBe("contrasts");
  });

  it("a shared object written in the plural / singular still reads as a build-on", () => {
    const { v1 } = rel(
      [
        "Whereas Raffel et al. (2020) apply the text-to-text framework to English tasks only, our multilingual application of the text-to-text framework covers 101 languages.",
      ],
      {
        cited: {
          title:
            "Exploring the Limits of Transfer Learning with a Unified Text-to-Text Transformer",
          authors: ["Colin Raffel", "Noam Shazeer"],
          year: 2020,
        },
        citingTitle: "mT5: A Massively Multilingual Pre-trained Text-to-Text Transformer",
      },
    );
    expect(v1).toBe("extends");
  });
});
