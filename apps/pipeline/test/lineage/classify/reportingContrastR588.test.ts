/**
 * #588 (D8:A) SSM error type: a sentence saying the citing paper's evaluation
 * numbers differ from those REPORTED by the cited paper (“We use the
 * non-normalized HellaSwag evaluation results in this paper, which differs
 * from those in [9]”) compares how results are reported, not the method. It
 * must not be a strong `contrasts` (BlackMamba ← Mamba). The five published
 * method contrasts that also say “differ(s) / different from” stay strong
 * (design 41 R2-73c). The rule is kept narrow (Opus review of #664): method
 * contrasts about scores, metrics, how something is computed, or a bare
 * “evaluation setup” are pinned below as must-stay-strong.
 */
import { describe, expect, it } from "vitest";
import { classifyS2Pair, v1RelationFor } from "../../../src/lineage/classify/apiRelations.js";

type Paper = { title: string; year: number; authors: string[] };

const MAMBA: Paper = {
  title: "Mamba: Linear-Time Sequence Modeling with Selective State Spaces",
  year: 2023,
  authors: ["Albert Gu", "Tri Dao"],
};
const NERF: Paper = {
  title: "NeRF: Representing Scenes as Neural Radiance Fields for View Synthesis",
  year: 2020,
  authors: ["Ben Mildenhall", "Pratul P. Srinivasan", "Matthew Tancik"],
};
const NOISE: Paper = {
  title: "The Power of Noise: Redefining Retrieval for RAG Systems",
  year: 2024,
  authors: ["Florin Cuconasu", "Giovanni Trappolini", "Federico Siciliano"],
};
const ADALORA: Paper = {
  title: "AdaLoRA: Adaptive Budget Allocation for Parameter-Efficient Fine-Tuning",
  year: 2023,
  authors: ["Qingru Zhang", "Minshuo Chen", "Alexander Bukharin"],
};
const SIMCSE: Paper = {
  title: "SimCSE: Simple Contrastive Learning of Sentence Embeddings",
  year: 2021,
  authors: ["Tianyu Gao", "Xingcheng Yao", "Danqi Chen"],
};
const FLASH: Paper = {
  title: "FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness",
  year: 2022,
  authors: ["Tri Dao", "Daniel Y. Fu", "Stefano Ermon"],
};
const PCL: Paper = {
  title: "Prototypical Contrastive Learning of Unsupervised Representations",
  year: 2020,
  authors: ["Junnan Li", "Pan Zhou", "Caiming Xiong"],
};

