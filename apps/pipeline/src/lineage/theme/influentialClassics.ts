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
 *  - it is not a dataset / benchmark paper ({@link isDatasetCandidate});
 *  - it is not another record of a node already in the graph;
 *  - the unchanged topic gate admits it (`TopicScope.admits(p, 0, z)`).
 * Everything after the pass (weak-entry, pre-seed and low-impact checks,
 * publication gates) applies to it as to any other node. An admitted
 * classic is recorded with `path: "classic"` and its gate verdict, so in
 * `confirmWeakAdmissions` it is a strong lender (it vouches for weak
 * entries it is linked to) when z >= zHi, and is itself a weak entry
 * (corroborated by its >= 5 in-graph links) below that.
 *
 * Edges: every graph node citing the classic gets an edge to it; then the
 * cross-node walk runs once more with the admitted classics as the CITING
 * papers (one reference list each, OpenAlex), so the links among the
 * classics (FCN -> DeepLab v3 -> v3+) and from a classic to older graph
 * nodes (DeconvNet -> SegNet) exist too. Without an admitted classic none
 * of this runs and the build is byte-identical to one without the pass.
 *
 * Conservative by design: candidates are judged on the text OpenAlex
 * returned for the reference (title + abstract). The S2 abstract fallback
 * the depth-1 pool gets (#644) is NOT applied here, so a classic without
 * an OpenAlex abstract can only enter on its title (U-Net stays out).
 *
 * `PAPERPILOT_INFLUENTIAL_CLASSICS=off` disables the pass.
 */

import { codepointCompare } from "@paperpilot/core";
import type { ThemePaper } from "./openalexWork.js";
import { filterOffTopicRefs, isImplementationFoundation } from "./seedFilters.js";
import { looksLikeDataset } from "./topicScope.js";

/**
 * Canonical dataset papers whose titles carry no dataset word (exact
 * normalized titles), plus title shapes of benchmark challenges. A local
 * stop-gap: R2-76 (#672, `datasetPapers.ts::datasetPaperReason`) has the
 * full rule; once it is on develop {@link isDatasetCandidate} should call
 * it instead of this list (follow-up issue).
 */
const KNOWN_DATASET_TITLES: ReadonlySet<string> = new Set(
  [
    "Microsoft COCO: Common Objects in Context",
    "COCO-Stuff: Thing and Stuff Classes in Context",
    "The Pascal Visual Object Classes (VOC) Challenge",
    "The Pascal Visual Object Classes Challenge: A Retrospective",
    "ImageNet Large Scale Visual Recognition Challenge",
    "ImageNet: A large-scale hierarchical image database",
    "Playing for Data: Ground Truth from Computer Games",
    "The Role of Context for Object Detection and Semantic Segmentation in the Wild",
    "Learning Multiple Layers of Features from Tiny Images",
  ].map(datasetTitleKey),
);

/** "<…> Visual Recognition Challenge", "The <X> Visual Object Classes … Challenge". */
const CHALLENGE_TITLE_RE =
  /\b(?:visual recognition challenge|visual object classes\b.*\bchallenge)\b/i;

function datasetTitleKey(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** R2-77: a dataset / benchmark paper never re-enters as a classic:
 * `looksLikeDataset` (dataset words in the title, "we introduce a
 * dataset" in the abstract), an OpenAlex `dataset` record, or a known
 * dataset paper / benchmark challenge title (COCO, PASCAL VOC, ILSVRC). */
export function isDatasetCandidate(paper: ThemePaper): boolean {
  if (looksLikeDataset(paper)) return true;
  const type = paper.publicationType ?? (paper as { type?: unknown }).type;
  if (typeof type === "string" && type.toLowerCase() === "dataset") return true;
  const title = typeof paper.title === "string" ? paper.title : "";
  if (title === "") return false;
  return KNOWN_DATASET_TITLES.has(datasetTitleKey(title)) || CHALLENGE_TITLE_RE.test(title);
}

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

/** Distinct citing lineage nodes a classic needs in a graph of
 * `nodeCount` nodes (`max(minRefs, ceil(minShare x nodeCount))`). */
export function requiredLineageRefs(
  nodeCount: number,
  minRefs: number = MIN_LINEAGE_REFS,
  minShare: number = MIN_LINEAGE_SHARE,
): number {
  let need = Math.max(minRefs, Math.ceil(minShare * nodeCount));
  // Same comparison as the selection (n / nodeCount >= minShare), so a
  // float rounding in ceil never disagrees with it.
  while (need > minRefs && (need - 1) / nodeCount >= minShare) need -= 1;
  return need;
}

function byRefsThenId(a: ClassicCandidate, b: ClassicCandidate): number {
  return b.citers.length - a.citers.length || codepointCompare(a.paper.paperId, b.paper.paperId);
}

/** The candidates that pass every check except the topic gate (which
 * needs the embedding score), most-cited-by-the-lineage first, ties by
 * id. Pure; the caller applies the gate and the title identity.
 * `nearMiss`, when given, receives the ceiling-dropped non-dataset papers
 * exactly one citing node short of the bar (for the log only). */
export function selectClassicCandidates(
  tally: OutsideReferenceTally,
  options: {
    nodeCount: number;
    maxSeedCite: number;
    minRefs?: number;
    minShare?: number;
    denylistPath?: string;
    ceilingExemptPath?: string;
    nearMiss?: ClassicCandidate[];
  },
): ClassicCandidate[] {
  const minRefs = options.minRefs ?? MIN_LINEAGE_REFS;
  const minShare = options.minShare ?? MIN_LINEAGE_SHARE;
  if (options.nodeCount <= 0) return [];
  const need = requiredLineageRefs(options.nodeCount, minRefs, minShare);
  const out: ClassicCandidate[] = [];
  const near: ClassicCandidate[] = [];
  for (const { paper, citers } of tally.values()) {
    const n = citers.size;
    const passes = n >= minRefs && n / options.nodeCount >= minShare;
    if (!passes && !(options.nearMiss && n === need - 1)) continue;
    if (!droppedByCeilingOnly(paper, options.maxSeedCite, options)) continue;
    if (isDatasetCandidate(paper)) continue;
    (passes ? out : near).push({ paper, citers: [...citers].sort(codepointCompare) });
  }
  out.sort(byRefsThenId);
  if (options.nearMiss) options.nearMiss.push(...near.sort(byRefsThenId));
  return out;
}
