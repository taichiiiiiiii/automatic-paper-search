// @vitest-environment jsdom
/**
 * #721 (rest of #716): the v2 Focus View hedges unaudited foundational
 * reference-list `extends` claims the same way the v1 surfaces do
 * (`isFoundationalCite(e) && !audited`). Display only: the claim's relation,
 * decision and trust tier are never touched.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ClaimList } from "../../../components/lineage/focus/ClaimList";
import { InspectorBody } from "../../../components/lineage/focus/InspectorDialog";
import {
  FOUNDATIONAL_CITE_LABEL_JA,
  FOUNDATIONAL_CITE_NOTE_JA,
  FOUNDATIONAL_CITE_SHORT_JA,
} from "../../../lib/lineage/foundational";
import {
  foundationalClaimDisplay,
  isFoundationalClaim,
} from "../../../lib/lineage/v2/foundational";
import type { FocusProjection } from "../../../lib/lineage/v2/projection";
import type { LineageV2Claim, LineageV2Node, Release } from "../../../lib/lineage/v2/types";

afterEach(cleanup);

function claim(over: Partial<LineageV2Claim>): LineageV2Claim {
  return {
    id: "c1",
    src: "a",
    dst: "b",
    claim_family: "genealogy",
    relation: "extends",
    decision: "accepted",
    trust_tier: "corroborated",
    raw_score: null,
    calibrated_probability: null,
    calibration_id: null,
    evidence_ids: [],
    rationale: "元の理由（拡張関係で残している）",
    classification: {
      method: "foundational_allowlist",
      provider: null,
      model: null,
      prompt_version: null,
      schema_version: "relation-classification-v1",
    },
    reason_codes: [],
    review_binding: null,
    ...over,
  };
}

const nodes = new Map<string, LineageV2Node>([
  ["a", { id: "a", title: "Old Foundation" } as unknown as LineageV2Node],
  ["b", { id: "b", title: "New Paper" } as unknown as LineageV2Node],
]);

describe("v2 foundational claims (#721)", () => {
  it("detects only extends claims decided by the foundational allowlist", () => {
    expect(isFoundationalClaim(claim({}))).toBe(true);
    expect(isFoundationalClaim(claim({ relation: "supersedes" }))).toBe(false);
    expect(
      isFoundationalClaim(
        claim({ classification: { ...claim({}).classification, method: "s2_context_rule" } }),
      ),
    ).toBe(false);
  });

  it("hedges an unaudited claim (label, note, rationale)", () => {
    const d = foundationalClaimDisplay(claim({}), nodes);
    expect(d.hedged).toBe(true);
    expect(d.label).toBe(FOUNDATIONAL_CITE_LABEL_JA);
    expect(d.note).toBe(FOUNDATIONAL_CITE_NOTE_JA);
    expect(d.rationale).toContain("基礎文献");
    expect(d.rationale).not.toContain("拡張関係で残している");
  });

  it("keeps the plain display for a human-verified (audited) claim", () => {
    const d = foundationalClaimDisplay(claim({ trust_tier: "verified" }), nodes);
    expect(d.hedged).toBe(false);
    expect(d.label).toBe("拡張");
    expect(d.rationale).toBe("元の理由（拡張関係で残している）");
  });

  it("ClaimList shows the hedged label, not a plain 拡張, for an unaudited claim", () => {
    const projection = {
      claims: [claim({})],
      nodes: [...nodes.values()],
    } as unknown as FocusProjection;
    render(
      <ClaimList
        projection={projection}
        page={1}
        onPageChange={() => {}}
        onInspect={() => {}}
        pendingListHeadingFocus={false}
        onListHeadingFocusApplied={() => {}}
      />,
    );
    expect(screen.getByText((t) => t.includes(FOUNDATIONAL_CITE_LABEL_JA))).toBeTruthy();
  });

  it("uses the short canvas label for a hedged claim (the full label does not fit)", () => {
    expect(foundationalClaimDisplay(claim({}), nodes).shortLabel).toBe(FOUNDATIONAL_CITE_SHORT_JA);
    expect(foundationalClaimDisplay(claim({ trust_tier: "verified" }), nodes).shortLabel).toBe(
      "拡張",
    );
  });

  it("the audit dialog shows the reference-list rationale, not the over-claiming one", () => {
    const release = {
      fixtureCollection: null,
      artifact: { evidence: [], links: [] },
    } as unknown as Release;
    render(
      <InspectorBody
        release={release}
        claim={claim({})}
        nodeById={nodes}
        evidenceById={new Map()}
      />,
    );
    expect(screen.queryByText((t) => t.includes("拡張関係で残している"))).toBeNull();
    expect(screen.getByText((t) => t.includes("参考文献リストで確認"))).toBeTruthy();
    expect(screen.getByText((t) => t.includes(FOUNDATIONAL_CITE_NOTE_JA))).toBeTruthy();
  });
});
