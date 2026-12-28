/**
 * #1085: "a variant of Faster R-CNN from [39]" made RetinaNet build on R-CNN.
 * The citing paper calls the cited one "R-CNN [11]", so "R-CNN" is a name of
 * it, and the rule found that name inside "Faster R-CNN" (another work). The
 * contexts are the ones Semantic Scholar returned for the pair (the
 * conference and the journal version number the references differently).
 */
import { describe, expect, it } from "vitest";
import {
  classifyS2Pair,
  type PairSignals,
  v1RelationFor,
} from "../../../src/lineage/classify/apiRelations.js";
import { citedIdentity, withoutOtherNames } from "../../../src/lineage/classify/citedTarget.js";

const rcnn = {
  title: "Rich Feature Hierarchies for Accurate Object Detection and Semantic Segmentation",
  authors: ["Ross B. Girshick", "Jeff Donahue", "Trevor Darrell", "Jitendra Malik"],
  year: 2014,
};
const VARIANT =
  "We note that after publication, faster and more accurate results can now be obtained by a variant of Faster R-CNN from [39].";
const NAMES = [
  "FPN improves multi-scale predictions from fully convolutional networks (FCN) [36], as shown by its gains for RPN [3] and DeepMask-style proposals [14], as well at two-stage detectors such as Fast R-CNN [2] or Mask R-CNN [5].",
  "R-CNN [11] upgraded the second-stage classifier to a convolutional network yielding large gains in accuracy and ushering in the modern era of object detection.",
  "For each of the A anchors per spatial location, these 4 outputs predict the relative offset between the anchor and the groundtruth box (we use the standard box parameterization from RCNN [11]).",
  "Enabled by the focal loss, our simple one-stage RetinaNet detector outperforms all previous one-stage and two-stage detectors, including the best reported Faster R-CNN [3] system from [4].",
  "As popularized in the R-CNN framework [11], the first stage generates a sparse set of candidate object locations and the second stage classifies each candidate location as one of the foreground classes or as background using a convolutional neural network.",
];

function rel(contexts: string[], extra: Partial<PairSignals> = {}) {
  const r = classifyS2Pair({
    found: true,
    intents: ["methodology"],
    contexts,
    isInfluential: true,
    cited: rcnn,
    citingTitle: "Focal Loss for Dense Object Detection",
    ...extra,
  });
  return {
    r,
    v1: v1RelationFor(r.relation, { contrast: r.contrast, targetsCited: r.singleTarget }),
  };
}

describe("a cue on a longer name of another work (#1085)", () => {
  it("R-CNN -> RetinaNet is a plain citation, and the sentence is not its quote", () => {
    const { r, v1 } = rel([...NAMES, VARIANT]);
    expect(v1).toBe("baseline_only");
    expect(r.evidence).not.toBe(VARIANT);
  });

  it("the same for a contrast", () => {
    expect(rel([...NAMES, "Unlike Faster R-CNN, our detector has no proposal stage."]).v1).toBe(
      "baseline_only",
    );
  });

  it("the cited paper's own name still carries the cue", () => {
    expect(rel([...NAMES, "Our detector is a variant of R-CNN [11]."]).v1).toBe("extends");
    expect(rel([...NAMES, "Unlike R-CNN, our detector has no proposal stage."]).v1).toBe(
      "contrasts",
    );
    // Both names: the cue governs the cited one.
    expect(
      rel([...NAMES, "We build upon R-CNN [11], the predecessor of Faster R-CNN [3]."]).v1,
    ).toBe("extends");
  });

  it("the longer name's own paper keeps the relation", () => {
    const faster = {
      title: "Faster R-CNN: Towards Real-Time Object Detection with Region Proposal Networks",
      authors: ["Shaoqing Ren", "Kaiming He", "Ross B. Girshick", "Jian Sun"],
      year: 2015,
    };
    const contexts = [
      "The best reported Faster R-CNN [3] system uses a pyramid.",
      "Our detector extends Faster R-CNN [3] with a mask branch.",
    ];
    expect(rel(contexts, { cited: faster }).v1).toBe("extends");
  });
});

describe("which longer names are another work's (#1085)", () => {
  const names = (...contexts: string[]) => citedIdentity(rcnn, contexts).otherNames;
  const OWN = "R-CNN [11] upgraded the classifier.";

  it("only those the contexts give to another marker", () => {
    expect(names(OWN, "as in Faster R-CNN [3] and Mask R-CNN [5]")).toEqual([
      "faster r-cnn",
      "mask r-cnn",
    ]);
    expect(names(OWN, "as in Faster R-CNN and others")).toEqual([]);
    expect(names(OWN, "as in Deep R-CNN [11] and Deep R-CNN [3]")).toEqual([]);
  });

  it("not an ordinary word, a lower-case word or the start of a sentence", () => {
    expect(names(OWN, "as in The R-CNN [1] and Original R-CNN [1]")).toEqual([]);
    expect(names(OWN, "as in the improved R-CNN [1]")).toEqual([]);
    expect(names(OWN, "It works. Extended R-CNN [1] too.")).toEqual([]);
  });

  it("not a name from the cited paper's own title", () => {
    const fast = { title: "Fast R-CNN", authors: ["Ross B. Girshick"], year: 2015 };
    const id = citedIdentity(fast, [OWN, "such as Fast R-CNN [2] or Mask R-CNN [5]"]);
    expect(id.otherNames).toEqual(["mask r-cnn"]);
  });

  it("nothing without an inferred marker; whole names only are replaced", () => {
    const bert = { title: "BERT: Pre-training of Deep Transformers", authors: ["Jacob Devlin"] };
    const unknown = citedIdentity(bert, ["as in Sentence BERT [3, 5]"]);
    expect(unknown.marker).toBeNull();
    expect(unknown.otherNames).toEqual([]);
    const id = { aliases: ["r-cnn"], marker: 11, otherNames: ["faster r-cnn"] };
    expect(withoutOtherNames("Faster R-CNN, R-CNN and Faster R-CNNs", id)).toBe(
      "another work, R-CNN and Faster R-CNNs",
    );
  });
});
