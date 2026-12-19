/**
 * design 57 §12 PR2 (#785): the four audited themes must not change.
 *
 *  - Rebuilding the committed quality manifest at its own as_of reproduces
 *    the committed bytes, and the as_of rule leaves that as_of unchanged
 *    (event time = tip as_of → max is the same string).
 *  - For every non-overlapping run (tip as_of ≤ freeze time) the new rule
 *    gives exactly the old as_of, so the whole manifest — and the audited
 *    rows in particular — is byte-identical under the old and the new rule.
 *  - When the as_of does change (an overlapping run), `audit.evaluated_at`
 *    moves with it by design, so only the tier and checks are compared.
 *
 * Reads the real repository data (read-only), like quality.data tests do.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  buildManifest,
  type CollectionRow,
  manifestPayload,
} from "../../../src/lineage/quality/buildLineageQuality.js";
import { epochSecond, formatAsOf, resolveAsOf } from "../../../src/release/version/asOf.js";

// Each buildManifest reads every published lineage (~1 s under CI load).
vi.setConfig({ testTimeout: 60_000 });

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const AUDITED = [
  "flash-attention",
  "graph-neural-network",
  "mixture-of-experts",
  "vision-transformer",
];

const committed = readFileSync(join(REPO, "data/published/lineage-quality-v1.json"));
const committedAsOf = (JSON.parse(committed.toString("utf8")) as { as_of: string }).as_of;
const fixtures = JSON.parse(
  readFileSync(join(REPO, "data/config/lineage-audit-fixtures-v1.json"), "utf8"),
) as { collections?: unknown };
const policy = JSON.parse(
  readFileSync(join(REPO, "data/config/lineage-quality-policy-v1.json"), "utf8"),
);

function build(asOf: string) {
  return buildManifest({ docsRoot: join(REPO, "data/published"), asOf, fixtures, policy });
}
function auditedRows(rows: readonly CollectionRow[]): string[] {
  return AUDITED.map((slug) => {
    const r = rows.find((c) => c.collection_id === `theme:${slug}`);
    if (!r) throw new Error(`audited theme ${slug} missing`);
    return JSON.stringify(r);
  });
}
const newRule = (freeze: string) =>
  resolveAsOf({
    kind: "publish",
    eventTime: freeze,
    tipAsOf: committedAsOf,
    now: new Date(Date.now() + 365 * 86_400_000),
  }).asOf;

describe("audited themes under the design 57 §3.4 as_of rule", () => {
  const atCommitted = build(committedAsOf);

  it("the committed manifest rebuilds byte-identically at its as_of, and the rule keeps that as_of", () => {
    expect(manifestPayload(atCommitted).equals(committed)).toBe(true);
    expect(newRule(committedAsOf)).toBe(committedAsOf);
    for (const slug of AUDITED) {
      const r = atCommitted.collections.find((c) => c.collection_id === `theme:${slug}`)!;
      expect(r.publication_tier).toBe("audited");
    }
  });

  it("non-overlapping runs (freeze ≥ tip as_of): identical as_of, identical bytes, audited rows unchanged", () => {
    const tipSec = epochSecond(committedAsOf);
    for (const delta of [0, 1, 59, 3600, 86_400, 30 * 86_400]) {
      const freeze = formatAsOf(tipSec + delta);
      expect(newRule(freeze)).toBe(freeze); // pre-#785: as_of = PROMOTE_AS_OF
    }
    // Building is ~1 s per manifest on a loaded runner: rebuild two of them.
    for (const delta of [0, 30 * 86_400]) {
      const freeze = formatAsOf(tipSec + delta);
      const oldAsOf = freeze;
      const before = build(oldAsOf);
      const after = build(newRule(freeze));
      expect(manifestPayload(after).equals(manifestPayload(before))).toBe(true);
      expect(auditedRows(after.collections)).toEqual(auditedRows(before.collections));
    }
  });

  it("overlapping runs (freeze < tip as_of) move as_of to the tip; audited rows stay audited and pass", () => {
    const freeze = formatAsOf(epochSecond(committedAsOf) - 600);
    expect(newRule(freeze)).toBe(committedAsOf);
    // the new rule rebuilds exactly the committed bytes in this case
    expect(manifestPayload(build(newRule(freeze))).equals(committed)).toBe(true);
    for (const row of build(newRule(freeze)).collections.filter((c) => AUDITED.includes(c.slug))) {
      expect(row.publication_tier).toBe("audited");
      expect(row.audit.checks.every((c) => c.status === "passed")).toBe(true);
    }
  });
});
