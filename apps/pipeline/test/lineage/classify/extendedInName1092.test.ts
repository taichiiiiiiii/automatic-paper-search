/**
 * #1092: "Federated Extended MNIST" is a dataset; its "Extended" made FedProx
 * extend LEAF. The sentences marked (S2) are citation contexts Semantic
 * Scholar returned.
 */
import { describe, expect, it } from "vitest";
import {
  classifyS2Pair,
  type PairSignals,
  v1RelationFor,
} from "../../../src/lineage/classify/apiRelations.js";
import { cueInsideName } from "../../../src/lineage/classify/citedTarget.js";

const leaf = {
  title: "LEAF: A Benchmark for Federated Settings",
  authors: ["Sebastian Caldas", "Peter Wu", "Tian Li", "Jakub Konecný"],
  year: 2018,
};
const emnist = {
  title: "EMNIST: Extending MNIST to handwritten letters",
  authors: ["Gregory Cohen", "Saeed Afshar", "Jonathan Tapson", "André van Schaik"],
  year: 2017,
};
const swin = {
  title: "Swin Transformer: Hierarchical Vision Transformer using Shifted Windows",
  authors: ["Ze Liu", "Yutong Lin", "Yue Cao"],
  year: 2021,
};
const rcnn = {
  title: "Rich Feature Hierarchies for Accurate Object Detection and Semantic Segmentation",
  authors: ["Ross B. Girshick", "Jeff Donahue", "Trevor Darrell", "Jitendra Malik"],
  year: 2014,
};

function rel(cited: PairSignals["cited"], contexts: string[], extra: Partial<PairSignals> = {}) {
  const r = classifyS2Pair({
    found: true,
    intents: ["methodology"],
    contexts,
    isInfluential: true,
    cited,
    citingTitle: "Some Citing Paper",
    ...extra,
  });
  return v1RelationFor(r.relation, { contrast: r.contrast, targetsCited: r.singleTarget });
}

describe("“Extended” inside a name is not an extends cue (#1092)", () => {
  it("LEAF -> FedProx and EMNIST -> FedProx (S2)", () => {
    const s =
      "We then study a more complex 62-class Federated Extended MNIST (Cohen et al., 2017; Caldas et al., 2018) (FEMNIST) dataset using the same model.";
    expect(rel(leaf, [s])).toBe("baseline_only");
    expect(rel(emnist, [s])).toBe("baseline_only");
  });

  it.each([
    "Datasets and models: We evaluate the performance of FedOLF on the Extended MNIST (EMNIST) [51], CIFAR-10 [20], CIFAR-100 [20] and CINIC-10 [52] datasets.",
    "We juxtapose SVHN vs CIFAR10 and MNIST vs FMNIST plus Extended MNIST (EMNIST) (Cohen et al., 2017).",
    "We evaluate the diverse client selection approach utilizing both synthetic and real federated data—Federated Extended MNIST (FEMNIST) (Cohen et al., 2017).",
    "We demonstrate the effectiveness of ICAL using standard image datasets including MNIST (LeCun et al., 1998), Repeated MNIST (Kirsch et al., 2019), Extended MNIST (EMNIST) (Cohen et al., 2017), fashion-MNIST, and CIFAR10 (Krizhevsky et al., 2009).",
  ])("EMNIST as a dataset (S2): %s", (s) => {
    expect(rel(emnist, [s])).toBe("baseline_only");
  });

  it("another cue on the cited paper still counts in the same sentence", () => {
    expect(
      rel(swin, ["We extend Swin Transformer [28] and test it on Federated Extended MNIST [5]."]),
    ).toBe("extends");
  });
});

describe("a real extends stays (#1092)", () => {
  it.each([
    ["sentence start", "Extended Swin Transformer [28] is our main contribution."],
    ["after a sentence", "This is our main result. Extended Swin Transformer [28] is faster."],
    ["title-case heading", "3.2 Our Model With Extended Swin Transformer [28] and Local Windows"],
    ["We Extend", "We Extend Swin Transformer [28] to video."],
    ["We Extended", "In this work We Extended Swin Transformer [28] to video."],
    ["we extended", "In this work we extended Swin Transformer [28] to video."],
    ["our Extended", "Here our Extended Swin Transformer [28] takes video clips."],
    [
      "we propose Extended",
      "For video we propose Extended Swin Transformer [28] with new windows.",
    ],
    ["extended version of", "Our network is an extended version of Swin Transformer [28]."],
    ["Extended version of", "Our network is the Extended version of Swin Transformer [28]."],
    ["an extension of", "Our network is an extension of Swin Transformer [28]."],
    ["all caps", "IN THIS WORK WE USE THE EXTENDED SWIN TRANSFORMER [28] ON VIDEO."],
    ["lower case", "In this work we train the extended Swin Transformer [28] on video."],
  ])("%s", (_name, s) => {
    expect(rel(swin, [s])).toBe("extends");
  });
});

