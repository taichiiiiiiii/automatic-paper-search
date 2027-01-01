/**
 * #1123, third round.
 *  - “In contrast to <a kind of work>, our approach … (B)” is no contrast with
 *    B (RLPR <- DAPO, published);
 *  - “Unlike X, we observe …” is a difference of observation (d1 <-
 *    DeepSeek-R1, published);
 *  - the low findings of the review of #1134: an architectural “split”,
 *    clauses hidden behind “not comparable”, results that state a method, and
 *    names an abstract only compares with;
 *  - a shortened quote shows the cue (FOCUS <- V*, published).
 */
import { describe, expect, it } from "vitest";
import {
  classifyS2Pair,
  type PairSignals,
  v1RelationFor,
} from "../../../src/lineage/classify/apiRelations.js";
import { sha256Hex } from "../../../src/lineage/classify/citationFunction.js";
import { classifyPairApiOnly, newNoLlmCounters } from "../../../src/lineage/theme/noLlmRelation.js";
import {
  abstractQuote,
  newS2RelationStats,
  QUOTE_MAX_CHARS,
  quoteText,
  ruleEdge,
} from "../../../src/lineage/theme/s2Relations.js";

type Cited = PairSignals["cited"];
const paper = (title: string, authors: string[], year: number, extra = {}) =>
  ({ title, authors, year, ...extra }) as Cited & Record<string, unknown>;

const dapo = paper(
  "DAPO: An Open-Source LLM Reinforcement Learning System at Scale",
  ["Qiying Yu", "Zheng Zhang", "Ruofei Zhu"],
  2025,
);
const r1 = paper(
  "DeepSeek-R1: Incentivizing Reasoning Capability in LLMs via Reinforcement Learning",
  ["DeepSeek-AI"],
  2025,
);
const switchT = paper(
  "Switch Transformers: Scaling to Trillion Parameter Models with Simple and Efficient Sparsity",
  ["William Fedus", "Barret Zoph", "Noam Shazeer"],
  2021,
);
const gshard = paper(
  "GShard: Scaling Giant Models with Conditional Computation and Automatic Sharding",
  ["Dmitry Lepikhin", "HyoukJoong Lee"],
  2020,
);
const transh = paper(
  "Knowledge Graph Embedding by Translating on Hyperplanes",
  ["Zhen Wang", "Jianwen Zhang", "Jianlin Feng", "Zheng Chen"],
  2014,
);
const nas = paper(
  "Neural Architecture Search with Reinforcement Learning",
  ["Barret Zoph", "Quoc V. Le"],
  2016,
);
const bytenet = paper(
  "Neural Machine Translation in Linear Time",
  ["Nal Kalchbrenner", "Lasse Espeholt", "Karen Simonyan"],
  2016,
);
const vstar = paper(
  "V*: Guided Visual Search as a Core Mechanism in Multimodal LLMs",
  ["Penghao Wu", "Saining Xie"],
  2023,
);

const RLPR =
  "In contrast to self-rewarding methods that remove diversity to exploit existing reasoning ability, our approach builds the reward based on the reference answer, yielding reasoning performance with healthy token entropy from the clip-high trick (Yu et al., 2025).";
const D1 =
  "We hypothesize favorable sequential scaling will strengthen with more robust base dLLMs. Unlike AR models like DeepSeek R1 [17], we observe no significant CoT length growth post-RL training, as LLaDA-8B-Instruct was pre-trained on sequences up to 4096 tokens.";
const MOE =
  "Unlike most related works, we do not impose any auxiliary loss for load balance, such as described in Switch Transformer [10] and GShard [21].";
const TRANSR =
  "Since the freebase part of our data set is built by ourselves, different from the ones in (Wang et al. 2014), the evaluation results cannot be compared directly with those reported in (Wang et al. 2014).";
