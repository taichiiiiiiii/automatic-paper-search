// #594: fetchThemeArtifact checks the sha256 of the raw lineage.json bytes,
// strict-parses them and only then merges the hand-curated 隣接分野 marks.
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchLineageQualityManifest, fetchThemeArtifact } from "../../lib/data-themes";
import type { LineageArtifact, QualityRow } from "../../lib/themes-quality";
import { FLAN, PPLM, ptArtifact } from "./fixtures/promptTuningAdjacent";

afterEach(() => vi.unstubAllGlobals());

const marked = (a: LineageArtifact) =>
  a.nodes.filter((n) => n.field_note === "adjacent").map((n) => n.id);

describe("fetchThemeArtifact merges the marks after the byte hash check", () => {
  it("prompt-tuning: hash checked on the raw bytes, marks on the parsed nodes", async () => {
    const text = JSON.stringify(ptArtifact());
    const sha = createHash("sha256").update(text).digest("hex");
    const row: QualityRow = {
      collection_id: "theme:prompt-tuning",
      kind: "theme",
      slug: "prompt-tuning",
      label: "Prompt Tuning",
      path: "themes/prompt-tuning/lineage.json",
      availability: "ready",
      audit_status: "passed",
      freshness: "fresh",
      generated_at: "2026-12-05T00:00:00Z",
      snapshot_date: null,
      node_count: 4,
      edge_count: 3,
      artifact_schema_version: "lineage-artifact-v1",
      input_sha256: sha,
      audit: {
        fixture_sha256: "9".repeat(64),
        evaluated_at: "2026-12-05T00:00:00Z",
        actor: "ci:audit-v1",
        checks: [
          {
            name: "artifact_contract_v1",
            status: "passed",
            observed: 0,
            expected: 0,
            evidence: [],
          },
          {
            name: "golden_fixture",
            status: "passed",
            observed: "fixture-sha",
            expected: "matching frozen fixture",
            evidence: [],
          },
        ],
      },
    } as QualityRow;
    const manifest = {
      schema_version: "lineage-quality-v1",
      as_of: "2026-12-05T00:00:00Z",
      audit_version: "audit-v1",
      collections: [row],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        const headers = { "content-type": "application/json" };
        if (url === "/lineage-quality-v1.json")
          return new Response(JSON.stringify(manifest), { status: 200, headers });
        if (url === "/themes/prompt-tuning/lineage.json")
          return new Response(text, { status: 200, headers });
        return new Response("not found", { status: 404 });
      }),
    );
    const quality = await fetchLineageQualityManifest();
    const data = await fetchThemeArtifact("prompt-tuning", quality);
    expect(data).not.toBeNull();
    expect(marked(data as LineageArtifact).sort()).toEqual([FLAN.id, PPLM.id].sort());
  });

  it("without an eligible quality row nothing is returned (the marks never bypass the gate)", async () => {
    const text = JSON.stringify(ptArtifact());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(text, { status: 200 })),
    );
    expect(await fetchThemeArtifact("prompt-tuning", null)).toBeNull();
  });
});
