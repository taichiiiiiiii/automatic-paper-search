/**
 * #1123, fourth round: “similar to how one would extend the context length …
 * (X)” does not build on X (Retrofitted Recurrence <- Llama 3, published), and
 * the low findings of the review of #1147.
 */
import { describe, expect, it } from "vitest";
import {
  classifyS2Pair,
  type PairSignals,
  v1RelationFor,
} from "../../../src/lineage/classify/apiRelations.js";

type Cited = PairSignals["cited"];
const paper = (title: string, authors: string[], year: number, extra = {}) =>
  ({ title, authors, year, ...extra }) as Cited & Record<string, unknown>;

function rel(cited: Cited, contexts: string[], extra: Partial<PairSignals> = {}) {
  const r = classifyS2Pair({
    found: true,
    intents: ["background", "methodology"],
    contexts,
    isInfluential: true,
    cited,
    citingTitle: "Some Citing Paper",
    ...extra,
  });
  return v1RelationFor(r.relation, { contrast: r.contrast, targetsCited: r.singleTarget });
}

const llama = paper(
  "The Llama 3 Herd of Models",
  ["Aaron Grattafiori", "Abhimanyu Dubey", "Abhinav Jauhri"],
  2024,
);
const CITE = "(Grattafiori et al., 2024)";

describe("“extend” in a comparison with a common practice", () => {
  it("Retrofitted Recurrence <- Llama 3 (was published)", () => {
    const s = `We view post training fixed depth models with recurrence as a simple addition to the training pipeline, similar to how one would extend the context length during the later stages of pretraining ${CITE}.`;
    const other = `Our main experiments demonstrate that TinyLlama-1.1B-intermediate-step-1431k-3T (Zhang et al., 2024b), OLMo-2-0425-1B (OLMo et al., 2024) and Llama-3.2-1B ${CITE} can be converted into depth-recurrent transformers.`;
    expect(rel(llama, [s])).toBe("baseline_only");
    expect(rel(llama, [other, s])).toBe("baseline_only");
  });

  it.each([
    "similar to how one would",
    "similarly to how one might",
    "similar to the way one could",
    "analogous to how one can",
    "analogously to how you may",
    "akin to how you would",
    "just as one would",
    "just like how one would",
    "much as one would",
    "much like how one would",
    "in the same way as one would",
    "in the same way that you would",
  ])("weak: “%s extend …”", (as) => {
    expect(rel(llama, [`We add recurrence late, ${as} extend the context length ${CITE}.`])).toBe(
      "baseline_only",
    );
  });

  it.each(
    "length size number amount range depth width window resolution duration budget horizon schedule".split(
      " ",
    ),
  )("weak: a quantity, “%s”", (noun) => {
    const s = `We add recurrence late, similar to how one would extend the token ${noun} ${CITE}.`;
    expect(rel(llama, [s])).toBe("baseline_only");
  });

  it.each(["during pretraining", "at the end", "after pretraining", "when needed"])(
    "weak: the quantity ends before “%s”",
    (tail) => {
      const s = `We add recurrence late, similar to how one would extend context length ${tail} ${CITE}.`;
      expect(rel(llama, [s])).toBe("baseline_only");
    },
  );

  const as = "similar to how one would extend";
  it.each([
    ["the cited paper is what one would extend", `We add recurrence, ${as} Llama 3 ${CITE}.`],
    ["by its citation", `We add recurrence, ${as} the model of Grattafiori et al. (2024).`],
    ["no quantity", `We add recurrence, ${as} a decoder ${CITE}.`],
    ["a quantity of the cited work", `We add recurrence, ${as} the depth of Llama 3 ${CITE}.`],
    ["a quantity in it", `We add recurrence, ${as} the context window in Llama 3 ${CITE}.`],
    ["a method for it", `We add recurrence, ${as} the context length method of Llama 3 ${CITE}.`],
    ["our own extension", `We extend the context length schedule of Llama 3 ${CITE}.`],
    ["“similar to” alone", `Similar to recent work, we extend the context window ${CITE}.`],
    ["a named subject", `We add recurrence, similar to how we extend the context length ${CITE}.`],
    ["another verb", `We add recurrence, similar to how one would build on the length ${CITE}.`],
    [
      "another cue about the cited paper",
      `We build on Llama 3 ${CITE} and add recurrence, ${as} the context length.`,
    ],
    [
      "another “extend” about it",
      `We add recurrence, ${as} the context length, and our model extends Llama 3 ${CITE}.`,
    ],
  ])("stays extends: %s", (_name, s) => {
    expect(rel(llama, [s])).toBe("extends");
  });

  it("another sentence or the abstract can still say it", () => {
    const s = `We add recurrence late, ${as} the context length ${CITE}.`;
    expect(rel(llama, [s, `We build on Llama 3 ${CITE} with recurrence in every layer.`])).toBe(
      "extends",
    );
    const linmt = paper("LinMT: Translation in Linear Time", ["Nal Kalchbrenner"], 2016);
    const late = `We add recurrence late, ${as} the context length [11].`;
    const citingAbstract = "We extend LinMT with recurrence in all of its layers.";
    expect(rel(linmt, [late])).toBe("baseline_only");
    expect(rel(linmt, [late], { citingAbstract })).toBe("extends");
  });
});

