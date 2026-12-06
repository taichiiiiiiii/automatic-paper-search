/**
 * R2-76 (design 41): dataset / benchmark papers are not part of a method
 * lineage (a family tree of ideas). Owner report 2026-12-06: the
 * Semantic Segmentation lineage showed ADE20K, SYNTHIA, COCO-Stuff,
 * "Playing for Data" and PASCAL-Context as nodes — every segmentation
 * paper evaluates on them, so they arrive as cited references.
 *
 * {@link datasetPaperReason} is PRECISION-FIRST: a node is excluded only
 * when its OWN record says it is a dataset/benchmark paper and nothing in
 * it says it is (also) a method paper:
 *
 *  1. OpenAlex Work `type` is `dataset` (Zenodo / figshare records);
 *  2. a curated list of canonical dataset papers whose titles carry no
 *     dataset word ("Microsoft COCO: Common Objects in Context");
 *  3. title shapes where the dataset noun is the HEAD of a title clause:
 *     "The SYNTHIA Dataset: …", "… Through the ADE20K Dataset",
 *     "Cityscapes Dataset for …", "MatrixCity: A Large-scale City Dataset
 *     for …", "GLUE: A Multi-Task Benchmark and …", "ImageNet Large Scale
 *     Visual Recognition Challenge", and "<Name>: Benchmarking …". A
 *     dataset word used as a modifier ("Dataset Distillation", "Benchmarks,
 *     Baselines, and Building Blocks") or after a method word
 *     ("… Networks on the X Benchmark") does not count;
 *  4. the abstract introduces a NAMED dataset/benchmark as the paper's
 *     contribution ("we introduce B-Pref: a benchmark …", "we propose
 *     GraphRAG-Bench, a comprehensive benchmark …") and does not introduce
 *     a model / method / framework ("We present Imagen, a text-to-image
 *     diffusion model … we introduce DrawBench, a … benchmark" stays);
 *     "we also introduce X, a benchmark" is a side contribution and stays.
 *
 * A keep list overrides all of it for papers known to be method papers.
 *
 * The text read is what the node publishes (`title`, `short_abstract`,
 * `tldr`), so replaying the rule over a published `lineage.json` gives
 * exactly what a rebuild would exclude. `PAPERPILOT_EXCLUDE_DATASET_PAPERS=off`
 * turns the exclusion off.
 */

/** Env switch; anything but `off` (case-insensitive) keeps it on. */
export const EXCLUDE_DATASET_PAPERS_ENV = "PAPERPILOT_EXCLUDE_DATASET_PAPERS";

export function datasetExclusionEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (env[EXCLUDE_DATASET_PAPERS_ENV] ?? "").trim().toLowerCase() !== "off";
}