/** The stored context: S2 itself cut its start. */
const FOCUS =
  "…SEAL [38] ✗ ✗ ✓ DC 2 [37] ✓ ✗ ✓ ZoomEye [31] ✓ ✗ ✓ ViCrop [42] ✓ ✓ ✗ To tackle limitation (1), FOCUS leverages the internal representations of MLLMs, specifically their key-value (KV) caches [27], to localize question-relevant image regions in a training-free manner—unlike the SEAL [38] technique.";
const FOCUS_OTHERS = [
  "SEAL [38] employs a dual-MLLM setup: one MLLM for visual search and another one for the actual VQA task.",
  "As a consequence, global-view MLLMs perform poorly on Visual Question Answering (VQA) tasks involving small-scale visual details [38].",
];

function signals(cited: Cited, contexts: string[], extra: Partial<PairSignals> = {}): PairSignals {
  return {
    found: true,
    intents: ["background", "methodology"],
    contexts,
    isInfluential: true,
    cited,
    citingTitle: "Some Citing Paper",
    ...extra,
  };
}
function rel(cited: Cited, contexts: string[], extra: Partial<PairSignals> = {}) {
  const r = classifyS2Pair(signals(cited, contexts, extra));
  return v1RelationFor(r.relation, { contrast: r.contrast, targetsCited: r.singleTarget });
}

/** The relation the generator publishes when the citing paper is a benchmark. */
async function published(cited: Cited, contexts: string[], abstract: string) {
  const s2 = {
    source: { lookup: async () => ({ kind: "pair" as const, signals: signals(cited, contexts) }) },
    provider: null,
    stats: newS2RelationStats(),
  };
  const child = { title: "A Benchmark for Long Reasoning", abstract, paperId: "s2:child" };
  const parent = { ...cited, paperId: "s2:parent" };
  const edge = await classifyPairApiOnly(
    parent,
    child,
    child,
    s2 as never,
    newNoLlmCounters(),
    "semantic_scholar",
  );
  return edge?.relation;
}

