/** #594: a strict-parseable Prompt Tuning-like theme artifact (node ids
 * sorted) with two curated adjacent nodes, one curated id whose title
 * differs (as after a rebuild) and the seed. Synthetic: not the published file. */
import { ARTIFACT_VERSION } from "../../../lib/lineage/core";

export const FLAN = { id: "openalex:W3198002980", title: "Finetuned Language Models Are Zero-Shot Learners" };
export const PPLM = {
  id: "openalex:W3130319171",
  title: "Prompt Programming for Large Language Models: Beyond the Few-Shot Paradigm",
};
export const SEED = { id: "openalex:W3152956381", title: "The Power of Scale for Parameter-Efficient Prompt Tuning" };

const provenance = {
  producer: { name: "fixture", version: "1" },
  evidence: { source: "fixture", kind: "citation", sha256: "a".repeat(64) },
  classification: {
    method: "citation_heuristic",
    provider: null,
    model: null,
    prompt_version: null,
    schema_version: "fixture-v1",
  },
};

/** A strict-parseable theme artifact (node ids sorted) with two curated nodes,
 * one curated id whose title differs (a rebuild changed it) and the seed. */
export function ptArtifact(): Record<string, unknown> {
  const edge = (src: string, dst: string) => ({
    src,
    dst,
    rel: "baseline_only",
    relation: "baseline_only",
    conf: 0.5,
    confidence: 0.5,
    rationale: "r",
    provenance,
  });
  return {
    schema_version: ARTIFACT_VERSION,
    root: SEED.id,
    nodes: [
      { id: PPLM.id, title: PPLM.title, is_focus: false, year: 2021 },
      { id: SEED.id, title: SEED.title, is_focus: true, seed_paper_id: "1".repeat(40), year: 2021 },
      { id: FLAN.id, title: FLAN.title, is_focus: false, year: 2021 },
      // curated id (Least-to-Most) but a different title: must stay unmarked
      { id: "openalex:W4281483047", title: "Some Other Paper", is_focus: false, year: 2022 },
    ],
    edges: [
      edge(PPLM.id, SEED.id),
      edge(FLAN.id, SEED.id),
      edge("openalex:W4281483047", SEED.id),
    ],
    clusters: [],
    meta: { kind: "theme", generator: "fixture", generated_at: "2026-12-05T00:00:00Z" },
  };
}

