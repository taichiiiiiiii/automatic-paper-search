/**
 * #637: the versioned-title rule (R2-70) compares the name before the
 * colon without a trailing `v<n>` token, so the arXiv "P-Tuning v2" and
 * its ACL version "P-Tuning" (same work, renamed) fold into one node,
 * while sequels and look-alikes stay apart. Node values are copied from
 * the published lineages (never read from `data/published` for the
 * positive case: a rebuild of prompt-tuning removes the duplicate).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TitleIdentity,
  VERSIONED_TITLE_RULE,
  type VersionedTitlePaper,
  versionedTitleName,
  versionedTitlePrefix,
} from "../../../src/lineage/theme/dedup.js";

type P = { paperId: string } & VersionedTitlePaper;

function identityWith(...papers: P[]): TitleIdentity {
  const t = new TitleIdentity();
  for (const p of papers) t.register(p.paperId, p);
  return t;
}

// prompt-tuning (published 2026-12): openalex:W3205270560 / W4285247752.
const pTuningV2: P = {
  paperId: "openalex:W3205270560",
  title:
    "P-Tuning v2: Prompt Tuning Can Be Comparable to Fine-tuning Universally Across Scales and Tasks",
  year: 2021,
  authors: ["Xiao Liu", "Kaixuan Ji", "Fu, Yicheng", "Weng Lam Tam", "Zhengxiao Du"],
  arxiv_id: "2110.07602",
  doi: "10.48550/arxiv.2110.07602",
};
const pTuningAcl: P = {
  paperId: "openalex:W4285247752",
  title: "P-Tuning: Prompt Tuning Can Be Comparable to Fine-tuning Across Scales and Tasks",
  year: 2022,
  authors: ["Xiao Liu", "Kaixuan Ji", "Yicheng Fu", "Weng Tam", "Zhengxiao Du"],
  doi: "10.18653/v1/2022.acl-short.8",
};

describe("versioned-title rule with version tokens (#637)", () => {
  it("splits a trailing v<n> token off the name before the colon", () => {
    expect(versionedTitleName(pTuningV2.title)).toEqual({ prefix: "p tuning", version: 2 });
    expect(versionedTitleName(pTuningAcl.title)).toEqual({ prefix: "p tuning", version: null });
    expect(versionedTitleName("Swin Transformer V2: Scaling Up")).toEqual({
      prefix: "swin transformer",
      version: 2,
    });
    // Bare numbers name other works and stay in the name.
    expect(versionedTitlePrefix("Mip-NeRF 360: Unbounded Anti-Aliased NeRF")).toBe("mip nerf 360");
    // A version token alone leaves no name.
    expect(versionedTitleName("V2: something else")).toBeNull();
  });

  it("folds the ACL version into the arXiv P-Tuning v2, either way round", () => {
    expect(identityWith(pTuningV2).resolveWithRule(pTuningAcl)).toEqual({
      id: pTuningV2.paperId,
      rule: VERSIONED_TITLE_RULE,
    });
    expect(identityWith(pTuningAcl).resolveWithRule(pTuningV2)).toEqual({
      id: pTuningAcl.paperId,
      rule: VERSIONED_TITLE_RULE,
    });
  });

  it("still requires the shared author set", () => {
    const other = {
      ...pTuningAcl,
      authors: ["Xiao Liu", "Kaixuan Ji", "Someone Else", "Weng Tam"],
    };
    expect(identityWith(pTuningV2).resolveWithRule(other)).toBeNull();
  });

  it("keeps Swin Transformer V2 apart from Swin Transformer (vision-transformer, audited)", () => {
    const swin: P = {
      paperId: "openalex:W3138516171",
      title: "Swin Transformer: Hierarchical Vision Transformer using Shifted Windows",
      year: 2021,
      authors: ["Ze Liu", "Yutong Lin", "Yue Cao", "Han Hu", "Yixuan Wei"],
      doi: "10.1109/iccv48922.2021.00986",
    };
    const swin2: P = {
      paperId: "openalex:W4312349930",
      title: "Swin Transformer V2: Scaling Up Capacity and Resolution",
      year: 2022,
      authors: ["Ze Liu", "Han Hu", "Yutong Lin", "Zhuliang Yao", "Zhenda Xie"],
      doi: "10.1109/cvpr52688.2022.01170",
    };
    expect(identityWith(swin).resolveWithRule(swin2)).toBeNull();
    expect(identityWith(swin2).resolveWithRule(swin)).toBeNull();
    // Even with an arXiv id on one side and the subtitle contained, a
    // later "V2" is a sequel, not the venue version of the earlier work.
    const sequel = {
      ...swin2,
      title: "Swin Transformer V2: Hierarchical Vision Transformer using Shifted Windows",
    };
    const preprint = { ...swin, arxiv_id: "2103.14030", doi: undefined };
    expect(identityWith(preprint).resolveWithRule({ ...sequel, authors: swin.authors })).toBeNull();
  });

  it("keeps two different version tokens apart", () => {
    // Same year on both sides, so the "tagged side is later" year guard
    // cannot be what rejects: only the different-token guard does (the
    // test fails with that guard removed).
    const v2 = { ...pTuningV2, year: 2021 };
    const v3 = {
      ...pTuningAcl,
      year: 2021,
      title: "P-Tuning v3: Prompt Tuning Can Be Comparable to Fine-tuning Across Scales and Tasks",
      authors: pTuningV2.authors,
    };
    expect(identityWith(v2).resolveWithRule(v3)).toBeNull();
    expect(identityWith(v3).resolveWithRule(v2)).toBeNull();
    // Control: the same pair without the v3 token merges, so every other
    // condition of the rule holds.
    const plain = { ...v3, title: pTuningAcl.title };
    expect(identityWith(v2).resolveWithRule(plain)).toEqual({
      id: pTuningV2.paperId,
      rule: VERSIONED_TITLE_RULE,
    });
  });

  it("merges nothing when both a bare 'X' and an 'X v2' preprint qualify", () => {
    // The venue "P-Tuning: …" could be the venue version of either the
    // bare "P-Tuning: …" preprint or "P-Tuning v2: …": two hits are
    // ambiguous, and resolveWithRule only answers for exactly one hit.
    const barePreprint: P = {
      ...pTuningV2,
      paperId: "openalex:W-bare-preprint",
      title:
        "P-Tuning: Prompt Tuning Can Be Comparable to Fine-tuning Universally Across Scales and Tasks",
    };
    expect(identityWith(barePreprint).resolveWithRule(pTuningAcl)).toEqual({
      id: barePreprint.paperId,
      rule: VERSIONED_TITLE_RULE,
    });
    expect(identityWith(pTuningV2).resolveWithRule(pTuningAcl)).toEqual({
      id: pTuningV2.paperId,
      rule: VERSIONED_TITLE_RULE,
    });
    expect(identityWith(barePreprint, pTuningV2).resolveWithRule(pTuningAcl)).toBeNull();
    expect(identityWith(pTuningV2, barePreprint).resolveWithRule(pTuningAcl)).toBeNull();
  });

  it("keeps Mip-NeRF 360, DefMamba/VMamba and Palette/Imagen apart", () => {
    const mip: P = {
      paperId: "openalex:W3136327392",
      title: "Mip-NeRF: A Multiscale Representation for Anti-Aliasing Neural Radiance Fields",
      year: 2021,
      authors: ["Jonathan T. Barron", "Ben Mildenhall", "Matthew Tancik", "Peter Hedman"],
      arxiv_id: "2103.13415",
      doi: "10.1109/iccv48922.2021.00580",
    };
    const mip360: P = {
      paperId: "openalex:W3215769467",
      title: "Mip-NeRF 360: Unbounded Anti-Aliased Neural Radiance Fields",
      year: 2022,
      authors: ["Jonathan T. Barron", "Ben Mildenhall", "Dor Verbin", "Pratul P. Srinivasan"],
      arxiv_id: "2111.12077",
      doi: "10.1109/cvpr52688.2022.00539",
    };
    expect(identityWith(mip).resolveWithRule(mip360)).toBeNull();
    const vmamba: P = {
      paperId: "openalex:W4415796023",
      title: "VMamba: Visual State Space Model",
      year: 2024,
      authors: ["Yue Liu", "Yunjie Tian", "Yuzhong Zhao", "Hongtian Yu", "Lingxi Xie"],
      arxiv_id: "2401.10166",
    };
    const defmamba: P = {
      paperId: "openalex:W4413144971",
      title: "DefMamba: Deformable Visual State Space Model",
      year: 2025,
      authors: ["Leiye Liu", "Miao Zhang", "Jihao Yin", "Tingwei Liu", "Wei Ji"],
      doi: "10.1109/cvpr52734.2025.00826",
    };
    expect(identityWith(vmamba).resolveWithRule(defmamba)).toBeNull();
    const palette: P = {
      paperId: "openalex:W3212516020",
      title: "Palette: Image-to-Image Diffusion Models",
      year: 2022,
      authors: ["Chitwan Saharia", "William Chan", "Huiwen Chang", "Chris Lee", "Jonathan Ho"],
      arxiv_id: "2111.05826",
    };
    const imagen: P = {
      paperId: "openalex:W4281485151",
      title: "Photorealistic Text-to-Image Diffusion Models with Deep Language Understanding",
      year: 2022,
      authors: ["Chitwan Saharia", "Chan, William", "Saxena, Saurabh", "Lala Li", "Jay Whang"],
      doi: "10.1145/3528233.3530757",
    };
    expect(identityWith(palette).resolveWithRule(imagen)).toBeNull();
  });

  // Audited themes are never rebuilt for a rule change; replaying their
  // published node lists through the rule must merge nothing (their audit
  // is bound to the current nodes).
  it.each(["flash-attention", "graph-neural-network", "mixture-of-experts", "vision-transformer"])(
    "merges nothing in the audited theme %s",
    (slug) => {
      const path = join(
        import.meta.dirname,
        "../../../../../data/published/themes",
        slug,
        "lineage.json",
      );
      const nodes = JSON.parse(readFileSync(path, "utf8")).nodes as ({
        id: string;
      } & VersionedTitlePaper)[];
      const t = new TitleIdentity();
      const merged: string[] = [];
      for (const n of nodes) {
        const hit = t.resolveWithRule({ paperId: n.id, ...n });
        if (hit) merged.push(`${hit.id} <- ${n.id}`);
        else t.register(n.id, n);
      }
      expect(merged).toEqual([]);
    },
  );
});
