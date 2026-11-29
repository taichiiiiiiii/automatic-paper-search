import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CITATION_BASES,
  CITATION_FUNCTIONS,
  citationDetailProblem,
  relationForCitationFunction,
} from "../src/citation-function/index.js";
import { layoutFor } from "../src/layout/index.js";
import { getRepoRoot, validateArtifact } from "../src/schemas/index.js";

/** R2-74 (#592): the hand-written check agrees with the JSON schema. */
describe("citationDetailProblem agrees with lineage-artifact-v1", () => {
  const doc = JSON.parse(
    readFileSync(
      join(layoutFor(getRepoRoot()).published, "themes", "graph-neural-network", "lineage.json"),
      "utf-8",
    ),
  ) as { edges: Record<string, unknown>[] };
  const SHA = "b".repeat(64);
  const relations = ["extends", "contrasts", "baseline_only"] as const;
  const samples: unknown[] = [];
  for (const fn of [...CITATION_FUNCTIONS, "background"]) {
    for (const basis of [...CITATION_BASES, "guess"]) {
      samples.push({ function: fn, basis, rule: "phrase_usage" });
      samples.push({ function: fn, basis, rule: "phrase_usage", quote_sha256: SHA });
    }
  }
  samples.push(
    { function: "mentions", basis: "none", rule: "x", intents: ["result", "result"] },
    { function: "mentions", basis: "none", rule: "x", intents: ["result"], influential: null },
    { function: "mentions", basis: "none", rule: "x", influential: "yes" },
    { function: "mentions", basis: "none", rule: "x", extra: 1 },
    { function: "mentions", basis: "none", rule: "" },
    { function: "mentions", basis: "none", rule: "x", quote_sha256: "ABC" },
    null,
    [],
    "mentions",
  );

  it("gives the schema's verdict for every function x basis x relation sample", () => {
    let checked = 0;
    for (const relation of relations) {
      const edge = doc.edges.find((e) => e.relation === relation);
      if (edge === undefined) continue;
      for (const citation of samples) {
        edge.citation = citation;
        const schemaOk = validateArtifact("lineage-artifact-v1", doc).ok;
        expect([relation, citation, citationDetailProblem(citation, relation) === null]).toEqual([
          relation,
          citation,
          schemaOk,
        ]);
        checked += 1;
      }
      delete edge.citation;
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("maps each function to exactly one relation", () => {
    expect(CITATION_FUNCTIONS.map(relationForCitationFunction)).toEqual([
      "extends",
      "contrasts",
      ...Array(7).fill("baseline_only"),
    ]);
  });
});
