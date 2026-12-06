/**
 * R2-76 (design 41): dataset / benchmark papers are excluded from theme
 * lineages (`theme/datasetPapers.ts`). Owner report 2026-12-06: the
 * Semantic Segmentation lineage held ADE20K, SYNTHIA, COCO-Stuff,
 * "Playing for Data" and PASCAL-Context.
 *
 * The fixture holds every node title of the 15 published themes on
 * 2026-12-06 (plus the abstracts that could fire the abstract rule), so
 * the exact removal set per theme is pinned; the four audited themes are
 * also checked against the live published files.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BuildCompleteness,
  expansionGateBlocks,
  intentionalLosses,
} from "../../../src/lineage/fetch-state/completeness.js";
import {
  datasetExclusionEnabled,
  datasetExclusions,
  datasetPaperReason,
} from "../../../src/lineage/theme/datasetPapers.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..", "..", "..");

interface FixtureNode {
  id: string;
  title: string;
  is_focus?: boolean;
  short_abstract?: string;
  tldr?: string;
}
const fixture = JSON.parse(
  readFileSync(join(HERE, "fixtures", "dataset-papers-r276.json"), "utf-8"),
) as { themes: Record<string, FixtureNode[]> };

/** Exact removal set per theme (every other theme: none). */
const EXPECTED: Record<string, string[]> = {
  "neural-radiance-fields": ["openalex:W4390871896"], // MatrixCity: A Large-scale City Dataset …
  "reinforcement-learning-from-human-feedback": [
    "openalex:W3189373776", // B-Pref: Benchmarking Preference-Based RL
    "openalex:W4366341216", // OpenAssistant Conversations (abstract: "we release OpenAssistant Conversations, a … corpus")
  ],
  "retrieval-augmented-generation": [
    "openalex:W4391376072", // MultiHop-RAG: Benchmarking …
    "openalex:W4403560390", // CRUD-RAG: A Comprehensive Chinese Benchmark for …
    "openalex:W4403753183", // RAGBench: Explainable Benchmark for …
    "openalex:W4417097190", // abstract: "we propose GraphRAG-Bench, a comprehensive benchmark"
  ],
  "semantic-segmentation": [
    "openalex:W2125215748", // PASCAL-Context (known list, owner-designated)
    "openalex:W2431874326", // The SYNTHIA Dataset: …
    "openalex:W2487365028", // Playing for Data (GTA5, known list)
    "openalex:W2507296351", // … Through the ADE20K Dataset
    "openalex:W2561196672", // COCO-Stuff (known list)
  ],
};

const AUDITED = [
  "flash-attention",
  "graph-neural-network",
  "mixture-of-experts",
  "vision-transformer",
];

describe("R2-76 dataset/benchmark exclusion over every published theme", () => {
  it("covers the 15 published themes and 741 nodes of the snapshot", () => {
    const themes = Object.keys(fixture.themes);
    expect(themes).toHaveLength(15);
    expect(Object.values(fixture.themes).flat()).toHaveLength(741);
  });

  for (const [slug, nodes] of Object.entries(fixture.themes)) {
    it(`${slug}: removes exactly ${JSON.stringify(EXPECTED[slug] ?? [])}`, () => {
      const r = datasetExclusions(nodes);
      expect(r.excluded.map((x) => x.id)).toEqual(EXPECTED[slug] ?? []);
      expect(r.keptFocus).toEqual([]);
    });
  }

  it("never touches the four audited themes (published files, not only the snapshot)", () => {
    for (const slug of AUDITED) {
      const published = JSON.parse(
        readFileSync(join(REPO, "data", "published", "themes", slug, "lineage.json"), "utf-8"),
      ) as { nodes: FixtureNode[] };
      expect(datasetExclusions(published.nodes)).toEqual({ excluded: [], keptFocus: [] });
    }
  });
});

