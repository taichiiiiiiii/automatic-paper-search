/**
 * R2-76 review of #672: the title rule of `theme/datasetPapers.ts` must not
 * catch METHOD papers. The fixture holds conference-catalog titles the first
 * rule flagged: papers that name a method next to their dataset ("A Dataset
 * and Method", "A Benchmark and Framework", "Foundation Dataset and Model",
 * "<Name>: Benchmarking and Improving …") are kept; "Benchmarking and
 * Evaluating / Analyzing …" stays a benchmark (pinned trade-off).
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BuildCompleteness,
  expansionGateBlocks,
} from "../../../src/lineage/fetch-state/completeness.js";
import {
  datasetExclusions,
  datasetPaperReason,
  intentionalDatasetExclusion,
} from "../../../src/lineage/theme/datasetPapers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(HERE, "fixtures", "dataset-papers-review-r276.json"), "utf-8"),
) as {
  method_next_to_dataset: string[];
  benchmarking_and_method: string[];
  benchmarking_and_evaluation_still_removed: string[];
};

describe("R2-76 review: method papers are kept by the title rule", () => {
  // Gerund verbs taking the dataset as object, and other false positives
  // of the first rule found in the catalog scan.
  const kept = [
    "Synthio: Augmenting Small-Scale Audio Classification Datasets with Synthetic Data",
    "Domain2Vec: Vectorizing Datasets to Find the Optimal Data Mixture without Training",
    "WeightCLIP: Aligning Datasets and Models for Weight Space Learning",
    "Distilling Long-tailed Datasets",
    "CoreEval: Automatically Building Contamination-Resilient Datasets with Real-World Knowledge toward Reliable LLM Evaluation",
    "Interaction-Merged Motion Planning: Effectively Leveraging Diverse Motion Datasets for Robust Planning",
    "Agent Data Protocol: Unifying Datasets for Diverse, Effective Fine-tuning of LLM Agents",
    "Flowing Datasets with Wasserstein over Wasserstein Gradient Flows",
    "Cheating Automatic LLM Benchmarks: Null Models Achieve High Win Rates",
    "UniversalRAG: Retrieval-Augmented Generation over Corpora of Diverse Modalities and Granularities",
    "Tracking Tiny Drones against Clutter: Large-Scale Infrared Benchmark with Motion-Centric Adaptive Algorithm",
    "A Comprehensive Literary Chinese Reading Comprehension Dataset with an Evidence Curation Based Solution",
    "Position: Benchmarks for Vision–Language Models in Urban Perception Should Be Reliability-Aware and Negotiated",
  ];
  for (const title of kept) {
    it(`keeps ${JSON.stringify(title)}`, () => {
      expect(datasetPaperReason({ title })).toBeNull();
    });
  }

  it(`keeps all ${fixture.method_next_to_dataset.length} "<dataset> and <method>" titles`, () => {
    expect(fixture.method_next_to_dataset.length).toBeGreaterThanOrEqual(70);
    const caught = fixture.method_next_to_dataset.filter((title) => datasetPaperReason({ title }));
    expect(caught).toEqual([]);
  });

  it(`keeps all ${fixture.benchmarking_and_method.length} "Benchmarking and <method verb>" titles`, () => {
    expect(fixture.benchmarking_and_method).toEqual(
      expect.arrayContaining([
        "MotionBench: Benchmarking and Improving Fine-grained Video Motion Understanding for Vision Language Models",
        "PhysBench: Benchmarking and Enhancing Vision-Language Models for Physical World Understanding",
        "reWordBench: Benchmarking and Improving the Robustness of Reward Models with Transformed Inputs",
        "AMS-IO-Bench and AMS-IO-Agent: Benchmarking and Structured Reasoning for Analog and Mixed-Signal Integrated Circuit Input/Output Design",
      ]),
    );
    const caught = fixture.benchmarking_and_method.filter((title) => datasetPaperReason({ title }));
    expect(caught).toEqual([]);
  });

  it("the named method shapes of the review are kept", () => {
    for (const title of [
      "Mosaic3D: Foundation Dataset and Model for Open-Vocabulary 3D Segmentation",
      "LiSu: A Dataset and Method for LiDAR Surface Normal Estimation",
      "When Trackers Date Fish: A Benchmark and Framework for Underwater Multiple Fish Tracking",
      "Generating Attribution Reports for Manipulated Facial Images: A Dataset and Baseline",
      "NaturalGAIA: A Verifiable Benchmark and Hierarchical Framework for Long-Horizon GUI Tasks",
      "Towards Long-Horizon Vision-Language Navigation: Platform, Benchmark and Method",
    ]) {
      expect(fixture.method_next_to_dataset).toContain(title);
      expect(datasetPaperReason({ title })).toBeNull();
    }
  });
});

describe("R2-76 review: pure dataset/benchmark papers still count (trade-off pinned)", () => {
  const removed = [
    ...fixture.benchmarking_and_evaluation_still_removed,
    "Charge: A Comprehensive Novel View Synthesis Benchmark and Dataset to Bind Them All",
    "Mono2Stereo: A Benchmark and Empirical Study for Stereo Conversion",
    "CertainlyUncertain: A Benchmark and Metric for Multimodal Epistemic and Aleatoric Awareness",
    "STRIDE-QA: Visual Question Answering Dataset for Spatiotemporal Reasoning in Urban Driving Scenes",
    "OCR-Reasoning Benchmark: Unveiling the True Capabilities of MLLMs in Complex Text-Rich Image Reasoning",
    "WinSpot: GUI Grounding Benchmark with Multimodal Large Language Models",
    "AG-VPReID: A Challenging Large-Scale Benchmark for Aerial-Ground Video-based Person Re-Identification",
    "Orak: A Foundational Benchmark for Training and Evaluating LLM Agents on Diverse Video Games",
    "GazeGene: Large-scale Synthetic Gaze Dataset with 3D Eyeball Annotations",
  ];
  for (const title of removed) {
    it(`removes ${JSON.stringify(title)}`, () => {
      expect(datasetPaperReason({ title })).not.toBeNull();
    });
  }
});

describe("R2-76 review: an abstract that introduces a method vetoes the title rule", () => {
  const methodAbstract =
    "Benchmarks are scarce. We propose FooNet, a novel transformer framework for foo parsing, and evaluate it on the new data.";

  it("a title-rule hit is kept when the abstract introduces a model / framework / method", () => {
    const title = "FooBench: A Large-Scale Benchmark for Foo Parsing";
    expect(datasetPaperReason({ title })).not.toBeNull();
    expect(datasetPaperReason({ title, short_abstract: methodAbstract })).toBeNull();
    expect(datasetPaperReason({ title, tldr: methodAbstract })).toBeNull();
  });

  it("the curated list and OpenAlex type=dataset are not vetoed", () => {
    expect(
      datasetPaperReason({
        title: "Microsoft COCO: Common Objects in Context",
        short_abstract: methodAbstract,
      }),
    ).toBe("known dataset paper (COCO)");
    expect(
      datasetPaperReason({
        title: "Some Zenodo Record",
        publicationType: "dataset",
        short_abstract: methodAbstract,
      }),
    ).toBe("OpenAlex type dataset");
  });

  it("a method named in the title vetoes the abstract rule too", () => {
    expect(
      datasetPaperReason({
        title: "Benchmarking and Improving Foo Parsing in Vision-Language Models",
        short_abstract:
          "Foo is hard. To this end, we propose FooBench, a comprehensive benchmark for foo.",
      }),
    ).toBeNull();
  });
});

describe("R2-76 review: abstract-only exclusion reads complete sentences only", () => {
  const intro =
    "Alignment data is scarce. In this paper, we introduce B-Pref: a benchmark specially designed for preference-based RL.";

  it("a complete intro sentence before the cut still excludes (B-Pref, OpenAssistant, GraphRAG-Bench)", () => {
    expect(
      datasetPaperReason({
        title: "Some Paper",
        short_abstract: `${intro} B-Pref alleviates this by…`,
      }),
    ).toMatch(/^abstract/);
  });

  it("an intro in the cut last fragment does not (its continuation may name a method)", () => {
    expect(
      datasetPaperReason({
        title: "Some Paper",
        short_abstract:
          "Alignment data is scarce. In this paper, we introduce B-Pref: a benchmark and a…",
      }),
    ).toBeNull();
  });

  it("the 2 abstract-only removals of the published themes are both complete-sentence intros", () => {
    const repo = join(HERE, "..", "..", "..", "..", "..");
    const ids = ["openalex:W4366341216", "openalex:W4417097190"];
    const found: string[] = [];
    for (const slug of [
      "reinforcement-learning-from-human-feedback",
      "retrieval-augmented-generation",
    ]) {
      const doc = JSON.parse(
        readFileSync(join(repo, "data", "published", "themes", slug, "lineage.json"), "utf-8"),
      ) as { nodes: { id: string; title: string; short_abstract?: string }[] };
      for (const x of datasetExclusions(doc.nodes).excluded) {
        if (ids.includes(x.id)) {
          expect(x.reason).toMatch(/^abstract introduces a named dataset/);
          found.push(x.id);
        }
      }
    }
    expect(found.sort()).toEqual(ids);
  });
});

describe("R2-76 review: exit-4 accounting reads this build's excluded ids", () => {
  const published = {
    schema_version: "lineage-artifact-v1",
    root: "seed",
    nodes: [
      { id: "seed", title: "Seed Method", is_focus: true },
      { id: "m1", title: "A Method Paper" },
      // OpenAlex type=dataset: nothing in the published node says so.
      { id: "zen", title: "Foo Parsing Annotations v2" },
    ],
    edges: [
      { src: "m1", dst: "seed" },
      { src: "zen", dst: "seed" },
    ],
    clusters: [],
    meta: {},
  };

  function incomplete(): BuildCompleteness {
    const c = new BuildCompleteness();
    c.expansionAttempted();
    c.expansionFailed("references of m1: HTTP 503");
    return c;
  }

  it("a published node removed only for type=dataset is not counted as lost", () => {
    const p = join(mkdtempSync(join(tmpdir(), "r276r-")), "lineage.json");
    writeFileSync(p, JSON.stringify(published));
    const newNodes = published.nodes.filter((n) => n.id !== "zen");
    const newEdges = [{ src: "m1", dst: "seed" }];
    const input = { newNodeCount: 2, newEdgeCount: 1, publishedPath: p, newNodes, newEdges };
    // Judged on the published node alone, it looks lost …
    expect(
      expansionGateBlocks(incomplete(), {
        ...input,
        isIntentionalExclusion: intentionalDatasetExclusion(new Set()),
      }),
    ).toMatch(/1 published node\(s\) missing/);
    // … but this build excluded it (meta.excluded_dataset_papers).
    expect(
      expansionGateBlocks(incomplete(), {
        ...input,
        isIntentionalExclusion: intentionalDatasetExclusion(new Set(["zen"])),
      }),
    ).toBeNull();
  });
});
