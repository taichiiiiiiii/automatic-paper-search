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
 *     Only complete sentences count: published abstracts are cut (themes
 *     ~1,000 characters, catalogs ~300, ending in "…"), so the cut last
 *     fragment is never read as the intro;
 *
 * Rules 3 and 4 never fire when the paper ALSO says it is a method paper
 * (review of #672): the title names a method next to the dataset ("A
 * Dataset and Method", "A Benchmark and Multi-Agent Framework", "Foundation
 * Dataset and Model", "Benchmark with … Algorithm", "<Name>: Benchmarking
 * and Improving …"), a clause-opening gerund makes the dataset an object
 * ("Augmenting … Datasets", "Vectorizing Datasets to …", "Aligning Datasets
 * and Models"), or the abstract says "we propose / present / introduce a …
 * model / framework / method". Trade-off: a pure benchmark paper whose
 * "and" continues to a non-method noun ("A Dataset and Benchmark", "A
 * Benchmark and Metric") still counts, and "Benchmarking and Evaluating /
 * Analyzing …" stays a benchmark. Rules 1 and 2 are not vetoed.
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
  /^(?:to|the|a|an|of|for|in|at|and|or|as|into|we|our|is|are|be|do|does|can|how|what|why|when|only|not|models?|methods?|networks?|nets?|approach(?:es)?|frameworks?|baselines?|algorithms?|architectures?|learning|training|distillation|condensation|pruning|augmentation|selection|search|attacks?|defen[cs]es?|via|using|with|without|towards?|beyond|improv(?:e|es|ing)|is|are|on|from|by|over|across|under|between|among|within|through|against|about)$/i;

/** Words allowed right after the head noun of a dataset clause. */
const FOLLOWER = /^(?:for|of|and|&|with|on|in|to|towards?)$/i;

/** A method the title names next to the dataset ("A Dataset and Method",
 * "A Benchmark and Multi-Agent Framework", "Foundation Dataset and Model"):
 * such a paper contributes a method and stays in a method lineage. */
const METHOD_NOUN =
  /^(?:methods?|models?|frameworks?|approach(?:es)?|algorithms?|agents?|systems?|architectures?|networks?|pipelines?|baselines?|solutions?)$/i;
/** Ends the conjunct after "and" ("A Dataset and Model for …"). */
const CONJUNCT_END =
  /^(?:for|of|with|on|in|to|towards?|via|using|across|beyond|under|over|from|at|by|through)$/i;

function bare(word: string): string {
  return word.replace(/[^\p{L}\p{N}-]/gu, "");
}

/** After "with" only a method of the paper's own counts: "Benchmark with
 * Motion-Centric Adaptive Algorithm" adds one, "Benchmark with Multimodal
 * Large Language Models" names what is evaluated. */
const WITH_METHOD_NOUN =
  /^(?:methods?|frameworks?|approach(?:es)?|algorithms?|baselines?|pipelines?|architectures?|solutions?)$/i;

/** `toks[k]` is "and"/"&" (or "with") and the conjunct after it names a
 * method noun (the last part of a hyphenated word counts: "Multi-Agent"). */
function andLeadsToMethod(toks: readonly string[], k: number): boolean {
  const conj = toks[k] ?? "";
  const nounRe = /^with$/i.test(conj) ? WITH_METHOD_NOUN : METHOD_NOUN;
  if (!/^(?:and|&|with)$/i.test(conj)) return false;
  for (let m = k + 1; m < toks.length; m++) {
    const word = bare(toks[m]!);
    if (CONJUNCT_END.test(word)) return false;
    const last = word.split("-").pop() ?? word;
    if (nounRe.test(word) || nounRe.test(last)) return true;
    if (/[,;]$/.test(toks[m]!)) return false;
  }
  return false;
}

/** A gerund that opens a clause (optionally after an -ly adverb) is a
 * VERB taking the dataset as its object: "Augmenting Small-Scale Audio
 * Classification Datasets", "Vectorizing Datasets to …", "Aligning
 * Datasets and Models", "Automatically Building … Datasets". Task names
 * that are nouns ("Reasoning Benchmark", "Grounding Benchmark") and
 * hyphenated compounds ("OCR-Reasoning Benchmark") are modifiers. */
const NOMINAL_GERUND =
  /^(?:reasoning|understanding|answering|driving|grounding|planning|tracking|captioning|editing|counting|embedding|reading|parsing|rendering|imaging|monitoring|following|programming|forecasting|coding|writing|speaking|listening|retrieving|clustering|matching|labeling|labelling)$/i;
function opensWithVerbGerund(modifiers: readonly string[]): boolean {
  let i = 0;
  if (modifiers.length > 1 && /^[a-z]+ly$/i.test(bare(modifiers[0]!))) i = 1;
  const word = bare(modifiers[i] ?? "");
  return /^[a-z]{3,}ing$/i.test(word) && !NOMINAL_GERUND.test(word);
}

/** Evaluation verbs: "<Name>: Benchmarking and Analyzing …" is still a
 * benchmark paper; any other continuation ("Benchmarking and Improving /
 * Enhancing / Optimizing …", "Benchmarking and New Recipe") adds a method. */
const EVALUATION_VERB =
  /^(?:evaluating|analy[sz]ing|understanding|investigating|dissecting|assessing|measuring|diagnosing|probing|auditing|characteri[sz]ing|exploring|quantifying|examining|comparing)$/i;

/** The title names a method next to its dataset/benchmark (see
 * {@link andLeadsToMethod}, {@link EVALUATION_VERB}): never a dataset paper
 * by its title, and it vetoes the abstract rule too. */
function titleNamesMethod(title: string): boolean {
  const toks = tokens(title);
  const nounRe = new RegExp(`^${NOUN}$`, "i");
  for (let j = 0; j < toks.length; j++) {
    const word = bare(toks[j]!).toLowerCase();
    if (word === "benchmarking") {
      if (
        /^(?:and|&)$/i.test(toks[j + 1] ?? "") &&
        !EVALUATION_VERB.test(bare(toks[j + 2] ?? ""))
      ) {
        return true;
      }
      continue;
    }
    const isDataSet = word === "data" && /^sets?$/i.test(bare(toks[j + 1] ?? ""));
    if (!nounRe.test(word) && !isDataSet && !/-?bench$/i.test(word)) continue;
    let k = isDataSet ? j + 2 : j + 1;
    while (k < toks.length && nounRe.test(bare(toks[k]!))) k++;
    if (andLeadsToMethod(toks, k)) return true;
  }
  return false;
}

/** Finite verbs make a clause a sentence ("… Should Be …", "… Is …"). */
const FINITE_VERB =
  /^(?:should|must|is|are|was|were|can|cannot|could|will|would|may|might|do|does|did|need|needs)$/i;

/** "Position: Benchmarks for … Should Be …" argues; it releases nothing. */
const POSITION_PAPER = /^position ?:/i;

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
  // "Benchmarks for … Should Be Reliability-Aware": a sentence, not a name.
  if (toks.some((w) => FINITE_VERB.test(bare(w)))) return false;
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
      if (modifiers.some((m) => METHOD_WORD.test(bare(m)))) return false;
      // "Augmenting … Datasets", "Vectorizing Datasets": a verb, not a name.
      if (i === 0 && opensWithVerbGerund(modifiers)) return false;
      let k = isDataSet ? j + 2 : j + 1;
      // "Benchmark Datasets for …": a second dataset noun continues the head.
      while (k < toks.length && nounRe.test(toks[k]!)) k++;
      // "A Dataset and Method for …": the paper also contributes a method.
      if (andLeadsToMethod(toks, k)) return false;
      const next = toks[k];
      return next === undefined || FOLLOWER.test(next);
    }
  }
  return false;
}

