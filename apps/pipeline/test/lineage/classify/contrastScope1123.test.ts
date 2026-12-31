/**
 * #1123, second round: a contrast cue that states no difference of method.
 *  - only the data set / evaluation differs (TransR <- TransH, published);
 *  - only an inability is stated (Practical Neural Network Performance
 *    Prediction <- Neural Architecture Search, rehearsal).
 * And the guard left open by the review of #1125: “Unlike X, we … because …
 * [N]” when [N] is X's own paper and its title does not carry the name.
 */
import { describe, expect, it } from "vitest";
import {
  classifyS2Pair,
  type PairSignals,
  v1RelationFor,
} from "../../../src/lineage/classify/apiRelations.js";
import { classifyPairApiOnly, newNoLlmCounters } from "../../../src/lineage/theme/noLlmRelation.js";
import { newS2RelationStats } from "../../../src/lineage/theme/s2Relations.js";

const transh = {
  title: "Knowledge Graph Embedding by Translating on Hyperplanes",
  authors: ["Zhen Wang", "Jianwen Zhang", "Jianlin Feng", "Zheng Chen"],
  year: 2014,
};
const nas = {
  title: "Neural Architecture Search with Reinforcement Learning",
  authors: ["Barret Zoph", "Quoc V. Le"],
  year: 2016,
};
const edsr = {
  title: "Enhanced Deep Residual Networks for Single Image Super-Resolution",
  authors: ["Bee Oh Lim", "Sanghyun Son", "Heewon Kim", "Seungjun Nah", "Kyoung Mu Lee"],
  year: 2017,
  short_abstract:
    "In this paper, we develop an enhanced deep super-resolution network (EDSR) with performance exceeding those of current state-of-the-art SR methods.",
};
/** Its name, ByteNet, is in the abstract, not in the title. */
const bytenet = {
  title: "Neural Machine Translation in Linear Time",
  authors: ["Nal Kalchbrenner", "Lasse Espeholt", "Karen Simonyan"],
  year: 2016,
};
const BYTENET_ABSTRACT =
  "We present a novel neural network for processing sequences. The ByteNet is a one-dimensional convolutional neural network that is composed of two parts.";

