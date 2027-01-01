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

  const A = "In contrast to self-rewarding methods that remove diversity, our approach";
  it.each([
    ["what is not done", `${A} does not clip the token entropy bonus (Yu et al., 2025).`],
    ["n't", `${A} doesn't clip the token entropy bonus (Yu et al., 2025).`],
    [
      "instead",
      `${A} takes the reward from answers instead of the clip-high trick (Yu et al., 2025).`,
    ],
    [
      "without",
      `${A} reaches healthy token entropy without the clip-high trick (Yu et al., 2025).`,
    ],
    ["what is removed", `${A} removes the clip-high trick (Yu et al., 2025).`],
    ["a comparison", `${A} has a simpler reward than the clip-high trick (Yu et al., 2025).`],
    [
      "said in the next sentence",
      `${A} takes the clip-high trick (Yu et al., 2025). It does not need dynamic sampling.`,
    ],
  ])("stays a contrast: %s", (_name, s) => {
    expect(rel(dapo, [s])).toBe("contrasts");
  });

  // Its marker, [17], is known from another sentence.
  const marker = "The entropy bonus of DAPO [17] is large.";
  const main = "our approach takes the reward from the reference answer [17].";
  it("by its marker", () => {
    expect(rel(dapo, [marker, `Unlike self-rewarding methods, ${main}`])).toBe("baseline_only");
    expect(rel(dapo, [marker, `• However, unlike self-rewarding methods, ${main}`])).toBe(
      "baseline_only",
    );
  });

  it.each([
    ["previous works may be the cited one", `Unlike previous works, ${main}`],
    ["so may conventional methods", `In contrast to conventional methods, ${main}`],
    ["the party is a name", `Unlike GRPO-style training, ${main}`],
    ["the party has a word of the cited title", `Unlike open-source systems, ${main}`],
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
      "In contrast to self-rewarding methods, our approach takes the reward from the answer, as opposed to [17].",
    ],
  ])("stays a contrast: %s", (_name, s) => {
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
  ])("%s", (_name, s) => {
    expect(rel(r1, [s])).toBe("baseline_only");
  });

  it.each([
    ["find = compute", `${U} find the reward weights with a grid over the validation problems.`],
    ["a choice after it", `${U} observe no growth in length and therefore train on short traces.`],
    ["we again", `${U} observe no growth in length, and we train on short traces only.`],
    ["a gerund is what is done", `${U} find that masking the prompt keeps the traces short.`],
    ["what is enough", `${U} find that a single reward is sufficient for long reasoning traces.`],
    ["what hurts is left out", `${U} find that dropout hurts the longest reasoning traces.`],
    ["our again", `${U} observe that our loss keeps the reasoning traces short over time.`],
    ["a method noun alone", `${U} observe that the objective keeps the reasoning traces short.`],
    ["not an observation", `${U} train on short reasoning traces from the very start.`],
    [
      "a second contrast",
      `${U} observe no growth, in contrast to the traces of DeepSeek-R1 [17] over time.`,
    ],
  ])("stays a contrast: %s", (_name, s) => {
    expect(rel(r1, [s])).toBe("contrasts");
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
    const s2 = {
      source: {
        lookup: async () => ({ kind: "pair" as const, signals: signals(cited, [named, s]) }),
      },
      provider: null,
      stats: newS2RelationStats(),
    };
    const child = { title: "A Benchmark for Long Reasoning", abstract: build, paperId: "s2:child" };
    const parent = { ...cited, paperId: "s2:parent" };
    const edge = await classifyPairApiOnly(
      parent,
      child,
      child,
      s2 as never,
      newNoLlmCounters(),
      "semantic_scholar",
    );
    expect(edge?.relation).toBe("baseline_only");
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
    ["well known", "ByteNet is a popular network. We study recurrent models on characters."],
  ])("somebody else's, weak: %s", (_name, abstract) => {
    expect(withAbstract(abstract)).toBe("baseline_only");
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