describe("the contrast is with a kind of work, the cited paper is only in the main clause", () => {
  it("RLPR <- DAPO (was published)", () => {
    expect(rel(dapo, [RLPR])).toBe("baseline_only");
  });

  it.each([
    ["Switch Transformer (audited)", switchT],
    ["GShard (audited)", gshard],
  ])("Expert Choice <- %s stays a contrast", (_name, cited) => {
    const names =
      "For instance, Switch Transformer [10] has only one activated expert while GShard [21] uses two experts per token.";
    expect(rel(cited, [MOE])).toBe("contrasts");
    expect(rel(cited, [names, MOE])).toBe("contrasts");
  });

  it("SteerLM <- LIMA stays a contrast: LIMA is one of the works contrasted", () => {
    const lima = paper("LIMA: Less Is More for Alignment", ["Chunting Zhou", "Pengfei Liu"], 2023);
    const s =
      "This enables SteerLM to achieve an effect similar to RLHF by being able to learn from both responses of high and low quality, as opposed to only selected high-quality conversations in regular SFT (Dettmers et al., 2023; Wang et al., 2023a; Zhou et al., 2023; Peng et al., 2023; Köpf et al., 2023b; Chiang et al., 2023).";
    const citingTitle =
      "SteerLM: Attribute Conditioned SFT as an (User-Steerable) Alternative to RLHF";
    expect(rel(lima, [s], { citingTitle })).toBe("contrasts");
  });

  // Its marker, [17], is known from another sentence.
  const marker = "The entropy bonus of DAPO [17] is large.";
  const K = "Unlike self-rewarding methods, our approach";
  const main =
    "our approach keeps the entropy healthy with a reward from the clip-high trick [17].";

  it.each([
    ["by its marker", `Unlike self-rewarding methods, ${main}`],
    ["after a bullet and an adverb", `• However, unlike self-rewarding methods, ${main}`],
    ["using", `${K} trains on answers using the clip-high trick [17].`],
    ["following", `${K} trains on answers, following the token-level clipping scheme [17].`],
    ["two citations", `${K} trains on the answers [9] using the clip-high trick [17].`],
  ])("weak: %s", (_name, s) => {
    expect(rel(dapo, [marker, s])).toBe("baseline_only");
  });

  // The review of #1147: authors often cite the contrasted work at the end.
  const transformer = paper("Attention Is All You Need", ["Ashish Vaswani", "Noam Shazeer"], 2017);
  const word2vec = paper(
    "Efficient Estimation of Word Representations in Vector Space",
    ["Tomas Mikolov", "Kai Chen"],
    2013,
  );
  const fasterRcnn = paper(
    "Faster R-CNN: Towards Real-Time Object Detection with Region Proposal Networks",
    ["Shaoqing Ren", "Kaiming He"],
    2015,
  );
  const gcn = paper(
    "Semi-Supervised Classification with Graph Convolutional Networks",
    ["Thomas Kipf", "Max Welling"],
    2016,
  );
  const ddpm = paper(
    "Denoising Diffusion Probabilistic Models",
    ["Jonathan Ho", "Ajay Jain"],
    2020,
  );
  const ppo = paper("Proximal Policy Optimization Algorithms", ["John Schulman"], 2017);
  const instruct = paper(
    "Training language models to follow instructions with human feedback",
    ["Long Ouyang", "Jeff Wu"],
    2022,
  );
  it.each([
    [
      transformer,
      "Unlike the transformer, our model processes the tokens recurrently and keeps a constant memory (Vaswani et al., 2017).",
    ],
    [
      transformer,
      "In contrast to the transformer architecture, our encoder mixes tokens with convolutions (Vaswani et al., 2017).",
    ],
    [
      transformer,
      "Unlike self-attention, our layer has linear cost in the sequence length (Vaswani et al., 2017).",
    ],
    [
      transformer,
      "In contrast to scaled dot-product weighting, we compute the weights with an additive function [3].",
    ],
    [
      transformer,
      "Unlike fixed sinusoidal encodings, we learn the position table jointly with the model (Vaswani et al., 2017).",
    ],
    [
      word2vec,
      "Unlike word2vec, we represent each word as a bag of character n-grams (Mikolov et al., 2013).",
    ],
    [
      word2vec,
      "In contrast to skip-gram, our objective is computed over the global co-occurrence counts (Mikolov et al., 2013).",
    ],
    [
      fasterRcnn,
      "In contrast to two-stage detectors, our network predicts all boxes in a single pass (Ren et al., 2015).",
    ],
    [fasterRcnn, "Unlike anchor-based detectors, we predict the object centers directly [12]."],
    [
      gcn,
      "In contrast to spectral approaches, we assign learned weights to the neighbors (Kipf and Welling, 2016).",
    ],
    [
      gcn,
      "Unlike fixed-weight neighborhood averaging, we learn attention weights for every neighbor (Kipf & Welling, 2016).",
    ],
    [
      ddpm,
      "In contrast to iterative samplers, our model generates an image in one step (Ho et al., 2020).",
    ],
    [
      instruct,
      "Unlike RLHF, we optimize the policy directly on preference pairs (Ouyang et al., 2022).",
    ],
    [
      instruct,
      "Unlike reinforcement learning from human feedback, we optimize the policy directly on preference pairs (Ouyang et al., 2022).",
    ],
    [
      ppo,
      "In contrast to on-policy training, our method learns from a fixed set of pairs (Schulman et al., 2017).",
    ],
    [
      fasterRcnn,
      "In contrast to multi-stage pipelines, we predict the boxes in one pass, a departure from Faster R-CNN [3].",
    ],
    [
      fasterRcnn,
      "Unlike region-based pipelines, our detector needs one network, where Faster R-CNN [3] trains two.",
    ],
  ])("stays a contrast (review of #1147): %#", (cited, s) => {
    expect(rel(cited, [s])).toBe("contrasts");
  });

  it.each([
    [
      "the party is a described thing, not a kind of work",
      `Unlike self-rewarding training, ${main}`,
    ],
    ["what is cited is no part of a method", `${K} learns from the reference answer [17].`],
    ["nothing is taken", `${K} builds its reward on reference answers [17].`],
    [
      "the part is another work's",
      `${K} trains on answers using the clip-high trick [9] and the entropy bonus of DAPO.`,
    ],
    ["previous works may be the cited one", `Unlike previous methods, ${main}`],
    ["so may conventional methods", `In contrast to conventional methods, ${main}`],
    ["the text spoke of these works", `Unlike such self-rewarding methods, ${main}`],
    ["the party is a name", `Unlike GRPO-style methods, ${main}`],
    ["the party has a word of the cited title", `Unlike open-source methods, ${main}`],
    ["the party is cited", `Unlike self-rewarding methods [17], ${main}`],
    [
      "the cited paper is named before",
      `DAPO has a verifier as its reward. Unlike self-rewarding methods, ${main}`,
    ],
    [
      "something is cited before",
      `The reward of [9] is a verifier. Unlike self-rewarding methods, ${main}`,
    ],
    [
      "the cue does not open its clause",
      `The reward is a verifier, unlike self-rewarding methods, ${main}`,
    ],
    [
      "a second contrast",
      `${K} trains on answers using the clip-high trick [17], as opposed to DAPO [17].`,
    ],
    ["n't", `${K} trains on answers and doesn't clip using the clip-high trick [17].`],
    [
      "in the next sentence",
      `${K} trains on answers using the clip-high trick [17]. It does not need dynamic sampling.`,
    ],
  ])("stays a contrast: %s", (_name, s) => {
    expect(rel(dapo, [marker, s])).toBe("contrasts");
  });

  it.each(
    "the all most many some several such previous prior existing earlier related past recent other current traditional conventional standard common typical vanilla original classic classical".split(
      " ",
    ),
  )("stays a contrast: “%s methods” can be the cited one", (word) => {
    expect(rel(dapo, [marker, `Unlike ${word} methods, ${main}`])).toBe("contrasts");
    expect(rel(dapo, [marker, `Unlike ${word} sampling methods, ${main}`])).toBe("contrasts");
  });

  // What is not done, or done differently, can be the cited work's way.
  it.each(
    "not no never neither nor none cannot without instead rather than while whereas but however although though despite yet replaces avoids removes drops discards eliminates omits skips abandons bypasses circumvents forgoes relaxes simplifies reduces modifies changes improves overcomes addresses differs contrasting contrary compared outperforms".split(
      " ",
    ),
  )("stays a contrast: “%s” in the main clause", (word) => {
    const s = `${K} trains on answers (${word} samples) using the clip-high trick [17].`;
    expect(rel(dapo, [marker, s])).toBe("contrasts");
  });

  it("stays a contrast when the cited title is unknown", () => {
    expect(rel({ authors: ["Qiying Yu"], year: 2025 } as unknown as Cited, [RLPR])).toBe(
      "contrasts",
    );
  });
});