function titleReason(title: string): string | null {
  const t = clean(title);
  if (POSITION_PAPER.test(t)) return null;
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

/** The abstract / TLDR text a node publishes. */
function abstractTexts(paper: DatasetPaperLike): string[] {
  return [str(paper.short_abstract), str(paper.tldr)].map(clean).filter(Boolean);
}

/** The paper says it introduces a model / method of its own somewhere in
 * the visible abstract or TLDR. */
function abstractIntroducesMethod(paper: DatasetPaperLike): boolean {
  return abstractTexts(paper).some((text) => METHOD_INTRO.test(text));
}

/** Published abstracts are cut (themes at ~1,000 characters, catalogs at
 * ~300) and end with an ellipsis. */
const TRUNCATED = /(?:\u2026|\.\.\.)\s*$/;

/**
 * The abstract introduces a named dataset/benchmark as THE contribution.
 * Only complete sentences count: on a cut abstract the last fragment is
 * dropped, so the intro sentence is never one whose continuation ("…, a
 * benchmark and a model") was cut away. A method intro anywhere in the
 * visible text, or a method named in the title, vetoes it.
 */
function abstractReason(paper: DatasetPaperLike): string | null {
  if (abstractIntroducesMethod(paper)) return null;
  for (const text of abstractTexts(paper)) {
    const sentences = text.split(SENTENCE_SPLIT);
    if (TRUNCATED.test(text)) sentences.pop();
    for (const sentence of sentences) {
      const m = NAMED_DATASET_INTRO.exec(sentence);
      if (m) return `abstract introduces a named dataset/benchmark ("${m[0].slice(0, 80)}")`;
    }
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
  // Title/abstract rules: nothing in the paper may say it is also a method
  // paper — a method in the title, or "we propose/present a … model /
  // framework / method" in the abstract, keeps it.
  if (titleNamesMethod(clean(title))) return null;
  const byTitle = titleReason(title);
  if (byTitle !== null) return abstractIntroducesMethod(paper) ? null : byTitle;
  return abstractReason(paper);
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

/**
 * The exit-4 accounting predicate (`completeness.ts`
 * `isIntentionalExclusion`): a published node is gone on purpose when the
 * rule flags the published node itself, or when this build excluded its id
 * (`meta.excluded_dataset_papers`). The second test covers OpenAlex
 * `type=dataset`, which a published node does not carry.
 */
export function intentionalDatasetExclusion(
  excludedIds: ReadonlySet<string>,
): (publishedNode: unknown) => boolean {
  return (n) => {
    if (n === null || typeof n !== "object") return false;
    const id = (n as { id?: unknown }).id;
    if (typeof id === "string" && excludedIds.has(id)) return true;
    return datasetPaperReason(n as DatasetPaperLike) !== null;
  };
}