describe("published sentences that build on the cited paper stay extends", () => {
  it.each([
    [
      "SeeDNorm: Self-Rescaled Dynamic Normalization",
      paper("Root Mean Square Layer Normalization", ["Biao Zhang", "Rico Sennrich"], 2019),
      "Building upon RMSNorm [41], we implement dynamic adjustment of the scaling parameter γ .",
    ],
    [
      "Lyra: Generative 3D Scene Reconstruction via Video Diffusion Model Self-Distillation",
      paper(
        "Gen3C: 3D-Informed World-Consistent Video Generation with Precise Camera Control",
        ["Xuanchi Ren", "Tianchang Shen", "Jia-Hui Huang"],
        2025,
      ),
      "Concretely, we build upon GEN3C (Ren et al., 2025), a recent camera-controlled video diffusion model, and use it as a teacher within a self-distillation framework for 3D reconstruction.",
    ],
    [
      "InstructVLA: Vision-Language-Action Instruction Tuning from Understanding to Manipulation",
      paper("Visual Instruction Tuning", ["Haotian Liu", "Chunyuan Li", "Qingyang Wu"], 2023),
      "We extend visual instruction tuning (Liu et al., 2023) with a simple and efficient approach to train InstructVLA.",
    ],
    [
      "SpatialVID: A Large-Scale Video Dataset with Spatial Annotations",
      paper(
        "Recammaster: Camera-Controlled Generative Rendering From a Single Video",
        ["Jianhong Bai", "Menghan Xia", "Xiao Fu"],
        2025,
      ),
      "We build upon the camera-control injection mechanism introduced in ReCamMaster [4] (excluding intrinsic parameters), adopting the Wan2.",
    ],
    [
      "WorldStereo: Bridging Camera-Guided Video Generation and Scene Reconstruction via 3D Geometric Memories",
      paper(
        "Context as Memory: Scene-Consistent Interactive Long Video Generation with Memory Retrieval",
        ["Ji-Wen Yu", "Jianhong Bai", "Yiran Qin"],
        2025,
      ),
      "We extend the retrieval strategy of [105] from 2D planes to 3D spaces, selecting views where the volumetric overlapping fields-of-view (FoV) between the target and reference camera frustums are maximized.",
    ],
    [
      "EditReward: A Human-Aligned Reward Model for Instruction-Guided Image Editing",
      paper(
        "HPSv3: Towards Wide-Spectrum Human Preference Score",
        ["Yuhang Ma", "Yun-Hao Shui", "Xiaoshi Wu"],
        2025,
      ),
      "This approach extends the probabilistic ranking framework of HPSv3 (Sun et al., 2025) to our multi-dimensional task.",
    ],
    [
      "Diffusion-Based Planning for Autonomous Driving with Flexible Guidance",
      paper(
        "Scalable Diffusion Models with Transformers",
        ["William S. Peebles", "Saining Xie"],
        2022,
      ),
      "Specifically, we propose a new network architecture built upon the diffusion transformer (Peebles & Xie, 2023).",
    ],
    [
      "HandsOnWorld: Unconstrained Egocentric Video Generation with Camera-Disentangled Hand Control",
      paper(
        "CameraCtrl: Enabling Camera Control for Video Diffusion Models",
        ["Hao He", "Yinghao Xu", "Yu-Wei Guo"],
        2025,
      ),
      "Second, we propose the Pl¨ucker Hand Map , a 3D-aware control signal that extends the Pl¨ucker-ray parameterization of camera pose [16] from camera rays to the hand surface.",
    ],
    [
      "SpaceR: Reinforcing MLLMs in Video Spatial Reasoning",
      paper(
        "DeepSeekMath: Pushing the Limits of Mathematical Reasoning in Open Language Models",
        ["Zhihong Shao", "Peiyi Wang", "Qihao Zhu"],
        2024,
      ),
      "Second , we extend the GRPO [28] paradigm to enhance spatial reasoning by designing task-specific verifiable rewards for various QA formats (e.g., multiple choice, numerical).",
    ],
    [
      "Semi-Supervised Contrastive Learning With Similarity Co-Calibration",
      paper(
        "Momentum Contrast for Unsupervised Visual Representation Learning",
        ["Kaiming He", "Haoqi Fan", "Yuxin Wu"],
        2019,
      ),
      "Specifically, we extend the original contrastive learning loss in [17] and pull the mined samples closer together with the predefined prototypes.",
    ],
    [
      "Deeply Improved Sparse Coding for Image Super-Resolution",
      paper(
        "Image Super-Resolution Via Sparse Representation",
        ["Jianchao Yang", "John N. Wright", "Thomas S. Huang"],
        2010,
      ),
      "In this paper, we extend the conventional sparse coding model [32] using several key ideas from deep learning, and show that domain expertise is complementary to large learning capacity in further improving SR performance.",
    ],
    [
      "Real-ESRGAN: Training Real-World Blind Super-Resolution with Pure Synthetic Data",
      paper(
        "ESRGAN: Enhanced Super-Resolution Generative Adversarial Networks",
        ["Xintao Wang", "Ke Yu", "Shixiang Wu"],
        2019,
      ),
      "In this work, we aim to extend the powerful ESRGAN [48] to restore general real-world LR images by synthesizing training pairs with a more practical degradation process.",
    ],
    [
      "InteractE: Improving Convolution-Based Knowledge Graph Embeddings by Increasing Feature Interactions",
      paper(
        "Convolutional 2D Knowledge Graph Embeddings",
        ["Tim Dettmers", "Pasquale Minervini", "Pontus Stenetorp"],
        2018,
      ),
      "Finally, to learn the entity and relation representations, an optimization problem is solved for maximizing the plausibility of the triples T in the KG. ConvE : In this paper, we build upon ConvE (Dettmers et al. 2018), which models interaction between entities and relations using 2D Convolutional Neural Networks (CNN).",
    ],
    [
      "Recasting Gradient-Based Meta-Learning as Hierarchical Bayes",
      paper(
        "Model-Agnostic Meta-Learning for Fast Adaptation of Deep Networks",
        ["Chelsea Finn", "Pieter Abbeel", "Sergey Levine"],
        2017,
      ),
      "In this work, we build on the gradient-based meta-learning method proposed by Finn et al. (2017).",
    ],
    [
      "NeRF in the Wild: Neural Radiance Fields for Unconstrained Photo Collections",
      paper(
        "NeRF: Representing Scenes as Neural Radiance Fields for View Synthesis",
        ["Ben Mildenhall", "Pratul P. Srinivasan", "Matthew Tancik"],
        2020,
      ),
      "We build on NeRF [24] and introduce two enhancements explicitly designed to handle the challenges of unconstrained imagery.",
    ],
    [
      "D-NeRF: Neural Radiance Fields for Dynamic Scenes",
      paper(
        "NeRF: Representing Scenes as Neural Radiance Fields for View Synthesis",
        ["Ben Mildenhall", "Pratul P. Srinivasan", "Matthew Tancik"],
        2020,
      ),
      "We build on NeRF [26] and generalize it to handle non-rigid scenes.",
    ],
    [
      "Mip-NeRF: A Multiscale Representation for Anti-Aliasing Neural Radiance Fields",
      paper(
        "NeRF: Representing Scenes as Neural Radiance Fields for View Synthesis",
        ["Ben Mildenhall", "Pratul P. Srinivasan", "Matthew Tancik"],
        2020,
      ),
      "Our work directly extends NeRF [30], a highly influential technique for learning a 3D scene representation from observed images in order to synthesize novel photorealistic views.",
    ],
    [
      "Neural 3D Video Synthesis from Multi-view Video",
      paper(
        "NeRF: Representing Scenes as Neural Radiance Fields for View Synthesis",
        ["Ben Mildenhall", "Pratul P. Srinivasan", "Matthew Tancik"],
        2020,
      ),
      "Building on NeRF [39], we propose dynamic neural radiance fields (DyNeRF) that are directly optimized from input videos captured with multiple video cameras.",
    ],
    [
      "Block-NeRF: Scalable Large Scene Neural View Synthesis",
      paper(
        "Mip-NeRF: A Multiscale Representation for Anti-Aliasing Neural Radiance Fields",
        ["Jonathan T. Barron", "Ben Mildenhall", "Matthew Tancik"],
        2021,
      ),
      "Our model is an extension of the model presented in mip-NeRF [3].",
    ],
    [
      "DreamFusion: Text-to-3D using 2D Diffusion",
      paper(
        "Mip-NeRF 360: Unbounded Anti-Aliased Neural Radiance Fields",
        ["Jonathan T. Barron", "Ben Mildenhall", "Dor Verbin"],
        2022,
      ),
      "Our model is built upon mip-NeRF 360 (Barron et al., 2022), which is an improved version of NeRF that reduces aliasing.",
    ],
    [
      "Conditional Prompt Learning for Vision-Language Models",
      paper(
        "Learning to Prompt for Vision-Language Models",
        ["Kaiyang Zhou", "Jingkang Yang", "Chen Change Loy"],
        2022,
      ),
      "Our research is built on top of CoOp [62], which is the earliest work to bring continuous prompt learning to the vision domain for adaptation of pre-trained visionlanguage models.",
    ],
  ])("%s", (citingTitle, cited, s) => {
    expect(rel(cited, [s], { citingTitle })).toBe("extends");
  });
});

