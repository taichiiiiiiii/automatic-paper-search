/**
 * R2-78b (#673 follow-up, design 41): the sentence checks that remove a weak
 * citation-function label when its own sentence contradicts it. Each error
 * type of the gold set (R2-78) has RED cases (label removed) and GREEN cases
 * (label kept, incl. near misses read on the published themes).
 */
import { CITATION_FUNCTIONS, type CitationFunction } from "@paperpilot/core/citation-function";
import { describe, expect, it } from "vitest";
import {
  citationFunctionFor,
  citationFunctionVeto,
} from "../../../src/lineage/classify/citationFunction.js";

const veto = (fn: CitationFunction, s: string | null, rule = "phrase_usage") =>
  citationFunctionVeto(fn, s, rule);

describe("R2-78b sentence checks", () => {
  it("compares: a bare state-of-the-art claim on a benchmark is not a comparison", () => {
    for (const s of [
      "For this task, DPT sets a new state of the art on the challenging ADE20K [56] and Pascal Context [28] datasets.",
      "The aim of this paper is to advance the state-of-the-art in Bayesian inference on GP-SSMs.",
      "Table 3 shows our state-of-the-art results on the recently released PASCAL Context dataset [36].",
    ]) {
      expect(veto("compares", s, "phrase_compare")).toBe("sota_claim_only");
    }
    // An explicit comparison keeps it.
    for (const s of [
      "Our best model attains a state-of-the-art performance of 53.63%, outperforming SETR [67].",
      "We evaluate CaPT using a broad spectrum of baselines, including CoOp [7] and DePT [1], our recently proposed state-of-the-art approach.",
      "We show that this method is comparable to the other state-of-the-art methods such as MipNeRF360 [Barron et al. 2022].",
      "Our model achieves error rates 8% lower than prior techniques, while training faster than mip-NeRF 360 (the previous state-of-the-art).",
    ]) {
      expect(veto("compares", s, "phrase_compare")).toBeNull();
    }
  });

  it("compares: a comparison somebody else reported is not the citing paper's", () => {
    expect(
      veto(
        "compares",
        "Mip-NeRF 360 showed that this approach significantly improves speed compared to prior strategies [1].",
        "phrase_compare",
      ),
    ).toBe("reported_finding");
    // The citing paper's own table / its own voice stays a comparison.
    expect(
      veto(
        "compares",
        "Table 8 shows that FlashConv accelerates S4 by 2×, outperforming Transformers by 5.8×.",
        "phrase_compare",
      ),
    ).toBeNull();
    expect(
      veto("compares", "We found that our method outperforms S4 [3] on LRA.", "phrase_compare"),
    ).toBeNull();
    // A results-table row is never checked (it has no sentence).
    expect(veto("compares", "state of the art 76.8 34.2", "table_row")).toBeNull();
  });

  it("uses_resource: negations, similarity remarks, comparisons, no actor", () => {
    expect(
      veto(
        "uses_resource",
        "We are unable to use the left/right image split evaluation procedure from NeRF-W [19].",
      ),
    ).toBe("negated_use");
    expect(
      veto("uses_resource", "We have not used these additional scalings in our experiments [3]."),
    ).toBe("negated_use");
    expect(
      veto(
        "uses_resource",
        "These approaches are similar to “NeRF in the Wild” [28], which also uses a latent code.",
      ),
    ).toBe("similarity_remark");
    expect(
      veto(
        "uses_resource",
        "Our approach is closely inspired by KiloNeRF [25], which uses similar insights.",
      ),
    ).toBe("similarity_remark");
    expect(
      veto(
        "uses_resource",
        "We compare several S4 variants to simpler diagonal SSMs called S4D [3].",
      ),
    ).toBe("states_comparison");
    expect(
      veto(
        "uses_resource",
        "For instance, external models can be used to acquire depth supervision [6, 29, 34].",
      ),
    ).toBe("no_actor");
    // Kept: the citing paper uses it, actively or in an agentless passive.
    for (const s of [
      "We use the GTA dataset [55], which contains 24,966 synthetic images.",
      "Our implementation of Skip Tuning is based on the open-source repository of DePT [39].",
      "Experiments are conducted on the GTA5 dataset [31].",
      "Inspired by Liu et al. (2021), we use the pattern from Manual Prompt but learn the embeddings.",
      "We use the dataset of [3]; we did not tune it further.",
    ]) {
      expect(veto("uses_resource", s)).toBeNull();
    }
  });

  it("follows_setup: adopting a method is not following a setup; departing from it neither", () => {
    for (const s of [
      "We follow a simple gradient-based approach [12, 14] where we directly optimize the visual prompt via backpropagation.",
      "Building upon the MS2D foundation, we introduce an SE block following EfficientVMamba [38].",
    ]) {
      expect(veto("follows_setup", s, "phrase_protocol")).toBe("method_not_setup");
    }
    expect(
      veto(
        "follows_setup",
        "Instead of the plateau scheduler used in [9], we use a cosine annealing learning rate scheduler.",
        "phrase_protocol",
      ),
    ).toBe("departs_from_setup");
    expect(
      veto(
        "follows_setup",
        "An alternative is to follow an autoregressive training strategy [as in Turner, 2011].",
        "phrase_protocol",
      ),
    ).toBe("no_actor");
    // Kept: a setup (incl. stated deviations inside it, agentless “Following X”).
    for (const s of [
      "Our prompt tuning setup follows the procedure of Lester et al. (2021) except that we use a prompt length of 10 and did not use dropout on the attention scores.",
      "The LRA dataloaders are borrowed from Smith et al. (2022), the hyperparameters largely taken from (Orvieto et al., 2023).",
      "Few-Shot Setting Following previous works (Gao et al., 2021; Min et al., 2021),",
      "To train the generative radiance ﬁeld, we follow a similar patch sampling strategy as GRAF [46].",
      "Following (Zhou et al., 2022a), we use the few-shot evaluation protocol.",
    ]) {
      expect(veto("follows_setup", s, "phrase_protocol")).toBeNull();
    }
  });

  it("mentions: a sentence that states a use, contrast or comparison is not a bare mention", () => {
    expect(
      veto(
        "mentions",
        "In our implementation, we speciﬁcally apply the integrated positional encoding proposed in mip-NeRF [3].",
        "context_no_cue",
      ),
    ).toBe("mention_states_use");
    expect(
      veto(
        "mentions",
        "That is, we supervise a NeRF with relative depth instead of absolute depth [11, 49].",
        "context_no_cue",
      ),
    ).toBe("mention_states_contrast");
    expect(
      veto(
        "mentions",
        "SGConv achieves a 1% improvement in average accuracy upon well-tuned S4 variants [3].",
        "context_no_cue",
      ),
    ).toBe("mention_states_comparison");
    expect(
      veto(
        "mentions",
        "Here we draw inspiration from research on NeRFs in the wild [22].",
        "context_no_cue",
      ),
    ).toBe("mention_states_use");
    for (const s of [
      "We refer readers to Liu et al. (2021a) for a comprehensive survey in the topic of prompt learning in NLP.",
      "PixelNeRF [36], IBRNet [31], and GRF [29] condition NeRF on predicted image features while Tancik et al.",
      "Deconvolution methods [38, 2] learn deconvolution layers to up-sample the low-resolution predictions.",
    ]) {
      expect(veto("mentions", s, "context_no_cue")).toBeNull();
    }
  });

  it("s2_result: S2's result intent is kept only on a sentence about results", () => {
    expect(
      veto(
        "s2_result",
        "Li and Liang (2021) focus on left-to-right LMs, whereas we focus on masked LMs.",
        "intent_result",
      ),
    ).toBe("s2_result_without_results");
    expect(veto("s2_result", null, "intent_result")).toBe("s2_result_without_results");
    expect(
      veto(
        "s2_result",
        "In contrast, the distortion loss in [3] worsens the results.",
        "intent_result",
      ),
    ).toBeNull();
  });

  it("never touches the shown functions or cited_only", () => {
    const s = "We are unable to use X [3]; unlike [3], we set a new state of the art.";
    for (const fn of ["builds_on", "contrasts", "surveyed", "cited_only"] as const) {
      expect(veto(fn, s)).toBeNull();
    }
  });

  it("only removes: citationFunctionFor returns the table's function or null", () => {
    const cases: [string, string][] = [
      ["phrase_compare", "compares_with"],
      ["phrase_usage", "uses_resource"],
      ["phrase_protocol", "uses_resource"],
      ["context_no_cue", "background"],
      ["intent_result", "compares_with"],
    ];
    const s = "We are unable to use X; unlike [3] it sets a new state of the art.";
    for (const [rule, relation] of cases) {
      const table = citationFunctionFor({ rule, relation: relation as never }, "baseline_only");
      const now = citationFunctionFor(
        { rule, relation: relation as never, evidence: s },
        "baseline_only",
      );
      expect(now === null || now === table).toBe(true);
      expect(CITATION_FUNCTIONS).toContain(table);
    }
    // No sentence given (`undefined`): the table's answer, unchanged.
    expect(
      citationFunctionFor({ rule: "intent_result", relation: "compares_with" }, "baseline_only"),
    ).toBe("s2_result");
  });
});