function relationOf(
  cited: Paper,
  citing: string,
  contexts: string[],
  extra: { intents?: string[]; isInfluential?: boolean } = {},
): string {
  const r = classifyS2Pair({
    found: true,
    intents: extra.intents ?? [],
    contexts,
    isInfluential: extra.isInfluential ?? false,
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

const BLACKMAMBA = "BlackMamba: Mixture of Experts for State-Space Models";
const HELLASWAG =
  "* We use the non-normalized HellaSwag evaluation results in this paper, which differs from those in [9] Forward";

describe("#588: a difference in how evaluation results are reported is not a contrast", () => {
  it("BlackMamba ← Mamba: the published sentence alone", () => {
    expect(relationOf(MAMBA, BLACKMAMBA, [HELLASWAG])).toBe("baseline_only");
  });

  it("BlackMamba ← Mamba: all S2 contexts of the pair (pooled)", () => {
    const contexts = [
      "The second way is to run the SSM across the whole sequence at once using the ’selective scan’ operation and kernel introduced by [9].",
      "For further reference on the implementation of the selective scan refer to [9].",
      "Note that the discretization for B does not follow Equation 4 in [9].",
      "However, recent implementations of recurrent and state-space models such as Mamba [9] and RWKV [10] have mapped these operations efficiently to GPU hardware via parallel scan kernels, thus enabling training of such novel architectures with efficiencies approaching that of well-optimized transformer…",
      "For more details on Mamba, please see Appendix C which describes in details the internal computations of a Mamba block as well as [9] and its associated codebase.",
      "The core insight is to utilize recurrence [17] or selective scan [9] to efficiently map the central recurrence to parallel GPU hardware.",
      "Notable recent examples of SSMs include Mamba [9], RWKV [10], and RetNet [14], all of which demonstrate efficient long-sequence training and inference, efficient implementations in CUDA, and competitive language modeling task performance to transformers with similar scaling properties.",
      "Mamba [9] is a recently released state-space model in line with these previous works which demonstrates strong performance comparable to transformers up to the 2.8B scale, as well as promising scaling laws.",
      HELLASWAG,
      "Some of the most promising candidate architectures are State Space Models (SSMs) [9], [10] and Mixture of Experts (MoE) [11], [12], [13].",
    ];
    expect(
      relationOf(MAMBA, BLACKMAMBA, contexts, {
        intents: ["result", "methodology", "background"],
        isInfluential: true,
      }),
    ).toBe("baseline_only");
  });

  it("‘differs from X in how results are reported / the evaluation protocol’", () => {
    expect(
      relationOf(MAMBA, "Some SSM Paper", [
        "Our numbers differ from Mamba [9] in how results are reported: we average over five seeds.",
      ]),
    ).toBe("baseline_only");
    expect(
      relationOf(MAMBA, "Some SSM Paper", [
        "The accuracies in Table 2 are different from the ones reported in [9] because of the evaluation protocol.",
      ]),
    ).toBe("baseline_only");
  });
});

describe("#588: published method contrasts with “differ(s) / different from” stay strong", () => {
  it("FastNeRF ← NeRF: differs in the structure of the implicit model", () => {
    expect(
      relationOf(NERF, "FastNeRF: High-Fidelity Neural Rendering at 200FPS", [
        "Our method differs from [27] in the structure of the implicit model, changing it in such a way that positional and directional components can be discretized and stored in sparse 3D grids.",
      ]),
    ).toBe("contrasts");
  });

  it("REAR ← The Power of Noise: different from works that ignore relevance", () => {
    expect(
      relationOf(
        NOISE,
        "REAR: A Relevance-Aware Retrieval-Augmented Framework for Open-Domain Question Answering",
        [
          "Different from previous works that ignore the relevance of document Cuconasu et al. (2024), we aim to integrate the relevance score of each document into LLMs to assess document reliabilities and subsequently guide the generation process.",
        ],
      ),
    ).toBe("contrasts");
  });

  it("SoRA ← AdaLoRA: differs from the preceding work", () => {
    expect(
      relationOf(ADALORA, "Sparse Low-rank Adaptation of Pre-trained Language Models", [
        "Inspired alike by SVD decomposition, our approach SoRA differs from the preceding work AdaLoRA (Zhang et al., 2023) in the following sense.",
      ]),
    ).toBe("contrasts");
  });

  it("TCL ← SimCSE: different from in-batch negatives", () => {
    expect(
      relationOf(SIMCSE, "Vision-Language Pre-Training with Triple Contrastive Learning", [
        "Different from [14] that uses in-batch negatives, we use the same negative text queue T̃ in Equation 1 instead.",
      ]),
    ).toBe("contrasts");
  });

  it("NCL ← PCL: unchanged by the rule (replay already baseline_only)", () => {
    // The replay of this published edge is baseline_only before and after
    // (marker group shared with other works); the new rule must not touch it.
    expect(
      relationOf(
        PCL,
        "Improving Graph Collaborative Filtering with Neighborhood-enriched Contrastive Learning",
        [
          "In this work, we apply the prototype learning technique to capture the semantic information, which is different from previous works from computer vision [14] and graph mining [11, 16, 38].",
        ],
      ),
    ).toBe("baseline_only");
  });
});

describe("#588: method contrasts the old, broader reporting rule over-captured stay strong", () => {
  const SYNTHETIC = "Some Efficient Attention Paper";
  it.each([
    "Our method differs from FlashAttention [9] in how the scores are computed: we use sparse attention scores.",
    "Our model differs from [9] in how scores are computed and normalized.",
    "Our approach differs from [9] in how the results are computed: we recompute the softmax in the backward pass.",
    "Our attention scores differ from those in [9] in that we normalize them per block.",
    "Our learned metric differs from those in [9] because it is trained end to end.",
    "Our ranking scores differ from the ones in [9] since we learn them from user feedback.",
    "Our method differs from [9] in the evaluation setup, using a novel IO-aware algorithm.",
  ])("%s", (sentence) => {
    expect(relationOf(FLASH, SYNTHETIC, [sentence])).toBe("contrasts");
  });
});
