/**
 * #1123: "Unlike the original DenseNets, we avoid … because they remove the
 * range flexibility of the features [30]" made DBPN contrast EDSR (= [30]).
 * The compared work is DenseNet; [30] is only the source of the reason. The
 * sentences marked (published) are quotes of published or rehearsed edges.
 */
import { describe, expect, it } from "vitest";
import {
  classifyS2Pair,
  type PairSignals,
  v1RelationFor,
} from "../../../src/lineage/classify/apiRelations.js";
import {
  citedIdentity,
  contrastNamesOtherWork,
} from "../../../src/lineage/classify/citedTarget.js";
import { classifyPairApiOnly, newNoLlmCounters } from "../../../src/lineage/theme/noLlmRelation.js";
import { newS2RelationStats } from "../../../src/lineage/theme/s2Relations.js";

const edsr = {
  title: "Enhanced Deep Residual Networks for Single Image Super-Resolution",
  authors: ["Bee Oh Lim", "Sanghyun Son", "Heewon Kim", "Seungjun Nah", "Kyoung Mu Lee"],
  year: 2017,
};
const carn = {
  title: "Fast, Accurate, and Lightweight Super-Resolution with Cascading Residual Network",
  authors: ["Namhyuk Ahn", "Byungkon Kang", "Kyung-Ah Sohn"],
  year: 2018,
};
const resnet = {
  title: "Deep Residual Learning for Image Recognition",
  authors: ["Kaiming He", "Xiangyu Zhang", "Shaoqing Ren", "Jian Sun"],
  year: 2016,
};
/** Its name, ByteNet, is not in the title. */
const bytenet = {
  title: "Neural Machine Translation in Linear Time",
  authors: ["Nal Kalchbrenner", "Lasse Espeholt", "Karen Simonyan"],
  year: 2016,
};
const nerf = {
  title: "NeRF: Representing Scenes as Neural Radiance Fields for View Synthesis",
  authors: ["Ben Mildenhall", "Pratul P. Srinivasan", "Matthew Tancik"],
  year: 2020,
};
const switchT = {
  title:
    "Switch Transformers: Scaling to Trillion Parameter Models with Simple and Efficient Sparsity",
  authors: ["William Fedus", "Barret Zoph", "Noam Shazeer"],
  year: 2021,
};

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

const DBPN =
  "Unlike the original DenseNets, we avoid dropout and batch norm, which are not suitable for SR, because they remove the range flexibility of the features [30].";

describe("a contrast with another, named work (#1123)", () => {
  it("DBPN -> EDSR (published): the cited paper is the source of the reason", () => {
    expect(rel(edsr, [DBPN])).toBe("baseline_only");
    // Also when other contexts give the cited paper its name.
    expect(rel(edsr, ["We compare our network with EDSR [30] on Set5 and Set14.", DBPN])).toBe(
      "baseline_only",
    );
  });

  it.each([
    "In contrast to DenseNet, we remove batch norm since it hurts the range of the features [30].",
    "Unlike DenseNet and VGG, we remove batch norm because it hurts the features [30].",
    "Unlike the standard DenseNet, we remove the batch norm layers, as suggested in [30].",
    "Unlike DenseNet, we remove the batch norm layers in the same way as EDSR [30] does.",
  ])("the same shape: %s", (s) => {
    expect(rel(edsr, [s])).toBe("baseline_only");
  });

  it("the abstract does not turn it into extends (review of #1147)", () => {
    const citingAbstract = "We build on EDSR and add a feedback path.";
    const names = "The best network so far is EDSR [30] by a clear margin.";
    expect(rel(edsr, [names], { citingAbstract })).toBe("extends");
    expect(rel(edsr, [names, DBPN], { citingAbstract })).toBe("baseline_only");
    // A build cue in another citation sentence still counts.
    const builds = "We build on EDSR [30] and add a feedback path.";
    expect(rel(edsr, [builds, DBPN])).toBe("extends");
  });
});

