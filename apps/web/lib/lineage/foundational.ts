/**
 * #715: foundational/reference-list-derived `extends` edges.
 *
 * The pipeline's foundation-paper rule (`classify/classify.ts`
 * `foundationalAncestorEdge`, step 3 of `theme/noLlmRelation.ts`) emits a
 * stable `extends` edge when the cited paper is on the curated foundational
 * allowlist and no citation sentence classified the pair. Many papers cite
 * such a foundation in passing, so "extends" over-claims: the owner approved
 * (12/11) showing these edges separately as
 * 「基礎文献として引用」 rather than as a method development.
 *
 * DISPLAY ONLY: the published relation stays `extends`; the marker is
 * `provenance.classification.method === "foundational_allowlist"` (already
 * validated by `lib/lineage/core.ts`). Every web surface that labels an edge,
 * draws it, or counts 強い関係 goes through this module so the hedge is
 * consistent (legend, tooltips, relation lists, evidence panel, CSV export,
 * error-report link, few-relations note, path summary, main-path weight).
 */
import { relationLabelFor } from "./relations";

/** The approved label (owner decision 12/11). Plain wording, no internal terms. */
export const FOUNDATIONAL_CITE_LABEL_JA = "基礎文献として引用（手法の発展かは未確認）";

/** One-line explanation for the evidence panel / tooltips. */
export const FOUNDATIONAL_CITE_NOTE_JA =
  "分野の基礎文献として引用されていることを、参考文献リストから確認しています。引用文に、手法を発展させたという記述があるかは確認していません。";

/** Reading-guide legend sentence (the swatch says colour + pattern). */
export const FOUNDATIONAL_CITE_LEGEND_JA =
  "緑の短い破線。分野の基礎文献として引用されていることは確認済みですが、手法を発展させたかは引用文で確認していません。強い関係の数には数えません。";

/** The structural shape this module needs from an edge (LineageEdge,
 * NeighborEdge and MainPathEdge all satisfy it). */
export interface FoundationalEdgeLike {
  relation: string;
  provenance?: {
    classification?: { method?: string | null } | null;
  } | null;
}

/** True only for an `extends` edge whose evidence is the foundational
 * reference-list rule (no citation sentence was read for the pair). */
export function isFoundationalCite(edge: FoundationalEdgeLike): boolean {
  return (
    edge.relation === "extends" &&
    edge.provenance?.classification?.method === "foundational_allowlist"
  );
}

/** Edge-aware relation label: the foundational hedge replaces the relation
 * label (audited or not — the evidence class, not the collection tier, is
 * what is unconfirmed); every other edge keeps `relationLabelFor`. */
export function edgeRelationLabelJa(
  edge: FoundationalEdgeLike,
  audited: boolean,
  fallback = "関係",
): string {
  if (isFoundationalCite(edge)) return FOUNDATIONAL_CITE_LABEL_JA;
  return relationLabelFor(edge.relation, audited, fallback);
}

/** Relations the theme header counts as 強い関係 for the few-relations note
 * (拡張・置き換え・対立・後継; the same set ThemesClient counted before #715),
 * minus the foundational reference-list cites, which are not confirmed
 * method developments. `ablation` and `baseline_only` stay out as before. */
export function countStrongRelations(edges: readonly FoundationalEdgeLike[]): number {
  return edges.filter(
    (e) =>
      (e.relation === "extends" ||
        e.relation === "supersedes" ||
        e.relation === "contrasts" ||
        e.relation === "successor") &&
      !isFoundationalCite(e),
  ).length;
}