export interface DatasetPaperLike {
  title?: unknown;
  short_abstract?: unknown;
  tldr?: unknown;
  /** OpenAlex Work `type` (carried as `publicationType` on a ThemePaper). */
  publicationType?: unknown;
  type?: unknown;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** NFKC, unified dashes/quotes, collapsed whitespace. */
function clean(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** Comparison key for the curated lists: lower-case alphanumerics only. */
export function titleKey(title: string): string {
  return clean(title)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Canonical dataset/benchmark papers whose titles carry no dataset word.
 * Exact title keys only (precision by construction). Add an entry only
 * for a paper the field cites as "the X dataset" and that proposes no
 * method of its own beyond baselines.
 */
const KNOWN_DATASET_TITLES: ReadonlyMap<string, string> = new Map(
  (
    [
      ["Microsoft COCO: Common Objects in Context", "COCO"],
      ["COCO-Stuff: Thing and Stuff Classes in Context", "COCO-Stuff"],
      ["Playing for Data: Ground Truth from Computer Games", "GTA5"],
      // Owner-designated (2026-12-06) as the PASCAL-Context dataset paper.
      [
        "The Role of Context for Object Detection and Semantic Segmentation in the Wild",
        "PASCAL-Context",
      ],
      ["ImageNet: A large-scale hierarchical image database", "ImageNet"],
      ["The Pascal Visual Object Classes (VOC) Challenge", "PASCAL VOC"],
      ["Are we ready for autonomous driving? The KITTI vision benchmark suite", "KITTI"],
      ["Learning Multiple Layers of Features from Tiny Images", "CIFAR"],
      ["SQuAD: 100,000+ Questions for Machine Comprehension of Text", "SQuAD"],
    ] as const
  ).map(([title, name]) => [titleKey(title), name]),
);

/** Method papers a dataset word could otherwise catch; never excluded. */
const KEEP_TITLES: ReadonlySet<string> = new Set(
  [
    "ImageNet Classification with Deep Convolutional Neural Networks",
    "Unsupervised Domain Adaptation by Backpropagation",
  ].map(titleKey),
);

const NOUN = "(?:data ?sets?|benchmarks?|corpus|corpora)";
/** Words that make a title clause about a method (or a sentence), not a
 * dataset name: method nouns, verbs-as-connectors and function words
 * ("Adapting … to the X Dataset" is not a dataset noun phrase). */
const METHOD_WORD =
  /^(?:to|the|a|an|of|for|in|at|and|or|as|into|we|our|is|are|be|do|does|can|how|what|why|when|only|not|models?|methods?|networks?|nets?|approach(?:es)?|frameworks?|baselines?|algorithms?|architectures?|learning|training|distillation|condensation|pruning|augmentation|selection|search|attacks?|defen[cs]es?|via|using|with|without|towards?|beyond|improv(?:e|es|ing)|is|are|on|from|by)$/i;

/** Words allowed right after the head noun of a dataset clause. */
const FOLLOWER = /^(?:for|of|and|with|on|in|to|towards?)$/i;

/** "The SYNTHIA Dataset", "… Through the ADE20K Dataset". */
const THE_NAMED = new RegExp(
  String.raw`(?:^|\b(?:through|introducing|presenting) )the ((?:[^\s:]+ ){1,4})(${NOUN}|challenge)(?![\p{L}\p{N}-])`,
  "iu",
);

/** "<Name>: Benchmarking …" (B-Pref, MultiHop-RAG). */
const NAMED_BENCHMARKING = /^[^:]{1,40}: ?benchmarking\b/i;

function tokens(text: string): string[] {
  return text.split(" ").filter(Boolean);
}

/** The clause (title head before the first colon, or the subtitle) is a
 * noun phrase whose head is a dataset noun: up to five modifiers
 * (optionally after an article), the noun, then nothing or a
 * preposition/"and" ("A Multi-Task Benchmark and Analysis Platform for
 * …"). `challenge` only counts as the clause's last word ("… Visual
 * Recognition Challenge"; "The Challenge of …" is not a dataset). */
function clauseIsDatasetPhrase(clause: string): boolean {
  const toks = tokens(clause.replace(/[,;]+$/, ""));
  if (toks.length === 0) return false;
  let i = 0;
  if (/^(?:a|an|the)$/i.test(toks[0]!)) i = 1;
  const nounRe = new RegExp(`^${NOUN}$`, "i");
  for (let j = i; j < toks.length && j <= i + 5; j++) {
    const word = toks[j]!.replace(/[,]$/, "");
    const isChallenge = /^challenge$/i.test(word) && j === toks.length - 1;
    // "Data Set": two tokens.
    const isDataSet = /^data$/i.test(word) && /^sets?$/i.test(toks[j + 1]?.replace(/,$/, "") ?? "");
    if (nounRe.test(word) || isChallenge || isDataSet) {
      if (toks[j]!.endsWith(",")) return false; // "Benchmarks, Baselines, and …"
      const modifiers = toks.slice(i, j);
      if (modifiers.some((m) => METHOD_WORD.test(m.replace(/[^\p{L}\p{N}-]/gu, "")))) return false;
      let k = isDataSet ? j + 2 : j + 1;
      // "Benchmark Datasets for …": a second dataset noun continues the head.
      while (k < toks.length && nounRe.test(toks[k]!)) k++;
      const next = toks[k];
      return next === undefined || FOLLOWER.test(next);
    }
  }
  return false;
}

function titleReason(title: string): string | null {
  const t = clean(title);
  const named = THE_NAMED.exec(t);
  if (named) {
    const words = tokens(named[1]!.trim());
    if (!words.some((w) => METHOD_WORD.test(w.replace(/[^\p{L}\p{N}-]/gu, "")))) {
      return `title names "the … ${named[2]!.toLowerCase()}"`;
    }
  }
  if (NAMED_BENCHMARKING.test(t)) return 'title is "<name>: Benchmarking …"';
  const colon = t.indexOf(":");
  const clauses = colon === -1 ? [t] : [t.slice(0, colon), t.slice(colon + 1)];
  for (const clause of clauses) {
    if (clauseIsDatasetPhrase(clause.trim())) {
      return `title clause is a dataset/benchmark noun phrase ("${clause.trim().slice(0, 60)}")`;
    }
  }
  return null;
}

const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=[A-Z])/;
/** "we introduce B-Pref: a benchmark", "we propose GraphRAG-Bench, a
 * comprehensive benchmark", "we introduce RAGBench: the first …
 * benchmark dataset". The introduced NAME must sit right before the
 * article; "also" marks a side contribution. */
const NAMED_DATASET_INTRO = new RegExp(
  String.raw`\b(?:we|this (?:paper|work|article))(?! also)\s+(?:introduce|present|propose|release)s?\s+[\p{Lu}\p{N}][^\s,:;]*(?: [^\s,:;]+){0,2}\s*[,:]\s*(?:a|an|the)\s+(?:[^\s.;]+\s+){0,6}?${NOUN}(?![\p{L}\p{N}-])`,
  "u",
);
/** The paper introduces a model / method of its own. */
const METHOD_INTRO =
  /\b(?:we|this (?:paper|work|article))\s+(?:first\s+|then\s+|further\s+)?(?:propose|present|introduce|develop|design)s?\s+(?:[^\s,:;.]+\s*[,:]\s*)?(?:a|an|the|our)?\s*(?:(?!(?:to|for|of|that|which|designed|benchmarks?|data ?sets?|corpus|corpora)\b)[^\s.;]+\s+){0,6}?(?:models?|methods?|approach|framework|network|architecture|algorithm|agent|library|system|technique|module|mechanism|loss|strategy|paradigm|pipeline|layer|transformer|scheme)\b/i;

function abstractReason(paper: DatasetPaperLike): string | null {
  const body = clean(`${str(paper.short_abstract)} ${str(paper.tldr)}`);
  if (!body) return null;
  if (METHOD_INTRO.test(body)) return null;
  for (const sentence of body.split(SENTENCE_SPLIT)) {
    const m = NAMED_DATASET_INTRO.exec(sentence);
    if (m) return `abstract introduces a named dataset/benchmark ("${m[0].slice(0, 80)}")`;
  }
  return null;
}

/**
 * Why `paper` is a dataset/benchmark paper to exclude from a method
 * lineage, or `null` (keep). See the module comment for the rule.
 */
export function datasetPaperReason(paper: DatasetPaperLike): string | null {
  const title = str(paper.title);
  const key = titleKey(title);
  if (KEEP_TITLES.has(key)) return null;
  for (const t of [paper.publicationType, paper.type]) {
    if (typeof t === "string" && t.trim().toLowerCase() === "dataset") {
      return "OpenAlex type dataset";
    }
  }
  const known = KNOWN_DATASET_TITLES.get(key);
  if (known !== undefined) return `known dataset paper (${known})`;
  return titleReason(title) ?? abstractReason(paper);
}

export interface DatasetExclusion {
  id: string;
  title: string;
  reason: string;
}

/**
 * Non-focus nodes `datasetPaperReason` flags, sorted by id. Focus (seed)
 * nodes are never removed here: a seed is chosen by the seed filters
 * (which already skip dataset papers among canonical seeds), and removing
 * one would change the build's seed set; it is logged instead.
 */
export function datasetExclusions<
  T extends DatasetPaperLike & { id: string; is_focus?: boolean | undefined },
>(
  nodes: Iterable<T>,
  options: {
    focusIds?: ReadonlySet<string>;
    publicationTypeOf?: (node: T) => string | null | undefined;
  } = {},
): { excluded: DatasetExclusion[]; keptFocus: DatasetExclusion[] } {
  const excluded: DatasetExclusion[] = [];
  const keptFocus: DatasetExclusion[] = [];
  for (const node of nodes) {
    const publicationType = options.publicationTypeOf?.(node) ?? node.publicationType;
    const reason = datasetPaperReason({ ...node, publicationType });
    if (reason === null) continue;
    const row = { id: node.id, title: str(node.title), reason };
    const focus = options.focusIds ? options.focusIds.has(node.id) : node.is_focus === true;
    (focus ? keptFocus : excluded).push(row);
  }
  const byId = (a: DatasetExclusion, b: DatasetExclusion): number =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return { excluded: excluded.sort(byId), keptFocus: keptFocus.sort(byId) };
}
