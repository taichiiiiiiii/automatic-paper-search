/**
 * #684 task 1 (R2-78b follow-up): R2-78b stopped writing `uses_resource`
 * to `citation.function` because its precision was low (0.67–0.68), yet
 * the edge's rationale still asserted 「B は A のデータ・コード等を利用して
 * いる」. The rule sentence for `uses_resource` must make no such claim;
 * the relation, confidence, evidence hash and the quote stay as they were,
 * and the LLM path's "rule sentence only" trim (s2Relations.ts, R2-22)
 * must still cut the `how` note and the quote.
 */
import { describe, expect, it } from "vitest";
import { classifyS2Pair } from "../../../src/lineage/classify/apiRelations.js";
import { ruleEdge } from "../../../src/lineage/theme/s2Relations.js";

const PARENT = { title: "Playing for Data", year: 2016 };
const CHILD = { title: "DACS", year: 2020 };

function usesResourceEdge() {
  const signals = {
    found: true,
    intents: ["methodology"],
    contexts: ["We use the GTA dataset [55], which contains 24,966 synthetic images."],
    isInfluential: false,
  };
  const r = classifyS2Pair(signals);
  const edge = ruleEdge(r, signals, { srcId: "a", dstId: "b" }, PARENT, CHILD);
  return { r, edge };
}

describe("#684: uses_resource rationale makes no usage claim", () => {
  it("the rule result is uses_resource and stays a plain citation", () => {
    const { r, edge } = usesResourceEdge();
    expect(r.relation).toBe("uses_resource");
    expect(edge).not.toBeNull();
    // Unchanged by #684: relation, confidence, provenance, evidence hash.
    expect(edge?.relation).toBe("baseline_only");
    expect(edge?.confidence).toBe(r.confidence);
    expect(edge?.provenance).toBe("s2_context_rule");
    expect(edge?.evidence?.sha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("the rationale does not assert that B uses A's data or code", () => {
    const { edge } = usesResourceEdge();
    const rationale = edge?.rationale ?? "";
    expect(rationale).not.toContain("利用している");
    expect(rationale).not.toContain("データ・コード等");
    expect(rationale).toContain("「DACS」(2020) は");
    expect(rationale).toContain("「Playing for Data」(2016)");
    expect(rationale).toContain("を引用している（利用かは未確認）");
    // The how-note and the quote are still appended as before.
    expect(rationale).toContain("（Semantic Scholar の引用文・引用の意図から規則で判定）。");
    expect(rationale).toContain('引用文: "We use the GTA dataset [55]');
  });

  it("the LLM path's trim to the rule sentence still works", () => {
    const { edge } = usesResourceEdge();
    // Same regex as s2Relations.ts (R2-22 contradicting-answer lead).
    const lead = (edge?.rationale ?? "").replace(/（Semantic Scholar[^）]*）。.*$/u, "。");
    expect(lead).toBe(
      "「DACS」(2020) は 「Playing for Data」(2016) を引用している（利用かは未確認）。",
    );
  });
});
