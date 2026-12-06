/**
 * R2-77 (#674, design 41): influential classics of a field.
 *
 * The BFS drops every reference cited more than twice the most-cited
 * seed (`seedFilters.ts::filterOffTopicRefs`, the #209 off-topic
 * ceiling): mega-cited generic papers (ResNet, Adam, BERT) are cited by
 * almost every paper of a field and say nothing about its lineage. The
 * same rule also removes the field's own classics whenever the seeds are
 * newer and less cited than them. "Semantic Segmentation" (seeds from
 * 2018 on, max 3,797 citations, ceiling 7,594) lost FCN (45k), DeepLab
 * v2/v3/v3+, SegNet and the dilated-convolution paper this way, although
 * 11-28 of the 34 lineage papers cite each of them.
 *
 * What tells the two apart is the lineage itself: a classic is cited by
 * a large part of the admitted graph AND passes the topic gate on its own
 * text; a generic paper is either cited by few lineage papers or fails
 * the gate (ResNet, VGG, COCO: no theme term, low z). So after the
 * cross-node pass (which reads every node's reference list anyway) a
 * paper re-enters only when ALL of these hold:
 *  - the ceiling is what kept it out (above `2 x max seed citations`, not
 *    ceiling-exempt, not on the implementation-foundation denylist);
 *  - at least {@link MIN_LINEAGE_REFS} distinct graph nodes cite it and
 *    they are at least {@link MIN_LINEAGE_SHARE} of the graph;
 *  - it is not a dataset / benchmark paper (`looksLikeDataset`);
 *  - it is not another record of a node already in the graph;
 *  - the unchanged topic gate admits it (`TopicScope.admits(p, 0, z)`).
 * Everything after the pass (weak-entry, pre-seed and low-impact checks,
 * publication gates) applies to it as to any other node.
 *
 * `PAPERPILOT_INFLUENTIAL_CLASSICS=off` disables the pass.
 */

import { codepointCompare } from "@paperpilot/core";
import type { ThemePaper } from "./openalexWork.js";
import { filterOffTopicRefs, isImplementationFoundation } from "./seedFilters.js";
import { looksLikeDataset } from "./topicScope.js";

/** Distinct lineage nodes that must cite a classic. */
export const MIN_LINEAGE_REFS = 5;
/** ...and the share of the lineage's nodes they must be. Replayed on the
 * 15 published themes (design 41 R2-77): 6 papers re-enter in Semantic
 * Segmentation, none anywhere else; at 0.20 R-CNN also enters there, at
 * 0 a DQN paper (cited by 6 of 65 RLHF nodes) enters RLHF. */
export const MIN_LINEAGE_SHARE = 0.25;

export const INFLUENTIAL_CLASSICS_ENV = "PAPERPILOT_INFLUENTIAL_CLASSICS";

/** On unless the variable says off/0/false/no. */
export function influentialClassicsEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const v = (env[INFLUENTIAL_CLASSICS_ENV] ?? "").trim().toLowerCase();
  return !(v === "off" || v === "0" || v === "false" || v === "no");
}

/** Out-of-graph references seen by the cross-node pass: paper id ->
 * the work as fetched and the distinct graph nodes citing it. */
export type OutsideReferenceTally = Map<string, { paper: ThemePaper; citers: Set<string> }>;

export function recordOutsideReference(
  tally: OutsideReferenceTally,
  ref: ThemePaper,
  citingId: string,
): void {
  const id = ref.paperId;
  if (typeof id !== "string" || id === "") return;
  let entry = tally.get(id);
  if (entry === undefined) {
    entry = { paper: ref, citers: new Set() };
    tally.set(id, entry);
  }
  entry.citers.add(citingId);
}

/** True iff the #209 ceiling (and nothing else in `filterOffTopicRefs`)
 * removes `paper` for a theme whose most-cited seed has `maxSeedCite`. */
export function droppedByCeilingOnly(
  paper: ThemePaper,
  maxSeedCite: number,
  paths: { denylistPath?: string; ceilingExemptPath?: string } = {},
): boolean {
  if (maxSeedCite <= 0) return false;
  if (isImplementationFoundation(paper, paths.denylistPath)) return false;
  return filterOffTopicRefs([paper], { maxSeedCite, ...paths }).length === 0;
}

export interface ClassicCandidate {
  paper: ThemePaper;
  /** Graph nodes citing it, sorted. */
  citers: string[];
}

/** The candidates that pass every check except the topic gate (which
 * needs the embedding score), most-cited-by-the-lineage first, ties by
 * id. Pure; the caller applies the gate and the title identity. */
export function selectClassicCandidates(
  tally: OutsideReferenceTally,
  options: {
    nodeCount: number;
    maxSeedCite: number;
    minRefs?: number;
    minShare?: number;
    denylistPath?: string;
    ceilingExemptPath?: string;
  },
): ClassicCandidate[] {
  const minRefs = options.minRefs ?? MIN_LINEAGE_REFS;
  const minShare = options.minShare ?? MIN_LINEAGE_SHARE;
  if (options.nodeCount <= 0) return [];
  const out: ClassicCandidate[] = [];
  for (const { paper, citers } of tally.values()) {
    const n = citers.size;
    if (n < minRefs || n / options.nodeCount < minShare) continue;
    if (!droppedByCeilingOnly(paper, options.maxSeedCite, options)) continue;
    if (looksLikeDataset(paper)) continue;
    out.push({ paper, citers: [...citers].sort(codepointCompare) });
  }
  out.sort(
    (a, b) =>
      b.citers.length - a.citers.length || codepointCompare(a.paper.paperId, b.paper.paperId),
  );
  return out;
}
