/**
 * #710 (KD precision read): a sentence that states a difference in a
 * training schedule / hyperparameter, with the SETTING noun as the subject of
 * the contrast (“this schedule slightly differs from (Kim et al., 2016)”) or a
 * contrast about where a hyperparameter is optimal (“unlike DKD, where optimal
 * performance is achieved at α = 1 [50], RLD generally prefers larger α
 * values”), is not a method contrast. #588 type 3 (`SETTING_CONTRAST`) only
 * caught the “differs from X's setting” form. Strict only: these become
 * `baseline_only`; genuine method contrasts that mention a schedule or a
 * hyperparameter stay strong (pinned below, cf. reportingContrastR588.test.ts).
 */
import { describe, expect, it } from "vitest";
import { classifyS2Pair, v1RelationFor } from "../../../src/lineage/classify/apiRelations.js";

type Paper = { title: string; year: number; authors: string[] };

const SEQ_KD: Paper = {
  title: "Sequence-Level Knowledge Distillation",
  year: 2016,
  authors: ["Yoon Kim", "Alexander M. Rush"],
};
const DKD: Paper = {
  title: "Decoupled Knowledge Distillation",
  year: 2022,
  authors: ["Borui Zhao", "Quan Cui", "Renjie Song", "Yiyu Qiu", "Jiajun Liang"],
};
const FSP: Paper = {
  title:
    "A Gift from Knowledge Distillation: Fast Optimization, Network Minimization and Transfer Learning",
  year: 2017,
  authors: ["Junho Yim", "Donggyu Joo", "Jihoon Bae", "Junmo Kim"],
};

function relationOf(cited: Paper, citing: string, contexts: string[]): string {
  const r = classifyS2Pair({
    found: true,
    intents: [],
    contexts,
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

const BAN = "Born Again Neural Networks";
const RLD = "Knowledge Distillation with Refined Logits";
const SCHEDULE =
  "5 after an epoch (this schedule slightly differs from (Kim et al., 2016), but worked better for the teacher model in our experiments).";
const ALPHA =
  "Additionally, we reveal an important phenomenon: unlike DKD, where optimal performance is achieved at α = 1 [50], RLD generally prefers larger α values.";

describe("#710: a schedule / hyperparameter difference is not a method contrast", () => {
  it("Born Again ← Sequence-Level KD: “this schedule slightly differs from (Kim et al., 2016)”", () => {
    expect(relationOf(SEQ_KD, BAN, [SCHEDULE])).toBe("baseline_only");
  });

  it("RLD ← DKD: “unlike DKD, where optimal performance is achieved at α = 1”", () => {
    expect(relationOf(DKD, RLD, [ALPHA])).toBe("baseline_only");
  });

  it.each([
    "Our learning rate schedule differs from (Kim et al., 2016), as we decay it every epoch.",
    "The hyperparameter setting slightly differs from Kim et al. (2016) because of memory limits.",
    "Our batch size differs from (Kim et al., 2016) due to hardware constraints.",
    "This training setup is different from (Kim et al., 2016), but gave better perplexity.",
    "The learning rate in our experiments differs from (Kim et al., 2016).",
  ])("synthetic setting-subject form: %s", (sentence) => {
    expect(relationOf(SEQ_KD, "Some Distillation Paper", [sentence])).toBe("baseline_only");
  });
});

describe("#710: method contrasts stay strong", () => {
  it("Born Again ← FSP: “Our work differs from (Yim et al., 2017) in several key ways.”", () => {
    expect(
      relationOf(FSP, BAN, [
        "Key differences Our work differs from (Yim et al., 2017) in several key ways.",
      ]),
    ).toBe("contrasts");
  });

  it.each([
    // setting noun not the subject of the contrast
    "Our method differs from (Kim et al., 2016) in the training schedule: we distill on the fly from sampled sequences.",
    "Unlike (Kim et al., 2016), we do not train the student on beam-search outputs of the teacher.",
    // a setting noun as subject but a method noun says what differs
    "Our training schedule differs from (Kim et al., 2016) because we propose a new curriculum-based distillation method.",
    "This training setup differs from (Kim et al., 2016) in that we use a novel sequence-level loss.",
    // a schedule word that is not a setting noun
    "Our schedule-free method differs from (Kim et al., 2016), which requires a decayed learning rate.",
    "Our curriculum differs from (Kim et al., 2016) in that we distill on the fly from sampled sequences.",
  ])("Kim & Rush: %s", (sentence) => {
    expect(relationOf(SEQ_KD, "Some Distillation Paper", [sentence])).toBe("contrasts");
  });

  it.each([
    "Unlike DKD [50], which decouples the KD loss with a fixed α = 1, our method learns the weights adaptively.",
    "Unlike DKD [50], where the best accuracy is achieved at β = 8, our approach removes the balancing weight by normalizing the logits.",
    "Unlike DKD [50], our method prefers larger α values because it rescales the non-target logits.",
    "Unlike DKD [50], we do not decouple the target and non-target classes.",
  ])("DKD: %s", (sentence) => {
    expect(relationOf(DKD, "Some Logit Distillation Paper", [sentence])).toBe("contrasts");
  });
});