describe("only what was observed differs", () => {
  it("d1 <- DeepSeek-R1 (was published)", () => {
    expect(rel(r1, [D1])).toBe("baseline_only");
  });

  const U = "Unlike DeepSeek-R1 [17], we";
  it.each([
    ["find that", `${U} find that the length of the reasoning traces stays the same over time.`],
    ["find no", `${U} find no growth in the length of the reasoning traces over time.`],
    ["also observe", `${U} also observe a drop in accuracy on the longest of the problems.`],
    ["did not observe", `${U} did not observe a change in the length of the reasoning traces.`],
  ])("weak: %s", (_name, s) => {
    expect(rel(r1, [s])).toBe("baseline_only");
  });

  // The review of #1147: findings about the method, and problem settings.
  const transformer = paper("Attention Is All You Need", ["Ashish Vaswani"], 2017);
  const ddpm = paper("Denoising Diffusion Probabilistic Models", ["Jonathan Ho"], 2020);
  it.each([
    [r1, `${U} find that supervised fine-tuning alone yields long reasoning traces.`],
    [r1, `${U} find that a cold-start stage can be skipped entirely.`],
    [r1, "In contrast to DeepSeek-R1 [17], we found no reason to keep the language penalty."],
    [r1, `${U} do not observe the reward at training time.`],
    [r1, `${U} observe stable training from a random initialization.`],
    [r1, `${U} find no benefit in a separate cold start stage.`],
    [r1, `${U} observe no collapse. We train with a dense process reward from step one.`],
    [r1, `${U} observe only partial states of the environment.`],
    [r1, `${U} observe no growth in length; the decoder is a masked diffusion process.`],
    [
      transformer,
      "Unlike Vaswani et al. [3], we find that pre-normalization stabilizes deep encoders.",
    ],
    [ddpm, "Unlike DDPM [4], we observe the clean signal at each step and predict the residual."],
  ])("stays a contrast (review of #1147): %#", (cited, s) => {
    expect(rel(cited, [s])).toBe("contrasts");
  });

  it.each([
    ["find = compute", `${U} find the reward weights on a grid over the validation problems.`],
    ["a part that stays as it is", `${U} find that the encoder stays small over time.`],
    ["a gerund is what is done", `${U} find that masking the prompt keeps the traces short.`],
    ["a method noun", `${U} observe a change in the objective over the first epochs.`],
    ["not an observation", `${U} train on short reasoning traces over time.`],
    [
      "a second contrast",
      `${U} observe no growth, in contrast to the traces of DeepSeek-R1 [17] over time.`,
    ],
  ])("stays a contrast: %s", (_name, s) => {
    expect(rel(r1, [s])).toBe("contrasts");
  });

  // The effect may come from, or lead to, something the authors do.
  it.each(
    "we our so thus therefore hence which but while whereas by via when if with without from after using use used applying adopted employed replaced removing added dropped frozen freezing sharing skipping omitted unnecessary redundant enough sufficient".split(
      " ",
    ),
  )("stays a contrast: “%s” after the effect", (word) => {
    expect(rel(r1, [`${U} observe no growth in length, ${word} short traces.`])).toBe("contrasts");
  });

  it("the cited paper is not the party: nothing changes", () => {
    const s =
      "Unlike other decoders, we observe no growth in the length of the traces of DeepSeek-R1 [17] over time.";
    expect(rel(r1, [s])).toBe("contrasts");
  });
});

