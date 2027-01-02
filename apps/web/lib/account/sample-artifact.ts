/** Made-up papers for the sample lineage viewer. Not real research. */
import { ARTIFACT_VERSION } from "../lineage/core";
import type { LineageArtifact, LineageEdge } from "../themes-quality";
import SAMPLE_EDGES from "./sample-edges.json";

function edge(src: string, dst: string, kind: string): LineageEdge {
  return {
    src,
    dst,
    relation: kind,
    confidence: 0.8,
    rationale: "見本の根拠です。実際の論文の引用ではありません。",
    provenance: {
      producer: { name: "sample", version: "1" },
      evidence: { source: "semantic_scholar", kind: "citation-context", sha256: "0".repeat(64) },
      classification: {
        method: "s2_context_rule",
        provider: null,
        model: null,
        prompt_version: null,
        schema_version: "relation-classification-v1",
      },
    },
  } as LineageEdge;
}

export function sampleArtifact(theme: string): LineageArtifact {
  const paper = (id: string, name: string, year: number, cites: number, focus = false) => ({
    id: `sample:${id}`,
    title: `見本の論文 ${name}: ${theme}`,
    year,
    citation_count: cites,
    is_focus: focus,
  });
  return {
    schema_version: ARTIFACT_VERSION,
    root: null,
    nodes: [
      paper("a", "A", 2017, 5200, true),
      paper("b", "B", 2018, 2100, true),
      paper("c", "C", 2019, 900),
      paper("d", "D", 2020, 640),
      paper("e", "E", 2021, 310),
      paper("f", "F", 2022, 150),
      paper("g", "G", 2023, 40),
    ],
    // Kept as data: this file does not interpret relations.
    edges: (SAMPLE_EDGES as [string, string, string][]).map(([src, dst, kind]) =>
      edge(`sample:${src}`, `sample:${dst}`, kind),
    ),
    clusters: [],
    meta: { generated_at: "2027-02-03T03:00:00Z" },
  };
}
