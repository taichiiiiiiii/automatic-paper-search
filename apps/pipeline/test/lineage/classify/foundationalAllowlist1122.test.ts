/**
 * #1122 (option A): a foundational pattern matches the paper it is meant for,
 * not every title that starts with the same words. The first 7 titles are the
 * unintended hits the issue counted in 54,027 titles.
 */
import { describe, expect, it } from "vitest";
import { deriveRelation, isFoundationalAncestor } from "../../../src/lineage/classify/classify.js";

describe("foundational allowlist (#1122)", () => {
  it.each([
    "Neural Machine Translation in Linear Time",
    "Neural Machine Translation of Rare Words with Subword Units",
    "Long Short-Term Memory-Networks for Machine Reading",
    "Long short-term memory recurrent neural network architectures for large scale acoustic modeling",
    "Denoising diffusion probabilistic models for 3D medical image generation",
    "Attention Is All You Need for KV Cache in Diffusion LLMs",
    "DenseNet: Implementing Efficient ConvNet Descriptor Pyramids",
    // The same shape, not seen in the count.
    "Deep Residual Learning for Image Steganalysis",
    "Sequence to Sequence Learning for Event Prediction",
    "Generative Adversarial Nets for Speech Enhancement",
    "Auto-Encoding Variational Bayes for Topic Models",
    "Squeeze-and-Excitation Networks for Medical Images",
    // The whole title and more.
    "Deep Residual Learning for Image Recognition: A Survey",
    "Sequence to Sequence Learning with Neural Networks for Dialogue",
    "Neural Machine Translation by Jointly Learning to Align and Translate Documents",
  ])("not a foundational paper: %s", (title) => {
    expect(isFoundationalAncestor({ title })).toBe(false);
  });

  it.each([
    "Neural Machine Translation by Jointly Learning to Align and Translate",
    "Long Short-Term Memory",
    "Long short-term memory.",
    "Denoising Diffusion Probabilistic Models",
    "Attention Is All You Need",
    "Attention is All you Need",
    "Deep Residual Learning for Image Recognition",
    "Sequence to Sequence Learning with Neural Networks",
    "Generative Adversarial Nets",
    "Auto-Encoding Variational Bayes",
    "Squeeze-and-Excitation Networks",
    // Patterns left as they were.
    "Distilling the Knowledge in a Neural Network",
    "Mamba: Linear-Time Sequence Modeling with Selective State Spaces",
    "An Image is Worth 16x16 Words: Transformers for Image Recognition at Scale",
    "FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness",
  ])("still a foundational paper: %s", (title) => {
    expect(isFoundationalAncestor({ title })).toBe(true);
  });

  it("the rehearsed edge (Subword Units -> Monolingual Data) is no allowlist `extends`", async () => {
    const child = {
      title: "Improving Neural Machine Translation Models with Monolingual Data",
      year: 2016,
    };
    const edge = (title: string, year: number) =>
      deriveRelation({}, { parent: { title, year }, child });
    const subword = await edge("Neural Machine Translation of Rare Words with Subword Units", 2016);
    expect(subword?.provenance).not.toBe("foundational_allowlist");
    expect(subword?.relation).not.toBe("extends");
    const align = await edge(
      "Neural Machine Translation by Jointly Learning to Align and Translate",
      2015,
    );
    expect(align?.provenance).toBe("foundational_allowlist");
  });
});