describe("other evidence of a pair that lost such a contrast", () => {
  it("a contrast of method in another sentence still counts", () => {
    const real = "Unlike DeepSeek-R1 [17], we train a diffusion decoder from the very start.";
    expect(rel(r1, [D1, real])).toBe("contrasts");
  });

  it.each([
    ["DAPO", dapo, RLPR, "We extend DAPO with a reward from the reference answer."],
    ["DeepSeek-R1", r1, D1, "We extend DeepSeek-R1 to masked diffusion decoders."],
  ])("the abstract does not turn it into extends: %s", async (_name, cited, s, build) => {
    const name = cited === dapo ? "DAPO" : "DeepSeek-R1";
    const named = `The best results on this task so far are those of ${name} by a clear margin.`;
    expect(rel(cited, [named], { citingAbstract: build })).toBe("extends");
    expect(rel(cited, [named, s], { citingAbstract: build })).toBe("baseline_only");
    // A benchmark's contrast was published as weak: it must not come out strong.
    expect(await published(cited, [named, s], build)).toBe("baseline_only");
  });
});

describe("only the data differs (review of #1134)", () => {
  it.each([
    ["TransR <- TransH (was published)", TRANSR],
    [
      "train/test split",
      "Our train/test split is different from the one in (Wang et al. 2014), so the results are not comparable.",
    ],
    ["test split", "Our test split differs from that in (Wang et al. 2014)."],
  ])("%s", (_name, s) => {
    expect(rel(transh, [s])).toBe("baseline_only");
  });

  it.each([
    ["a split of channels", "Our channel split is different from the one in (Wang et al. 2014)."],
    ["a bare split", "Our split of the relation space differs from that in (Wang et al. 2014)."],
    [
      "in that …, then not comparable",
      "Our data set is different from the one in (Wang et al. 2014) in that entities live in relation spaces, so the results are not comparable.",
    ],
    [
      "by …ing, then not comparable",
      "Our data set is different from the one in (Wang et al. 2014) by projecting entities into relation spaces, so the results are not comparable.",
    ],
    [
      "in that … alone",
      "Our data set is different from the one in (Wang et al. 2014) in that entities live in relation spaces.",
    ],
    [
      "not comparable, then a clause on the method",
      "Our data set is different from the one in (Wang et al. 2014), so the results are not comparable, as entities live in relation spaces.",
    ],
    [
      "a clause on the method before",
      "Entities live in relation spaces here, and our data set is different from the one in (Wang et al. 2014), so the results are not comparable.",
    ],
  ])("stays a contrast: %s", (_name, s) => {
    expect(rel(transh, [s])).toBe("contrasts");
  });
});