function rel(cited: PairSignals["cited"], contexts: string[], extra: Partial<PairSignals> = {}) {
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

const TRANSR =
  "Since the freebase part of our data set is built by ourselves, different from the ones in (Wang et al. 2014), the evaluation results cannot be compared directly with those reported in (Wang et al. 2014).";
const BAKER =
  "While we do not have the computational resources—even with this speedup—to run the full experiment from Zoph et al. [25], we believe that this is a promising result for future large scale architecture searches.";

describe("only the data set or the evaluation differs (#1123)", () => {
  it.each([
    ["TransR <- TransH (published)", TRANSR],
    ["the data set", "Our data set is slightly different from the one used in (Wang et al. 2014)."],
    ["a split", "The test split we use differs from that of (Wang et al. 2014) on Freebase."],
    [
      "we cannot compare",
      "Because our benchmark is different from the benchmark in (Wang et al. 2014), we cannot compare the results directly.",
    ],
    [
      "not comparable",
      "Our evaluation protocol differs from the one in (Wang et al. 2014), so the numbers are not directly comparable.",
    ],
  ])("%s", (_name, s) => {
    expect(rel(transh, [s])).toBe("baseline_only");
  });

  it.each([
    [
      "a method noun",
      "Our data set is different from the one in (Wang et al. 2014), and our scoring network has a space per relation, so the results cannot be compared directly.",
    ],
    [
      "a second contrast",
      "Our data set is different from the one in (Wang et al. 2014), and in contrast to hyperplanes every relation has a space, so the results cannot be compared directly.",
    ],
    [
      "whereas",
      "Our data set is different from the one in (Wang et al. 2014), whereas entities live in relation spaces, so the results cannot be compared directly.",
    ],
    [
      "a first-person clause",
      "Our data set is different from the one in (Wang et al. 2014), and we project entities into relation spaces, so the results cannot be compared directly.",
    ],
    [
      "a further clause that is not about the results",
      "Our data set is different from the one in (Wang et al. 2014), as entities are projected into relation spaces.",
    ],
    [
      "something on the data set differs",
      "On our data set, the sampling of negative triples is different from the one in (Wang et al. 2014).",
    ],
    [
      "training data can be the method",
      "Our training data is different from the data in (Wang et al. 2014) used for Freebase.",
    ],
    [
      "the data set differs from a method",
      "Our benchmark is different from hyperplane translation in (Wang et al. 2014) on Freebase.",
    ],
    [
      "evaluation is mentioned, the method differs",
      "Unlike (Wang et al. 2014), we project entities into relation spaces and evaluate on a larger data set.",
    ],
  ])("stays a contrast: %s", (_name, s) => {
    expect(rel(transh, [s])).toBe("contrasts");
  });

  it.each<[string, PairSignals["cited"], string]>([
    [
      "NeRF in the Wild (published)",
      {
        title: "NeRF in the Wild: Neural Radiance Fields for Unconstrained Photo Collections",
        authors: ["Ricardo Martin-Brualla"],
        year: 2021,
      },
      "Unlike previous NeRF works [31] that mainly focus on per-scene training, we train our entire network across different scenes on the DTU dataset.",
    ],
    [
      "Vision Mamba (published)",
      {
        title:
          "Vision Mamba: Efficient Visual Representation Learning with Bidirectional State Space Model",
        authors: ["Lianghui Zhu"],
        year: 2024,
      },
      "As opposed to [110], we do not use the CLS token.",
    ],
  ])("stays a contrast: %s", (_name, cited, s) => {
    expect(rel(cited, [s])).toBe("contrasts");
  });
});

describe("only an inability is stated (#1123)", () => {
  it.each([
    ["Practical Neural Network Performance Prediction <- NAS (rehearsal)", BAKER],
    [
      "cannot reproduce",
      "While we cannot reproduce the full results of Zoph et al. [25], we still believe that our findings are informative for the community.",
    ],
  ])("%s", (_name, s) => {
    expect(rel(nas, [s])).toBe("baseline_only");
  });

  it.each([
    [
      "the main clause states the method",
      "While we cannot run the full experiment of Zoph et al. [25], we share the weights across all of the child models.",
    ],
    [
      "what is missing is not an experiment",
      "While we do not have the controller of Zoph et al. [25], we believe that this is a promising result for large searches.",
    ],
    [
      "it is the cited paper that is not able to",
      "While Zoph et al. [25] do not have the resources to run the full experiment, we believe that this is a promising result.",
    ],
    [
      "another contrast cue",
      "While we cannot run the full experiment of Zoph et al. [25], we believe that this result shows a search different from [25].",
    ],
    [
      "a replacement",
      "While we cannot run the full experiment of Zoph et al. [25], we believe that this result favours sharing weights instead of training from scratch.",
    ],
    [
      "the opinion goes on about the citing method",
      "While we cannot run the full experiment of Zoph et al. [25], we believe that this result shows that our controller needs fewer samples.",
    ],
  ])("stays a contrast: %s", (_name, s) => {
    expect(rel(nas, [s])).toBe("contrasts");
  });
});

describe("other evidence of a pair that lost such a contrast (#1123)", () => {
  const names = "The best model on this task is TransH (Wang et al. 2014) by a clear margin.";
  const build = "We extend TransH with a separate space for each of the relations.";
  const contrast = "Unlike TransH, we embed entities and relations in separate spaces.";

  it("a contrast of method in another sentence or in the abstract still counts", () => {
    const real =
      "Unlike TransH (Wang et al. 2014), we embed entities and relations in separate spaces.";
    expect(rel(transh, [TRANSR, real])).toBe("contrasts");
    expect(rel(transh, [names, TRANSR], { citingAbstract: contrast })).toBe("contrasts");
  });

  it("the abstract does not turn it into extends", () => {
    expect(rel(transh, [names], { citingAbstract: build })).toBe("extends");
    expect(rel(transh, [names, TRANSR], { citingAbstract: build })).toBe("baseline_only");
  });

  it("so a line the dataset guard published as weak stays weak", async () => {
    const parent = { ...transh, paperId: "s2:transh" };
    const child = {
      title: "A Benchmark for Knowledge Graph Completion",
      abstract: build,
      paperId: "s2:child",
    };
    const signals: PairSignals = {
      found: true,
      intents: ["methodology"],
      contexts: [names, TRANSR],
      isInfluential: true,
    };
    const s2 = {
      source: { lookup: async () => ({ kind: "pair" as const, signals }) },
      provider: null,
      stats: newS2RelationStats(),
    };
    const counters = newNoLlmCounters();
    const list = "semantic_scholar";
    const edge = await classifyPairApiOnly(parent, child, child, s2 as never, counters, list);
    expect(edge?.relation).toBe("baseline_only");
  });
});

describe("[N] is the named work's own paper, its title lacks the name (#1123, review of #1125)", () => {
  const s =
    "Unlike ByteNet, we avoid dilation because it needs many layers for long sentences [11].";

  it.each(["abstract", "short_abstract", "tldr"])("the name is in its %s", (field) => {
    expect(rel({ ...bytenet, [field]: BYTENET_ABSTRACT }, [s])).toBe("contrasts");
  });

  it("singular and plural are the same name", () => {
    const cited = { ...bytenet, abstract: BYTENET_ABSTRACT };
    expect(rel(cited, [s.replace("ByteNet", "ByteNets")])).toBe("contrasts");
    const plural = BYTENET_ABSTRACT.replace("The ByteNet is", "ByteNets are");
    expect(rel({ ...bytenet, abstract: plural }, [s])).toBe("contrasts");
  });

  it("DBPN -> EDSR (was published) stays weak: the EDSR abstract does not use DenseNet", () => {
    const dbpn =
      "Unlike the original DenseNets, we avoid dropout and batch norm, which are not suitable for SR, because they remove the range flexibility of the features [30].";
    expect(rel(edsr, [dbpn])).toBe("baseline_only");
  });

  it("the cited paper is there under another name: the name is not its own", () => {
    const cited = { ...edsr, short_abstract: "We propose EDSR, which outperforms DenseNet." };
    const other =
      "Unlike DenseNet, we remove the batch norm layers in the same way as EDSR [30] does.";
    expect(rel(cited, [other])).toBe("baseline_only");
  });

  it("known limit: without an abstract nothing shows that the name is its own", () => {
    expect(rel(bytenet, [s])).toBe("baseline_only");
  });
});
