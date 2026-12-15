/**
 * #721 (rest of #716): v2 Focus View display of foundational reference-list
 * `extends` claims. Reuses the v1 rules in `../foundational` so both surfaces
 * hedge the same claims the same way. Display only: relation, decision and
 * trust tier of the claim are never changed.
 *
 * A v2 claim is "audited" when a human verified it (`trust_tier: verified`).
 */
import {
  edgeRelationLabelJa,
  FOUNDATIONAL_CITE_NOTE_JA,
  FOUNDATIONAL_CITE_SHORT_JA,
  foundationalRationaleOverride,
  isFoundationalCite,
} from "../../lineage/foundational";
import { labelForRelation } from "./layout";
import type { LineageV2Claim, LineageV2Node } from "./types";

export { FOUNDATIONAL_CITE_NOTE_JA };

/** True for an `extends` claim decided only by the foundational allowlist. */
export function isFoundationalClaim(claim: LineageV2Claim): boolean {
  return isFoundationalCite({
    relation: claim.relation ?? "",
    provenance: { classification: { method: claim.classification.method } },
  });
}

export interface FoundationalClaimDisplay {
  hedged: boolean;
  label: string;
  /** Short text for the graph canvas (the full label does not fit a lane gap). */
  shortLabel: string;
  rationale: string;
  note: string | null;
}

export function foundationalClaimDisplay(
  claim: LineageV2Claim,
  nodeById: ReadonlyMap<string, LineageV2Node>,
): FoundationalClaimDisplay {
  const audited = claim.trust_tier === "verified";
  const edge = {
    relation: claim.relation ?? "",
    provenance: { classification: { method: claim.classification.method } },
  };
  const hedged = isFoundationalCite(edge) && !audited;
  const srcTitle = nodeById.get(claim.src)?.title || claim.src;
  const dstTitle = nodeById.get(claim.dst)?.title || claim.dst;
  const override = foundationalRationaleOverride(edge, audited, dstTitle, srcTitle);
  return {
    hedged,
    label: hedged ? edgeRelationLabelJa(edge, audited) : labelForRelation(claim.relation),
    shortLabel: hedged ? FOUNDATIONAL_CITE_SHORT_JA : labelForRelation(claim.relation),
    rationale: override ?? claim.rationale,
    note: hedged ? FOUNDATIONAL_CITE_NOTE_JA : null,
  };
}