describe("datasetPaperReason: positives and negative controls", () => {
  const removed = [
    "GLUE: A Multi-Task Benchmark and Analysis Platform for Natural Language Understanding",
    "SuperGLUE: A Stickier Benchmark for General-Purpose Language Understanding Systems",
    "Cityscapes Dataset for Semantic Urban Scene Understanding",
    "The Cityscapes Dataset for Semantic Urban Scene Understanding",
    "Microsoft COCO: Common Objects in Context",
    "ImageNet Large Scale Visual Recognition Challenge",
    "ImageNet: A large-scale hierarchical image database",
    "A Large Annotated Corpus for Learning Natural Language Inference",
    "The Pile: An 800GB Dataset of Diverse Text for Language Modeling",
    "Benchmark Datasets for Graph Kernels",
    "Semantic Understanding of Scenes Through the ADE20K Dataset",
    "The SYNTHIA Dataset: A Large Collection of Synthetic Images for Semantic Segmentation of Urban Scenes",
    "COCO-Stuff: Thing and Stuff Classes in Context",
    "Playing for Data: Ground Truth from Computer Games",
    "B-Pref: Benchmarking Preference-Based Reinforcement Learning",
  ];
  const kept = [
    "Unsupervised Domain Adaptation by Backpropagation",
    "Language Models are Few-Shot Learners",
    "DeepLab: Semantic Image Segmentation with Deep Convolutional Nets, Atrous Convolution, and Fully Connected CRFs",
    "ImageNet Classification with Deep Convolutional Neural Networks",
    "CIFAR-trained networks generalize poorly",
    "Fully Convolutional Networks for Semantic Segmentation",
    "U-Net: Convolutional Networks for Biomedical Image Segmentation",
    "Pyramid Scene Parsing Network",
    "SegFormer: Simple and Efficient Design for Semantic Segmentation with Transformers",
    "Masked-attention Mask Transformer for Universal Image Segmentation",
    "Dataset Distillation",
    "Dataset Condensation with Gradient Matching",
    "Data Set Shift in Machine Learning",
    "The Challenge of Realistic Music Generation: Modelling Raw Audio at Scale",
    "Improving Neural Networks on the CIFAR-10 Benchmark",
    "Corpus Conversion Service: A Machine Learning Platform to Ingest Documents at Scale",
    "Is Reinforcement Learning (Not) for Natural Language Processing: Benchmarks, Baselines, and Building Blocks for Natural Language Policy Optimization",
    "Learning Transferable Visual Models From Natural Language Supervision",
    // Precision-first: a benchmark STUDY without a named benchmark stays.
    "Benchmarking Graph Neural Networks",
    "Measuring Massive Multitask Language Understanding",
  ];
  for (const title of removed) {
    it(`removes ${JSON.stringify(title)}`, () => {
      expect(datasetPaperReason({ title })).not.toBeNull();
    });
  }
  for (const title of kept) {
    it(`keeps ${JSON.stringify(title)}`, () => {
      expect(datasetPaperReason({ title })).toBeNull();
    });
  }

  it("abstract: a named dataset as the contribution is removed, but not next to a method", () => {
    expect(
      datasetPaperReason({
        title: "Some Paper",
        short_abstract:
          "Progress is hard to measure. In this paper, we introduce B-Pref: a benchmark specially designed for preference-based RL.",
      }),
    ).toMatch(/^abstract/);
    // Imagen: the benchmark is a side contribution of a model paper.
    expect(
      datasetPaperReason({
        title: "Photorealistic Text-to-Image Diffusion Models with Deep Language Understanding",
        short_abstract:
          "We present Imagen, a text-to-image diffusion model with an unprecedented degree of photorealism. To assess text-to-image models in greater depth, we introduce DrawBench, a comprehensive and challenging benchmark for text-to-image models.",
      }),
    ).toBeNull();
    // "also introduce" = side contribution.
    expect(
      datasetPaperReason({
        title: "PaperQA",
        short_abstract: "We find it works. We also introduce LitQA, a more complex benchmark.",
      }),
    ).toBeNull();
    // Unnamed "we collect a dataset of …" is usage (InstructGPT), not a dataset paper.
    expect(
      datasetPaperReason({
        title: "Training Language Models to Follow Instructions with Human Feedback",
        short_abstract:
          "Starting with a set of labeler-written prompts, we collect a dataset of labeler demonstrations of the desired model behavior.",
      }),
    ).toBeNull();
  });

  it("OpenAlex type dataset is removed; the keep list wins over every signal", () => {
    expect(datasetPaperReason({ title: "Some Zenodo Record", publicationType: "dataset" })).toBe(
      "OpenAlex type dataset",
    );
    expect(
      datasetPaperReason({
        title: "ImageNet Classification with Deep Convolutional Neural Networks",
        publicationType: "dataset",
      }),
    ).toBeNull();
  });

  it("focus nodes are reported, never removed", () => {
    const r = datasetExclusions([
      { id: "a", title: "The Foo Dataset", is_focus: true },
      { id: "b", title: "The Foo Dataset Extension Benchmark" },
      { id: "c", title: "A Method" },
    ]);
    expect(r.excluded.map((x) => x.id)).toEqual(["b"]);
    expect(r.keptFocus.map((x) => x.id)).toEqual(["a"]);
  });

  it("PAPERPILOT_EXCLUDE_DATASET_PAPERS=off turns it off; anything else keeps it on", () => {
    expect(datasetExclusionEnabled({})).toBe(true);
    expect(datasetExclusionEnabled({ PAPERPILOT_EXCLUDE_DATASET_PAPERS: "on" })).toBe(true);
    expect(datasetExclusionEnabled({ PAPERPILOT_EXCLUDE_DATASET_PAPERS: "OFF" })).toBe(false);
  });
});

