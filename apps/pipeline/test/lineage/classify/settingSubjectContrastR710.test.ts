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
const HINTON: Paper = {
  title: "Distilling the Knowledge in a Neural Network",
  year: 2015,
  authors: ["Geoffrey E. Hinton", "Oriol Vinyals", "Jeffrey Dean"],
};
// U+2010 hyphen in “Ji‐Hoon”, as in the published KD node and gold id 121.
const FSP: Paper = {
  title:
    "A Gift from Knowledge Distillation: Fast Optimization, Network Minimization and Transfer Learning",
  year: 2017,
  authors: ["Junho Yim", "Donggyu Joo", "Ji‐Hoon Bae", "Junmo Kim"],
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

/**
 * Opus review of #710: the first version was too broad. Temperature, weight
 * decay and warm-up are often the METHOD in KD / optimizer work; a design
 * modifier (“learnable”, “adaptive”, …) or an optimizer/schedule-design cue
 * (“optimizer”, “decouple”, “adapts”, “restarts”, …) says the setting is the
 * contribution; more nouns name the method. Each case below fails if the noun
 * list, the modifier window, the modifier/cue guards or the method nouns are
 * widened back.
 */
describe("#710 review: setting-noun rule stays narrow", () => {
  it.each([
    // dropped setting nouns (temperature / weight decay / warm-up)
    "Our adaptive temperature differs from Hinton et al. (2015), which uses a fixed temperature.",
    "Our learnable temperature differs from that of (Hinton et al., 2015).",
    "Our temperature is different from (Hinton et al., 2015).",
    "Our warm-up differs from (Hinton et al., 2015) because it is applied to the distillation weight.",
  ])("Hinton: %s", (sentence) => {
    expect(relationOf(HINTON, "Some Distillation Paper", [sentence])).toBe("contrasts");
  });

  it.each([
    // dropped setting noun (weight decay) with no other guard
    "Our weight decay differs from (Kim et al., 2016) because it is applied only to the student.",
    // optimizer / schedule-design cues
    "The learning rate of our optimizer differs from (Kim et al., 2016) in that it adapts per layer.",
    "Our weight decay differs from (Kim et al., 2016), as we decouple it from the gradient update.",
    "Our one-cycle schedule differs from (Kim et al., 2016), which restarts the learning rate.",
    "Our schedule differs from (Kim et al., 2016), as it anneals the distillation weight.",
    // design modifiers on a kept setting noun
    "Our dynamic batch size differs from (Kim et al., 2016) in several key ways.",
    "Our instance-wise learning rate differs from (Kim et al., 2016), which shares one value across samples.",
    "Our predicted schedule differs from (Kim et al., 2016) in several key ways.",
    "Our new schedule differs from (Kim et al., 2016) in several key ways.",
    "Our curriculum schedule differs from (Kim et al., 2016) in several key ways.",
    // more than two modifiers before the setting noun
    "Our teacher-guided per-sample distillation schedule differs from (Kim et al., 2016) in several key ways.",
  ])("Kim & Rush, design: %s", (sentence) => {
    expect(relationOf(SEQ_KD, "Some Distillation Paper", [sentence])).toBe("contrasts");
  });

  it.each(["model", "network", "strategy", "scheme", "design", "paradigm"])(
    "method noun “%s” keeps a setting-subject contrast strong",
    (noun) => {
      const sentence = `Our training schedule differs from (Kim et al., 2016) because our ${noun} distills on the fly from sampled sequences.`;
      expect(relationOf(SEQ_KD, "Some Distillation Paper", [sentence])).toBe("contrasts");
    },
  );

  it.each([
    "Our training schedule differs from (Kim et al., 2016): our student model is trained on sampled teacher sequences rather than beam outputs.",
    "The training schedule of our student model differs from (Kim et al., 2016) in that it distills on the fly.",
    "Our training recipe differs from (Kim et al., 2016), where the teacher model is frozen; we update the teacher model online.",
  ])(
    "“teacher/student model” outside the “for the … model” clause stays a method noun: %s",
    (sentence) => {
      expect(relationOf(SEQ_KD, "Some Distillation Paper", [sentence])).toBe("contrasts");
    },
  );

  it("“unlike DKD, where … α = 1, our student model learns α” stays a contrast (same as “our model”)", () => {
    const sentence =
      "Unlike DKD [50], where optimal performance is achieved at α = 1, our student model learns α jointly with its weights.";
    expect(relationOf(DKD, "Some Distillation Paper", [sentence])).toBe("contrasts");
  });

  it("“teacher model” is not a method noun (the #710 KD sentence stays demoted)", () => {
    expect(SCHEDULE).toMatch(/teacher model/);
    expect(relationOf(SEQ_KD, BAN, [SCHEDULE])).toBe("baseline_only");
  });

  it.each([
    "Our learning rate schedule differs from (Kim et al., 2016) in several key ways.",
    "Our cosine schedule differs from (Kim et al., 2016) in several key ways.",
    "Our cosine decay schedule differs from (Kim et al., 2016) in several key ways.",
  ])("a plain setting difference (≤2 modifiers, no cue) is still demoted: %s", (sentence) => {
    expect(relationOf(SEQ_KD, "Some Distillation Paper", [sentence])).toBe("baseline_only");
  });
});