describe("only an inability is stated (review of #1134)", () => {
  const W = "While we cannot run the full experiment of Zoph et al. [25], we believe that";
  it.each([
    [
      "Practical Neural Network Performance Prediction <- NAS (rehearsal)",
      "While we do not have the computational resources—even with this speedup—to run the full experiment from Zoph et al. [25], we believe that this is a promising result for future large scale architecture searches.",
    ],
    ["findings", `${W} our first findings are informative for the community.`],
  ])("%s", (_name, s) => {
    expect(rel(nas, [s])).toBe("baseline_only");
  });

  it.each([
    ["the result shows a method", `${W} this result shows that sharing weights is enough.`],
    ["suggest", `${W} these results suggest early stopping for every child.`],
    ["a cause", `${W} this is a promising result due to shared weights.`],
    ["what gives the result", `${W} the shared weights give good results for large searches.`],
    ["a whole clause", `${W} the shared weights explain most results of large searches.`],
    ["a verb before the result", `${W} the sharing yields results for large searches.`],
  ])("stays a contrast: %s", (_name, s) => {
    expect(rel(nas, [s])).toBe("contrasts");
  });
});

describe("the name in the cited abstract has to be its own (review of #1134)", () => {
  const s =
    "Unlike ByteNet, we avoid dilation because it needs many layers for long sentences [11].";
  const withAbstract = (abstract: string) => rel({ ...bytenet, abstract } as Cited, [s]);

  it.each([
    ["subject", "We present a network for sequences. The ByteNet is a convolutional network."],
    ["introduced", "We propose ByteNet, a network for translation that runs in linear time."],
    ["called", "We present a network for translation in linear time called ByteNet."],
    ["our", "On characters, our ByteNet runs in linear time."],
    ["in brackets", "We study a one-dimensional byte-level network (ByteNet) for translation."],
    // The review of #1147.
    ["X, a …", "ByteNet, a convolutional network, runs in linear time."],
    ["X: a …", "ByteNet: a convolutional network for translation in linear time."],
    ["X's", "ByteNet's decoder is causal and unfolds over the encoder."],
    ["after a lead", "On characters, ByteNet achieves linear time."],
    ["in this paper", "In this paper, the ByteNet is described."],
    [
      "we show that",
      "We show that ByteNet runs in linear time and outperforms recurrent networks.",
    ],
    [
      "the resulting model",
      "We introduce a convolutional network with linear cost. The fast resulting model, ByteNet, is causal.",
    ],
    ["has achieved", "The ByteNet has achieved state-of-the-art results on characters."],
    ["is state of the art", "The ByteNet is state-of-the-art on characters in linear time."],
    ["well known, and the one introduced", "We propose ByteNet. ByteNet is a popular network."],
    ["appositive", "We present a network for translation, the ByteNet."],
  ])("own name, stays a contrast: %s", (_name, abstract) => {
    expect(withAbstract(abstract)).toBe("contrasts");
  });

  it.each([
    ["outperforms", "We propose a recurrent model, which outperforms ByteNet on characters."],
    ["compared with", "Our model is fast compared with the ByteNet on characters."],
    ["a version of it", "We propose a simplification of ByteNet for long sentences."],
    ["such as", "We study convolutional networks such as ByteNet on characters."],
    ["in brackets", "Our model is better than a byte-level network (ByteNet) on characters."],
    ["appositive", "We present a model that is better than a known network, the ByteNet."],
    ["well known", "ByteNet is a popular network. We propose LinMT, a recurrent model."],
    ["after a comparison", "Compared with our model, ByteNet is slow on characters."],
  ])("somebody else's, weak: %s", (_name, abstract) => {
    expect(withAbstract(abstract)).toBe("baseline_only");
  });

  it("an abstract that repeats the name costs its length, not its square", () => {
    const long = "than ByteNet ".repeat(40_000);
    const from = performance.now();
    expect(withAbstract(long)).toBe("baseline_only");
    expect(performance.now() - from).toBeLessThan(4000);
  });

  it("nor does a scope sentence that the lost contrast kept from extends", async () => {
    const linmt = {
      ...bytenet,
      title: "LinMT: Neural Machine Translation in Linear Time",
      abstract: "We present LinMT, which outperforms ByteNet on characters.",
    } as Cited;
    const scope =
      "While LinMT [11] uses causal decoding for translation, our application of causal decoding is for speech.";
    expect(rel(linmt, [scope])).toBe("extends");
    expect(rel(linmt, [scope, s])).toBe("baseline_only");
    expect(await published(linmt, [scope, s], "")).toBe("baseline_only");
  });

  it("the abstract does not turn a contrast lost to another name into extends", async () => {
    const linmt = {
      ...bytenet,
      title: "LinMT: Neural Machine Translation in Linear Time",
      abstract: "We present LinMT, which outperforms ByteNet on characters.",
    } as Cited;
    const named = "LinMT [11] is the strongest network on this task so far by a clear margin.";
    const build = "We extend LinMT with a recurrent decoder.";
    expect(rel(linmt, [named], { citingAbstract: build })).toBe("extends");
    expect(rel(linmt, [named, s], { citingAbstract: build })).toBe("baseline_only");
    // A contrast that was never with the cited paper alone takes nothing away.
    const group = "Unlike recurrent networks [11, 12], we avoid dilation for long sentences.";
    expect(rel(linmt, [named, group], { citingAbstract: build })).toBe("extends");
    // A contrast of the abstract still counts.
    const other = "Unlike LinMT, we train recurrent layers.";
    expect(rel(linmt, [named, s], { citingAbstract: other })).toBe("contrasts");
    // A benchmark's contrast is published as weak: it must not come out strong.
    expect(await published(linmt, [named, s], build)).toBe("baseline_only");
  });
});