describe("the low findings of the review of #1147", () => {
  const linmt = paper(
    "LinMT: Neural Machine Translation in Linear Time",
    ["Nal Kalchbrenner", "Lasse Espeholt", "Karen Simonyan"],
    2016,
    { abstract: "We present LinMT, which outperforms ByteNet on characters." },
  );
  const scope =
    "While LinMT [11] uses causal decoding for translation, our application of causal decoding is for speech.";
  const otherName =
    "Unlike ByteNet, we avoid dilation because it needs many layers for long sentences [11].";

  it("a scope sentence next to a contrast with another name is weak", () => {
    expect(rel(linmt, [scope])).toBe("extends");
    expect(rel(linmt, [scope, otherName])).toBe("baseline_only");
    expect(rel(linmt, [otherName, scope])).toBe("baseline_only");
  });

  it("the abstract can still contrast, but not build", () => {
    const contrast = { citingAbstract: "Unlike LinMT, we train recurrent layers." };
    const build = { citingAbstract: "We extend LinMT with a recurrent decoder." };
    expect(rel(linmt, [scope, otherName], contrast)).toBe("contrasts");
    expect(rel(linmt, [scope, otherName], build)).toBe("baseline_only");
  });

  it("a contrast with the cited paper itself stays one", () => {
    const own = "Unlike LinMT [11], we train recurrent layers for long sentences.";
    expect(rel(linmt, [scope, own])).toBe("contrasts");
    expect(rel(linmt, [scope, otherName, own])).toBe("contrasts");
  });

  const dapo = paper(
    "DAPO: An Open-Source LLM Reinforcement Learning System at Scale",
    ["Qiying Yu", "Zheng Zhang", "Ruofei Zhu"],
    2025,
  );
  const party = (main: string) =>
    rel(dapo, [
      "The entropy bonus of DAPO [17] is large.",
      `Unlike self-rewarding methods, our approach ${main} the clip-high trick [17].`,
    ]);

  it.each([
    "is free from",
    "trains on answers free of penalties, using",
    "departs from",
    "depart from",
    "departed from",
    "is departing from",
    "is a departure from",
    "marks departures from",
    "moves away from",
    "deviates from",
    "is a deviation from",
    "dispenses with samples using",
    "dispensed with samples using",
    "does away with samples using",
    "can do away with samples using",
    "is doing away with samples using",
  ])("stays a contrast: “our approach %s the clip-high trick”", (main) => {
    expect(party(main)).toBe("contrasts");
  });

  it.each(["takes its bonus from", "runs in a free department using", "does train using"])(
    "weak: “our approach %s the clip-high trick”",
    (main) => {
      expect(party(main)).toBe("baseline_only");
    },
  );

  // The review of #1170: “standard deviation” and “dispenses rewards” do not
  // say that something is done differently.
  it.each([
    [
      "baseline_only",
      "normalizes advantages by their standard deviation and adds entropy using the clip-high trick",
    ],
    [
      "baseline_only",
      "scales rewards by the standard deviation and keeps entropy high via the clip-high trick",
    ],
    ["baseline_only", "dispenses rewards per token using the clip-high trick"],
    ["contrasts", "deviates from the clip-high trick"],
    ["contrasts", "is a deviation from the clip-high trick"],
    ["contrasts", "dispenses with clipping, using the clip-high trick"],
    ["contrasts", "dispensed with clipping, using the clip-high trick"],
  ])("%s: “our approach %s (X)”", (want, main) => {
    const s = `Unlike self-rewarding methods, our approach ${main} (Yu et al., 2025).`;
    expect(rel(dapo, [s])).toBe(want);
  });

  const bytenet = (abstract: string) =>
    rel(
      paper(
        "Neural Machine Translation in Linear Time",
        ["Nal Kalchbrenner", "Lasse Espeholt", "Karen Simonyan"],
        2016,
        { abstract },
      ),
      [otherName],
    );

  it.each([
    "In experiments, ByteNet, LSTM and GRU are outperformed by our model.",
    "In experiments, ByteNet, LSTM, and GRU are outperformed by our model.",
    "In experiments, ByteNet, LSTM, GRU and the Deep Transformer are outperformed by our model.",
    "In experiments, ByteNet, and LSTM are outperformed by our model.",
    "ByteNet, the LSTM or GRU need more time than our model.",
    "We show that ByteNet, LSTM and GRU are slower than our model.",
  ])("a name that opens a list of names is not the paper's own: %s", (abstract) => {
    expect(bytenet(abstract)).toBe("baseline_only");
  });

  it.each([
    "ByteNet, a convolutional network, runs in linear time.",
    "ByteNet, a fast and causal network, runs in linear time.",
    "ByteNet, a network with Dilation and Masking, runs in linear time.",
    "On characters, ByteNet, trained on WMT and LM1B, runs in linear time.",
    "We propose ByteNet, LinMT and FastMT, networks for translation.",
    "ByteNet, LSTM and GRU are compared. The ByteNet is a network that we train in linear time.",
    "We show that ByteNet, a causal network, runs in linear time.",
  ])("its own name, stays a contrast: %s", (abstract) => {
    expect(bytenet(abstract)).toBe("contrasts");
  });

  // The review of #1170: a list can also introduce the paper's own models.
  it.each([
    ["contrasts", "In this work, ByteNet, CharNet and WordNet are introduced."],
    ["contrasts", "In this work, ByteNet, CharNet and WordNet are proposed."],
    ["contrasts", "In this work, ByteNet, CharNet and WordNet were presented."],
    ["baseline_only", "In this work, ByteNet, CharNet and WordNet are outperformed."],
    [
      "baseline_only",
      "In this work, ByteNet, CharNet and WordNet are outperformed. Causal layers are introduced.",
    ],
  ])("%s: %s", (want, abstract) => {
    expect(bytenet(`${abstract} All of them run in linear time.`)).toBe(want);
  });
});
