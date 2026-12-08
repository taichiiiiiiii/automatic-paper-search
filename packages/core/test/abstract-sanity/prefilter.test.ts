import { describe, expect, it } from "vitest";
import { abstractContradictsTitle } from "../../src/abstract-sanity/index.js";

// #521: the anachronism test compiles one Unicode regex per title. A cheap
// `includes` pre-check skips it when the title's first word (ASCII only)
// does not occur in the abstract. These cases pin that the verdict is the
// same with and without the pre-check, for ASCII and non-ASCII titles.
const pad = " We study efficient attention for long sequences on modern accelerators.".repeat(3);

describe("abstractContradictsTitle anachronism verdicts (#521 pre-check)", () => {
  it("ASCII title: a later version in the abstract is caught, any case", () => {
    expect(
      abstractContradictsTitle("FlashAttention: Fast attention", "FlashAttention-2 improves it."),
    ).toBe(true);
    expect(
      abstractContradictsTitle("FlashAttention: Fast attention", "FLASHATTENTION 3 improves it."),
    ).toBe(true);
    expect(abstractContradictsTitle("Mask R-CNN", "Mask R-CNN 2 extends Mask R-CNN.")).toBe(true);
  });

  it("ASCII title: own or earlier version, or absent name, is not caught", () => {
    expect(
      abstractContradictsTitle(
        "FlashAttention-2: Faster",
        "Unlike FlashAttention 1, we split work.",
      ),
    ).toBe(false);
    expect(
      abstractContradictsTitle(
        "FlashAttention: Fast attention",
        `Attention v2 is unrelated.${pad}`,
      ),
    ).toBe(false);
    expect(abstractContradictsTitle("FlashAttention: Fast attention", "")).toBe(false);
  });

  it("abstract characters that NFKC folds to ASCII still match", () => {
    // U+017F (long s) and U+212A (Kelvin sign) fold to ASCII under NFKC.
    expect(abstractContradictsTitle("Mask R-CNN", "Ma\u017Fk R-CNN 2 is newer.")).toBe(true);
    expect(abstractContradictsTitle("Kernel Net: x", "\u212Aernel Net 3 is newer.")).toBe(true);
    // Dotted capital I lowercases to "i" + combining dot; regex never matched it.
    expect(abstractContradictsTitle("Imagen: x", "\u0130magen 2 is newer.")).toBe(false);
  });

  it("non-ASCII titles keep the regex path (Greek, full-width)", () => {
    expect(abstractContradictsTitle("\u03A3-Net: sums", "\u03C3-Net 2 is newer.")).toBe(true);
    expect(abstractContradictsTitle("\u03A3-Net: sums", "\u03A3-Net is ours.")).toBe(false);
    expect(
      abstractContradictsTitle("\u03BCTransformer: tiny", "\u039CTransformer 2 is newer."),
    ).toBe(true);
    // Full-width title letters fold to ASCII via NFKC before the check.
    expect(
      abstractContradictsTitle(
        "\uFF26\uFF4C\uFF41\uFF53\uFF48\uFF21\uFF54\uFF54\uFF4E: x",
        "FlashAttn-2 is newer.",
      ),
    ).toBe(true);
    expect(
      abstractContradictsTitle(
        "FlashAttn: x",
        "\uFF26\uFF4C\uFF41\uFF53\uFF48\uFF21\uFF54\uFF54\uFF4E 3 is newer.",
      ),
    ).toBe(true);
  });
});
