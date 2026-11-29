/**
 * #588: error types 2, 3, 4 and 6 of the independent re-read of the published
 * strong relations (83 edges, precision 0.71). Each wrong sentence is no
 * longer a strong relation; each near-identical correct sentence still is.
 * Type 5 (“While X …, our application of …” read as extends, R2-31) and the
 * audited part of type 2 (“we use the “mean” variant of GraphSAGE”, R2-21;
 * “a variant of the VGAE model”) are pinned by human-audited labels and are
 * left as they are (design 41 R2-73).
 */
import { describe, expect, it } from "vitest";
import { classifyS2Pair, v1RelationFor } from "../../../src/lineage/classify/apiRelations.js";

type Paper = { title: string; year: number; authors: string[] };

const NERF: Paper = {
  title: "NeRF: Representing Scenes as Neural Radiance Fields for View Synthesis",
  year: 2020,
  authors: ["Ben Mildenhall", "Pratul P. Srinivasan", "Matthew Tancik"],
};
const MAMBA: Paper = {
  title: "Mamba: Linear-Time Sequence Modeling with Selective State Spaces",
  year: 2023,
  authors: ["Albert Gu", "Tri Dao"],
};
const S4D: Paper = {
  title: "On the Parameterization and Initialization of Diagonal State Space Models",
  year: 2022,
  authors: ["Albert Gu", "Karan Goel", "Ankit Gupta", "Christopher Ré"],
};
const PTUNING: Paper = {
  title: "GPT understands, too",
  year: 2021,
  authors: ["Xiao Liu", "Yanan Zheng", "Zhengxiao Du"],
};
const GRPO: Paper = {
  title: "DeepSeekMath: Pushing the Limits of Mathematical Reasoning in Open Language Models",
  year: 2024,
  authors: ["Zhihong Shao", "Peiyi Wang"],
};

