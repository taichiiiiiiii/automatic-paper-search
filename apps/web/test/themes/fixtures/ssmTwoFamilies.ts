/**
 * #588 D8:A: a synthetic two-sense theme shaped like the State Space Models
 * lineage that #483 / #521 U8 were written against — a recent deep-learning
 * family and an older, smaller statistical family joined only through one
 * seed, with the seed-scope note (excluded canonical paper) and a year span
 * wide enough for the wide-span note. The family tests use this instead of
 * the published `state-space-models/lineage.json`, so rebuilding that theme
 * (which may drop the statistical family) cannot break them.
 */
import { ARTIFACT_VERSION } from "../../../lib/lineage/core";
import type { LineageArtifact } from "../../../lib/themes-quality";

export const AI_SIZE = 30;
export const STAT_SIZE = 15;
const AI = Array.from({ length: AI_SIZE }, (_, i) => `synthetic:ai${i}`);
const STAT = Array.from({ length: STAT_SIZE }, (_, i) => `synthetic:stat${i}`);
export const BRIDGE = "synthetic:bridge";
/** Seeds: the bridge plus chain ends, so only the bridge splits the graph;
 * 4 of 5 sit in the deep-learning family (it holds the seed majority). */
export const SEEDS = [BRIDGE, AI[AI_SIZE - 1], AI[AI_SIZE - 2], AI[AI_SIZE - 3], STAT[STAT_SIZE - 1]];

const edge = (src: string, dst: string) => ({
  src,
  dst,
  relation: "baseline_only",
  confidence: 0.5,
  rationale: "synthetic",
  provenance: {
    producer: { name: "test", version: "1" },
    evidence: { source: "openalex", kind: "citation-list", sha256: "a".repeat(64) },
    classification: {
      method: "citation_heuristic",
      provider: null,
      model: null,
      prompt_version: null,
      schema_version: "relation-classification-v1",
    },
  },
});

const chain = (ids: string[]) => ids.slice(1).map((id, i) => edge(ids[i] as string, id));

export function ssmLikeTwoFamilies(): LineageArtifact {
  const nodes = [
    ...AI.map((id, i) => ({
      id,
      is_focus: false,
      title: `Selective state space layer ${i}`,
      year: 2018 + Math.floor(i / 4),
      citation_count: 100 + i,
    })),
    ...STAT.map((id, i) => ({
      id,
      is_focus: false,
      title: `Particle filter for state-space time series ${i}`,
      year: 1960 + i * 2,
      citation_count: 50 + i,
    })),
    { id: BRIDGE, is_focus: true, title: "Linear state-space bridge", year: 2012, citation_count: 9 },
  ];
  return {
    schema_version: ARTIFACT_VERSION,
    root: BRIDGE,
    nodes,
    edges: [
      ...chain(AI),
      ...chain(STAT),
      edge(BRIDGE, AI[0] as string),
      edge(BRIDGE, AI[1] as string),
      edge(BRIDGE, STAT[0] as string),
    ],
    clusters: [],
    meta: {
      kind: "theme",
      theme: "State Space Models",
      slug: "state-space-models",
      seeds: SEEDS,
      generated_at: "2026-11-03T08:00:53Z",
      seed_scope: {
        subfield: "Artificial Intelligence",
        excluded_surveys: [],
        excluded_canonical: 1,
      },
    },
  } as unknown as LineageArtifact;
}