describe("a shortened quote shows the cue", () => {
  const ids = { srcId: "a", dstId: "b" };
  const child = { title: "FOCUS: Internal MLLM Representations", year: 2025 };
  const edgeOf = (cited: Cited, contexts: string[], extra: Partial<PairSignals> = {}) => {
    const sig = signals(cited, contexts, extra);
    const r = classifyS2Pair(sig);
    return { r, edge: ruleEdge(r, sig, ids, cited as Record<string, unknown>, child) };
  };
  const shown = (rationale: string) => /(?:引用文|要旨): "(.*)"$/.exec(rationale)?.[1] ?? "";

  it("FOCUS <- V* (published with the contrast cut off)", () => {
    const citingTitle = "FOCUS: Internal MLLM Representations for Efficient Fine-Grained VQA";
    const { r, edge } = edgeOf(vstar, [...FOCUS_OTHERS, FOCUS], { citingTitle });
    expect(edge?.relation).toBe("contrasts");
    const q = shown(edge?.rationale ?? "");
    expect(q.endsWith("in a training-free manner—unlike the SEAL [38] technique.")).toBe(true);
    expect(q.startsWith("…")).toBe(true);
    expect(Array.from(q).length).toBeLessThanOrEqual(QUOTE_MAX_CHARS);
    // The rule still read the whole sentence, and the hash is of the quote shown.
    expect(r.evidence).toBe(FOCUS);
    expect(edge?.citation?.quote_sha256).toBe(sha256Hex(q));
  });

  const filler = "word ".repeat(70).trim();
  it("cuts both ends, at a word, and marks both", () => {
    const s = `${filler} unlike ViT [7], our model has no class token ${filler}.`;
    const at = s.indexOf("unlike");
    const q = quoteText(s, { start: at, end: at + 6 }) as string;
    expect(q).toMatch(/^…word .*unlike ViT \[7\], our model has no class token .*…$/);
    expect(Array.from(q).length).toBeLessThanOrEqual(QUOTE_MAX_CHARS);
    expect(Array.from(q).length).toBeGreaterThan(QUOTE_MAX_CHARS - 10);
  });

  it("counts characters, not UTF-16 units", () => {
    const s = `${"𝑥 ".repeat(130)}unlike ViT [7], our model has no class token ${filler}.`;
    const at = s.indexOf("unlike");
    const q = quoteText(s, { start: at, end: at + 6 }) as string;
    expect(q).toContain("unlike ViT [7], our model has no class token word");
    expect(Array.from(q).length).toBeLessThanOrEqual(QUOTE_MAX_CHARS);
  });

  it("nothing changes while the cue is visible, or for a short sentence", () => {
    const s = `Unlike ViT [7], our model has no class token ${filler}.`;
    expect(quoteText(s, { start: 0, end: 6 })).toBe(quoteText(s));
    expect(quoteText(s)).toBe(`${s.slice(0, QUOTE_MAX_CHARS - 1)}…`);
    expect(quoteText("Unlike ViT [7], no token.", { start: 0, end: 6 })).toBe(
      "Unlike ViT [7], no token.",
    );
  });

  it.each([190, 199, 200, 215, 233, 239])("so is the work it is about (cue at %i)", (at) => {
    const head = "word ".repeat(50).slice(0, at - 1);
    const s = `${head} unlike the networks of the SEAL technique [38], it is free ${filler}.`;
    const q = quoteText(s, { start: at, end: at + 6 }) as string;
    expect(q).toContain("unlike the networks of the SEAL technique [38]");
    expect(q.startsWith("…")).toBe(at > 193);
    expect(Array.from(q).length).toBeLessThanOrEqual(QUOTE_MAX_CHARS);
  });

  it("the cue about the cited paper is the one shown", () => {
    const vit = paper("ViT: An Image is Worth 16x16 Words", ["Alexey Dosovitskiy"], 2021);
    const s = `Unlike ResNet [3] ${filler}, it has patches; unlike ViT [7], our model has no class token.`;
    const { edge } = edgeOf(vit, ["ViT [7] is a model made of transformer layers only.", s]);
    expect(edge?.relation).toBe("contrasts");
    expect(shown(edge?.rationale ?? "")).toContain("unlike ViT [7], our model");
  });

  it("an abstract sentence too", () => {
    const at = filler.length + 1;
    const q = abstractQuote(`${filler} unlike ViT, we drop it.`, { start: at, end: at + 6 });
    expect(q).toMatch(/^要旨: "….*unlike ViT, we drop it\."$/);
  });

  it("a weak line keeps the start of its sentence", () => {
    const s = `DAPO (Yu et al., 2025) ${filler} and our model outperforms it.`;
    const { edge } = edgeOf(dapo, [s]);
    expect(edge?.relation).toBe("baseline_only");
    expect(shown(edge?.rationale ?? "").startsWith("DAPO (Yu et al., 2025) word")).toBe(true);
  });
});