function relationOf(cited: Paper, citing: string, sentence: string): string {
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

describe("#588 type 2: “variant / extended” describing an existing work", () => {
  it("‘the extended S6 layer used by Mamba’ describes Mamba's layer", () => {
    const s =
      "We consider two variants of the state-space layer: the linear SSM layer (of which S4 is a special case; Gu et al., 2022a) and the extended S6 layer used by Mamba (Gu & Dao, 2023).";
    expect(relationOf(MAMBA, "The Illusion of State in State-Space Models", s)).toBe(
      "baseline_only",
    );
  });

  it("‘we also show a diagonal variant of S4-LegS … introduced in’ is a compared baseline", () => {
    const s =
      "We also show a diagonal variant of S4-LegS called S4D-Inv introduced in (Gu et al., 2022b) which approximates S4-LegS, but is still worse.";
    expect(relationOf(S4D, "How to Train Your HiPPO", s)).toBe("baseline_only");
  });

  it("near miss: ‘we extended Mamba with …’ is still an extension", () => {
    const s = "We extended Mamba (Gu & Dao, 2023) with a bidirectional scan.";
    expect(relationOf(MAMBA, "Some SSM Paper", s)).toBe("extends");
  });

  it("near miss: ‘we propose a … variant of NeRF’ is still an extension", () => {
    const s = "In this work, we propose a generative variant of NeRF (Mildenhall et al., 2020).";
    expect(relationOf(NERF, "StyleNeRF", s)).toBe("extends");
  });

  it("near miss: ‘we employ a modified version of GRPO’ is the citing paper's own change", () => {
    const s =
      "We employ a modified version of Group Relative Policy Optimization (GRPO) (Shao et al., 2024) with recently proposed improvements.";
    expect(relationOf(GRPO, "MiMo", s)).toBe("extends");
  });

  it("left as is (R2-21, audited): ‘we use the “mean” variant of GraphSAGE’ stays a build cue", () => {
    const sage = {
      title: "Inductive Representation Learning on Large Graphs",
      year: 2017,
      authors: ["William L. Hamilton", "Rex Ying", "Jure Leskovec"],
    };
    const s =
      "We use the “mean” variant of GRAPHSAGE [16] and apply a DIFFPOOL layer after every two GRAPHSAGE layers in our architecture.";
    expect(relationOf(sage, "Hierarchical Graph Representation Learning", s)).toBe("extends");
  });
});

describe("#588 type 3: a contrast about a setting, a data requirement or a visualisation", () => {
  it("‘differs from Liu et al. (2021)'s tuned setting’ is a setting comparison", () => {
    const s =
      "In this work, all methods except for fine-tuning are conducted with frozen language model backbones, which accords with Lester et al. (2021)’s setting but differs from Liu et al. (2021)’s tuned setting.";
    expect(relationOf(PTUNING, "P-Tuning v2", s)).toBe("baseline_only");
  });

  it("near miss: ‘Unlike Liu et al. (2021), who insert prompts only at the input, we …’ stays a contrast", () => {
    const s =
      "Unlike Liu et al. (2021), who insert prompts only at the input, we add prompts to every layer.";
    expect(relationOf(PTUNING, "Some Prompt Paper", s)).toBe("contrasts");
  });

  it("‘we need more than one MLP’ (a method difference) is not a data requirement", () => {
    const nerf = {
      title: "NeRF: Representing Scenes as Neural Radiance Fields for View Synthesis",
      year: 2020,
      authors: ["Ben Mildenhall"],
    };
    const s = "Unlike NeRF [26], we need more than one MLP and propose a hierarchical design.";
    expect(relationOf(nerf, "Some Hierarchical NeRF", s)).not.toBe("baseline_only");
  });

  it("‘our method requires more training data’ is a data-requirement comparison", () => {
    const s =
      "While static neural radiance fields can achieve satisfactory quality with as few as 100 posed images [22], our method requires more training data.";
    expect(
      relationOf(NERF, "Dynamic Neural Radiance Fields for Monocular 4D Facial Avatar", s),
    ).toBe("baseline_only");
  });

  it("near miss: ‘While NeRF optimizes each scene from scratch, our method learns a prior’ stays a contrast", () => {
    const s =
      "While NeRF [22] optimizes each scene from scratch, our method learns a prior across scenes.";
    expect(relationOf(NERF, "Some Sparse-View Paper", s)).toBe("contrasts");
  });

  it("‘Unlike NeRF that visualizes …, we use the median depth’ is about the visualisation", () => {
    const s =
      "Unlike NeRF[39] that visualizes the expected ray termination distance, we use the median depth termination distance, which we found to be less biased by residual density in free space (see Fig. 9).";
    expect(relationOf(NERF, "Nerfies: Deformable Neural Radiance Fields", s)).toBe("baseline_only");
  });

  it("near miss: an input-design contrast stays a contrast", () => {
    const s =
      "Unlike (Mildenhall et al., 2020), which also use a positional encoding of the viewing direction, we only use the 3D location as input, inferring view- (and light-) independent scene appearance properties.";
    expect(relationOf(NERF, "Neural Reflectance Fields for Appearance Acquisition", s)).toBe(
      "contrasts",
    );
  });
});

describe("#588 type 4: the contrast is with a third group; the cited paper is adopted", () => {
  it("‘In contrast to previous LTI SSMs, our Omni Mamba leverages the mechanism introduced in Mamba’", () => {
    const s =
      "In contrast to previous linear time-invariant (LTI) SSMs, our proposed Omni Mamba leverages the selection mechanism introduced in Mamba [27].";
    expect(relationOf(MAMBA, "VmambaIR: Visual State Space Model for Image Restoration", s)).toBe(
      "baseline_only",
    );
  });

  it("near miss: the cited paper inside the contrast phrase stays a contrast", () => {
    const s =
      "In contrast to Mamba [27], which uses a causal scan, our model scans in four directions.";
    expect(relationOf(MAMBA, "Some Restoration Paper", s)).toBe("contrasts");
  });

  it("near miss: a contrasted group naming the cited paper, no adoption, stays a contrast", () => {
    const s = "Unlike prior SSMs such as Mamba [27] and S4 [12], our model is non-causal.";
    expect(relationOf(MAMBA, "Some Restoration Paper", s)).toBe("contrasts");
  });
});

describe("#588 type 6: the cited paper as one member of a generalised class", () => {
  it("‘a generalization of NeRFs [25] and similar methods [23]’ is class-level", () => {
    const s =
      "Neural scene rendering: Building on the recent advancements in novel view synthesis [47, 4], we model the world with a neural feature field (NFF), a generalization of NeRFs [25] and similar methods [23].";
    expect(relationOf(NERF, "NeuRAD: Neural Rendering for Autonomous Driving", s)).toBe(
      "baseline_only",
    );
  });

  it("near miss: ‘a generalization of NeRF [25] to semantic features’ stays an extension", () => {
    const s =
      "We model the world with a neural feature field, a generalization of NeRF [25] to semantic features.";
    expect(relationOf(NERF, "Some Driving Paper", s)).toBe("extends");
  });

  it("near miss: another strong cue on the cited paper keeps the extension", () => {
    const s =
      "We build on NeRF [25] and model the world with a feature field, a generalization of NeRFs [25] and similar methods [23].";
    expect(relationOf(NERF, "Some Driving Paper", s)).toBe("extends");
  });
});

describe("#588 type 5 is left as is (R2-31, audited Mixture-of-Experts)", () => {
  it("‘While Eigen et al. (2013) uses …, our convolutional application of the MoE …’ stays extends", () => {
    const eigen = {
      title: "Learning Factored Representations in a Deep Mixture of Experts",
      year: 2013,
      authors: ["David Eigen", "Marc'Aurelio Ranzato", "Ilya Sutskever"],
    };
    const s =
      "While Eigen et al. (2013) uses two stacked MoEs allowing for two sets of gating decisions, our convolutional application of the MoE allows for different gating decisions at each position in the text.";
    expect(relationOf(eigen, "Outrageously Large Neural Networks", s)).toBe("extends");
  });
});