describe("cueInsideName (#1092)", () => {
  const at = (s: string, cue = "Extended") => cueInsideName(s, s.indexOf(cue), cue);

  it("needs a word before, a capital after, and running text", () => {
    expect(at("we use Extended MNIST here")).toBe(true);
    expect(at("we use MNIST, Extended-MNIST and others")).toBe(true);
    expect(at("we use MNIST [19], Extended MNIST and others")).toBe(true);
    expect(at("Extended MNIST is used here")).toBe(false);
    expect(at("used here. Extended MNIST is large")).toBe(false);
    expect(at("used here [3]. Extended MNIST is large")).toBe(false);
    expect(at("the Extended version is large")).toBe(false);
    expect(at("we Extended MNIST here")).toBe(false);
    expect(at("Results on the Extended MNIST With Federated Learning")).toBe(false);
  });

  it("only for the listed cue word", () => {
    expect(at("we use extended MNIST here", "extended")).toBe(false);
    expect(at("we use EXTENDED MNIST here", "EXTENDED")).toBe(false);
    expect(at("we use Generalized Advantage Estimation here", "Generalized")).toBe(false);
  });

  it("“Improved” / “Modified” in a name never was a cue on its own", () => {
    expect(rel(swin, ["In this work we train the Improved Swin Transformer [28] on video."])).toBe(
      "baseline_only",
    );
    expect(rel(swin, ["In this work we train the Modified Swin Transformer [28] on video."])).toBe(
      "baseline_only",
    );
  });
});

describe("no weak label becomes strong (#1085, #1092)", () => {
  // The build cue is dropped, but the sentence was already read as usage: it
  // must not fall through to the contrast rules.
  it("a usage sentence with a name cue and a contrast word", () => {
    const s = "Unlike EMNIST [5] itself, we split the Extended MNIST dataset [5] by its writers.";
    expect(rel(emnist, [s.replace("Extended", "extended")])).toBe("baseline_only");
    expect(rel(emnist, [s])).toBe("baseline_only");
  });

  it("the same with another work's longer name", () => {
    const own = "R-CNN [11] upgraded the classifier.";
    const names = "as in Faster R-CNN [3] and others";
    const s =
      "Unlike R-CNN [11], we train a variant of Faster R-CNN library models with shared layers.";
    expect(rel(rcnn, [own, s])).toBe("baseline_only");
    expect(rel(rcnn, [own, names, s])).toBe("baseline_only");
  });
});

// #1089: a pair that loses its wrong contrast may get `extends` from its
// other evidence. That is strong -> strong; both ways are pinned here (the
// other direction is the block below).
describe("a dropped contrast can give way to extends (#1085, #1089)", () => {
  const OWN = "R-CNN [11] upgraded the second-stage classifier to a convolutional network.";
  const NAMES = "The best reported detectors are Faster R-CNN [3] and its variants.";
  const WRONG = "Unlike Faster R-CNN, our detector has no proposal stage.";

  it("through the citing paper's abstract", () => {
    const citingAbstract = "We build on R-CNN and add a mask branch.";
    // Without the longer name's marker the contrast stands and the abstract is not read.
    expect(rel(rcnn, [OWN, WRONG], { citingAbstract })).toBe("contrasts");
    expect(rel(rcnn, [OWN, NAMES, WRONG], { citingAbstract })).toBe("extends");
    expect(rel(rcnn, [OWN, NAMES, WRONG])).toBe("baseline_only");
  });

  it("through a scope build in another context", () => {
    const scope =
      "While R-CNN [11] uses region proposals with one classifier, our convolutional application of region proposals shares all layers.";
    expect(rel(rcnn, [OWN, WRONG, scope])).toBe("contrasts");
    expect(rel(rcnn, [OWN, NAMES, WRONG, scope])).toBe("extends");
  });
});

// #1089: the reverse is strong -> strong too. A pair that loses its wrong
// `extends` may get `contrasts` from the same sentence, another context or
// the abstract.
describe("a dropped extends can give way to contrasts (#1085, #1092, #1089)", () => {
  const OWN = "R-CNN [11] upgraded the second-stage classifier to a convolutional network.";
  const NAMES = "The best reported detectors are Faster R-CNN [3] and its variants.";
  const WRONG = "Our detector is a variant of Faster R-CNN with shared layers.";
  // Without the longer name's marker the cue is read as about R-CNN (`extends`).

  it("in the same sentence", () => {
    const s = "Unlike R-CNN [11], we train a variant of Faster R-CNN with shared layers.";
    expect(rel(rcnn, [OWN, s])).toBe("extends");
    expect(rel(rcnn, [OWN, NAMES, s])).toBe("contrasts");
  });

  it("through another context", () => {
    const contrast = "Unlike R-CNN [11], our detector has no proposal stage.";
    expect(rel(rcnn, [OWN, WRONG, contrast])).toBe("extends");
    expect(rel(rcnn, [OWN, NAMES, WRONG, contrast])).toBe("contrasts");
  });

  it("through the citing paper's abstract", () => {
    const citingAbstract = "Unlike R-CNN, we remove the proposal stage.";
    expect(rel(rcnn, [OWN, WRONG], { citingAbstract })).toBe("extends");
    expect(rel(rcnn, [OWN, NAMES, WRONG], { citingAbstract })).toBe("contrasts");
  });

  it("through another context when “Extended” is part of a name", () => {
    const dataset =
      "We then study a more complex 62-class Federated Extended MNIST (Cohen et al., 2017) (FEMNIST) dataset using the same model.";
    const contrast = "Unlike EMNIST [5], our method does not need labelled writers.";
    // Lower case is still read as a cue (`extends`).
    expect(rel(emnist, [dataset.replace("Extended", "extended"), contrast])).toBe("extends");
    expect(rel(emnist, [dataset, contrast])).toBe("contrasts");
  });
});