describe("a correct contrast stays (#1123)", () => {
  it.each<[string, PairSignals["cited"], string[]]>([
    [
      "CARN (published)",
      carn,
      [
        "The cascading connections follow the design proposed in CARN [2] for mobile devices.",
        "Unlike CARN, we place 2 × 2 max-poolings before concatenating the intermediary features because the ﬁrst and second stages halve the resolutions of features.",
      ],
    ],
    [
      "ByteNet (rehearsal)",
      bytenet,
      [
        "Dilated convolutions were used for translation in ByteNet [11] with good results.",
        "In contrast to the conclusions drawn in WaveNet and ByteNet, we ﬁnd that the computational savings brought on by depthwise separable convolutions allow us to do away with dilation entirely.",
      ],
    ],
    [
      "NeRF [34] (published)",
      nerf,
      [
        "Unlike NeRF [34] that reconstructs a radiance field via a per-scene ”network memorization”, our MVSNeRF learns a generic network for radiance field reconstruction.",
      ],
    ],
    [
      "no party named (published)",
      switchT,
      [
        "Unlike most related works, we do not impose any auxiliary loss for load balance, such as described in Switch Transformer [10] and GShard [21].",
      ],
    ],
    [
      "only a marker (rehearsal)",
      resnet,
      [
        "So unlike [16], we simply adopt RoI pooling to extract 7 7 features, and attach two hidden 1,024-d fully-connected ( fc ) layers.",
      ],
    ],
  ])("%s", (_name, cited, contexts) => {
    expect(rel(cited, contexts)).toBe("contrasts");
  });

  it.each<[string, PairSignals["cited"], string[]]>([
    [
      "the named party is the cited paper, by a name the contexts give",
      bytenet,
      [
        "Dilated convolutions were used for translation in ByteNet [11] with good results.",
        "Unlike ByteNet, we drop the dilation because it is costly in practice [11].",
      ],
    ],
    [
      "the name fits the cited title (ResNet / Residual)",
      resnet,
      ["Unlike ResNets, we avoid the last activation because it blocks the signal [16]."],
    ],
    [
      "the acronym fits the cited title (CARN)",
      carn,
      ["Unlike CARN, we use a single branch because more branches cost memory [2]."],
    ],
    [
      "the cited title is unknown",
      { title: "" },
      ["Unlike DenseNet, we avoid batch norm because it hurts the features [30]."],
    ],
    [
      "the party comes up again before the citation",
      bytenet,
      ["Unlike ByteNet, we drop dilation because ByteNet needs many layers for it [11]."],
    ],
    [
      "a bare marker may be the party's own",
      bytenet,
      ["Unlike ByteNet, we do away with the dilated convolution layers entirely [11]."],
    ],
    [
      "an author name may be the party's own",
      bytenet,
      ["Unlike ByteNet, we do not use the dilation of Kalchbrenner et al. [11] at all."],
    ],
    [
      "the reason is in another sentence",
      bytenet,
      [
        "Dilated convolutions were used for machine translation with good results [11].",
        "Unlike ByteNet, we do away with the dilation of [11]. We do so because the layers are large [11].",
      ],
    ],
    [
      "a class of methods is not a named party",
      edsr,
      ["Unlike previous SISR methods, we avoid batch norm because it hurts the features [30]."],
    ],
    [
      "a family word is not a named party",
      edsr,
      ["Unlike CNNs, we avoid batch norm because it hurts the range of the features [30]."],
    ],
    [
      "a second cue contrasts the cited paper",
      edsr,
      [
        "Unlike DenseNet, we avoid batch norm because it hurts the features, and in contrast to EDSR [30] we keep the residual scaling.",
      ],
    ],
    [
      "the citation is in the clause about the party",
      bytenet,
      ["Unlike ByteNet, which stacks dilated layers [11], we use separable convolutions."],
    ],
  ])("%s", (_name, cited, contexts) => {
    expect(rel(cited, contexts)).toBe("contrasts");
  });
});

describe("the dataset guard after the false contrast is gone (#1123)", () => {
  // The citing paper reads as a benchmark paper, so relationGuard turns its
  // `contrasts` into `baseline_only`. It does not guard a quoted `extends`.
  const parent = { ...edsr, paperId: "s2:edsr" };
  const child = {
    title: "A Benchmark for Single Image Super-Resolution",
    abstract: "We build on EDSR and add a feedback path.",
    paperId: "s2:child",
  };
  const published = async (contexts: string[]) => {
    const signals: PairSignals = {
      found: true,
      intents: ["background", "methodology"],
      contexts,
      isInfluential: true,
      cited: parent,
      citingTitle: child.title,
      citingAbstract: child.abstract,
    };
    const s2 = {
      source: { lookup: async () => ({ kind: "pair" as const, signals }) },
      provider: null,
      stats: newS2RelationStats(),
    };
    const counters = newNoLlmCounters();
    const list = "semantic_scholar";
    return classifyPairApiOnly(parent, child, child, s2 as never, counters, list);
  };
  const names = "The best network so far is EDSR [30] by a clear margin.";

  it("a weak published line does not become extends, from the abstract", async () => {
    // Before #1123: contrasts, which the guard published as baseline_only.
    expect((await published([names]))?.relation).toBe("extends");
    expect((await published([names, DBPN]))?.relation).toBe("baseline_only");
  });

  it("a contrast that stays is still guarded", async () => {
    const real = "Unlike EDSR [30], we share the weights across all of the residual blocks.";
    const edge = await published([names, real]);
    expect(edge?.relation).toBe("baseline_only");
    expect(edge?.rationale).toContain("データセット/ベンチマーク論文が端点のため");
  });
});

describe("contrastNamesOtherWork (#1123)", () => {
  const at = (s: string, cue: string) =>
    contrastNamesOtherWork(s, s.indexOf(cue), cue, citedIdentity(edsr, [s]));

  it("is about contrast cues only", () => {
    expect(at(DBPN, "Unlike")).toBe(true);
    expect(at(DBPN.replace("Unlike", "Following"), "Following")).toBe(false);
  });
});