describe("R2-76 node-loss accounting: intentional exclusions are not upstream losses", () => {
  const published = {
    schema_version: "lineage-artifact-v1",
    root: "seed",
    nodes: [
      { id: "seed", title: "Seed Method", is_focus: true },
      { id: "m1", title: "A Method Paper" },
      { id: "ds", title: "The FooBar Dataset for Scene Parsing" },
      { id: "only-ds", title: "Paper Linked Only To The Dataset" },
    ],
    edges: [
      { src: "m1", dst: "seed" },
      { src: "ds", dst: "seed" },
      { src: "ds", dst: "only-ds" },
    ],
    clusters: [],
    meta: {},
  };
  const isDataset = (n: unknown): boolean => datasetPaperReason(n as { title?: unknown }) !== null;

  function incomplete(): BuildCompleteness {
    const c = new BuildCompleteness();
    c.expansionAttempted();
    c.expansionFailed("references of m1: HTTP 503");
    return c;
  }
  function publishedPath(): string {
    const p = join(mkdtempSync(join(tmpdir(), "r276-")), "lineage.json");
    writeFileSync(p, JSON.stringify(published));
    return p;
  }

  it("intentionalLosses: the dataset node, its edges and the node linked only to it", () => {
    const r = intentionalLosses(published.nodes, published.edges, isDataset);
    expect([...r.nodes]).toEqual(["ds"]);
    expect([...r.orphaned]).toEqual(["only-ds"]);
    expect(r.edges.size).toBe(2);
  });

  it("an incomplete build that lost only the dataset paper is not refused", () => {
    const newNodes = published.nodes.filter((n) => n.id === "seed" || n.id === "m1");
    const newEdges = [{ src: "m1", dst: "seed" }];
    const input = {
      newNodeCount: newNodes.length,
      newEdgeCount: newEdges.length,
      publishedPath: publishedPath(),
      newNodes,
      newEdges,
    };
    // Without the accounting the same build is refused (exit 4) …
    expect(expansionGateBlocks(incomplete(), input)).toMatch(/2 published node\(s\) missing/);
    // … with it, nothing published is missing.
    expect(
      expansionGateBlocks(incomplete(), { ...input, isIntentionalExclusion: isDataset }),
    ).toBeNull();
  });

  it("a real loss next to the exclusion is still refused, naming the exclusions", () => {
    const newNodes = published.nodes.filter((n) => n.id === "seed");
    const reason = expansionGateBlocks(incomplete(), {
      newNodeCount: 1,
      newEdgeCount: 0,
      publishedPath: publishedPath(),
      newNodes,
      newEdges: [],
      isIntentionalExclusion: isDataset,
    });
    expect(reason).toMatch(/1 published node\(s\) missing from the result \(m1\)/);
    expect(reason).toMatch(
      /not counted: 1 dataset\/benchmark paper\(s\) excluded on purpose, 1 node\(s\) linked only to them/,
    );
  });
});
