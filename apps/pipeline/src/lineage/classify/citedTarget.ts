/**
 * Which citation-context sentences are about the CITED paper (R2-16).
 *
 * Semantic Scholar returns, for one citing->cited pair, every sentence of
 * the citing paper that carries the cited reference's marker. Many of
 * those sentences cite several works at once ("[3, 7, 12]"), some are
 * extraction noise (a bare marker list "[19, 41].", a bibliography line
 * "[17] Tri Dao, …", a flattened table row), and a cue word in a sentence
 * (build on / unlike / outperform) may be about another work in it. The
 * second review found extends edges driven by such sentences and quotes
 * that never mention the cited paper (ERROR_PATTERNS 3, 4).
 *
 * This module answers, per sentence:
 *   - is it usable as evidence at all ({@link isUsableContext});
 *   - does it point at the cited paper ({@link sentenceTarget}): by name
 *     (the short title, its acronym, the first author's surname), by the
 *     cited paper's reference marker when we can infer it, or because it
 *     cites exactly one work;
 * and picks the quote to show ({@link pickQuote}).
 *
 * Pure functions only.
 */

import type { ClassifyPaperLike } from "../../collect/llm/provider.js";
import { citationTargetCount } from "./citationCount.js";

/** What we know about the cited paper for target matching. */
export interface CitedIdentity {
  /** Names the citing paper may use for the cited paper (lower-cased). */
  aliases: string[];
  /** R2-21: the cited paper's first-author surname (folded, lower-cased), when known. */
  surname?: string | null;
  /** The cited paper's numeric reference marker in the citing paper,
   * when it could be inferred from the contexts (`null` otherwise). */
  marker: number | null;
  /** #505: the pre-#505 names (standalone family word, matched after a
   * hyphen too). Used only where a name that is NOT found would grant a
   * relation (marker inference, dropping the citing paper's self name, the
   * unnamed fallback of {@link cueTargetsCited}), so that narrowing the
   * names can never add a strong relation. Defaults to `aliases`. */
  looseAliases?: string[];
  /** #1085: longer names that contain one of `aliases` but that the citing
   * paper gives to ANOTHER work ("Faster R-CNN [27]" when the cited paper is
   * R-CNN [11]). See {@link withoutOtherNames}. */
  otherNames?: string[];
  /** #1123: the cited paper's title (folded, lower-cased), when known. */
  title?: string | null;
  /** #1123: the cited paper's abstract (or TL;DR), when known. Read only to
   * see whether a name may be the paper's own ({@link contrastNamesOtherWork}). */
  abstract?: string | null;
  /** #1178: those of `aliases` that name a family of works the cited paper
   * belongs to, not the paper itself ({@link familyNames}). */
  familyNames?: string[];
}

/** How a sentence refers to the cited paper. */
export type SentenceTarget =
  /** names the cited paper (alias) or carries its inferred marker */
  | "named"
  /** cites exactly one work — S2 attached it to this pair, so it is the cited one */
  | "single"
  /** no citation marker recognised (S2 sometimes strips them) */
  | "unmarked"
  /** cites two works, neither named */
  | "pair"
  /** cites three or more works and does not single out the cited one */
  | "multi"
  /** carries numeric markers, none of which is the cited paper's inferred marker */
  | "other";

const MIN_CONTEXT_CHARS = 40;
const MIN_CONTEXT_LETTERS = 25;

/** Words too generic to identify a paper on their own. */
const GENERIC_WORDS: ReadonlySet<string> = new Set(
  [
    "a",
    "an",
    "the",
    "on",
    "of",
    "for",
    "and",
    "in",
    "with",
    "to",
    "via",
    "towards",
    "toward",
    "is",
    "are",
    "all",
    "you",
    "need",
    "deep",
    "neural",
    "network",
    "networks",
    "learning",
    "model",
    "models",
    "graph",
    "graphs",
    "vision",
    "visual",
    "video",
    "image",
    "images",
    "language",
    "transformer",
    "transformers",
    "attention",
    "efficient",
    "fast",
    "faster",
    "scalable",
    "large",
    "scale",
    "new",
    "general",
    "improved",
    "improving",
    "training",
    "self",
    "supervised",
    "towards",
    "beyond",
    "simple",
    "survey",
    "review",
    "mixture",
    "experts",
    "expert",
    "sparse",
    "dense",
    "prediction",
    "segmentation",
    "detection",
    "classification",
    "recognition",
    // R2-39: field words ("Reinforcement Learning: A Survey" is not named by
    // "rule-based reinforcement learning"; "Flow Straight and Fast" not by
    // "Flow Matching").
    "reinforcement",
    "flow",
    "flows",
    "diffusion",
    "generative",
  ].map((w) => w.toLowerCase()),
);

/** Bibliography line extracted as a "context": "[17] Tri Dao, Daniel Y. Fu…",
 * "17. Dao, T., Fu, D. Y., …", or a line that reads like a reference entry. */
const BIB_LEAD = /^\s*(?:\[\d{1,4}\]|\d{1,4}\.)\s+\p{Lu}[\p{L}'’-]*(?:\s+\p{Lu}\.?)*[\s,.]/u;
const BIB_VENUE =
  /\b(?:arXiv\s+preprint|In\s+Proceedings|Proc\.|Advances\s+in\s+Neural|pp\.\s*\d|vol\.\s*\d|Conference\s+on)\b/i;
const MARKER_GROUP = /\[[\d,;\s–—-]{1,80}\]/g;

function stripMarkers(s: string): string {
  return s
    .replace(MARKER_GROUP, " ")
    .replace(/\((?:[^()]*\b(?:1[89]|20)\d{2}[a-z]?\b[^()]*)\)/g, " ");
}

/** A bibliography entry mis-extracted as a citation context. */
export function isBibliographyLine(sentence: string): boolean {
  const s = sentence.trim();
  if (BIB_LEAD.test(s) && (BIB_VENUE.test(s) || /\b(?:1[89]|20)\d{2}\b/.test(s))) return true;
  // "[17] Tri Dao, Daniel Y. Fu, Stefano Ermon, …": a marker then a name list.
  return /^\s*\[\d{1,4}\]\s+(?:\p{Lu}[\p{L}'’.-]*\s+){1,3}\p{Lu}[\p{L}'’-]+,/u.test(s);
}

/** Whether a context sentence can serve as evidence / be quoted: not a
 * bibliography line, not just citation markers, at least
 * {@link MIN_CONTEXT_CHARS} characters with {@link MIN_CONTEXT_LETTERS}
 * letters left once the markers are removed. */
export function isUsableContext(sentence: string): boolean {
  if (typeof sentence !== "string") return false;
  const s = sentence.replace(/\s+/g, " ").trim();
  if (Array.from(s).length < MIN_CONTEXT_CHARS) return false;
  if (isBibliographyLine(s)) return false;
  const letters = stripMarkers(s).match(/\p{L}/gu)?.length ?? 0;
  return letters >= MIN_CONTEXT_LETTERS;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/**
 * R2-21: fold diacritics, including the spacing accents PDF extraction
 * leaves behind ("Veliˇckovi´c" -> "Velickovic"), and compatibility forms
 * ("ﬁ" -> "fi"), so names in S2 contexts match the cited paper's metadata.
 */
export function foldText(s: string): string {
  // Spacing accents first: NFKD turns "´" into a space plus a combining mark.
  return s
    .replace(/[\u00a8\u00b4\u02c6-\u02df]/gu, "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .normalize("NFC");
}

/** Surname of one author entry ("Thomas N. Kipf" -> "Kipf", "Wagner, Christopher" -> "Wagner"). */
function surnameOf(entry: unknown): string | null {
  const name =
    typeof entry === "string"
      ? entry
      : entry && typeof entry === "object"
        ? str((entry as { name?: unknown }).name)
        : "";
  const comma = name.indexOf(",");
  const parts = (comma > 0 ? name.slice(0, comma) : name).trim().split(/\s+/).filter(Boolean);
  const last = comma > 0 ? parts.join(" ") : parts[parts.length - 1];
  return last ? foldText(last) : null;
}

/** Surnames of the cited paper's authors, in order (empty when unknown). */
function authorSurnames(paper: ClassifyPaperLike): string[] {
  const raw = (paper as Record<string, unknown>).authors;
  if (!Array.isArray(raw)) return [];
  return raw.map(surnameOf).filter((s): s is string => s !== null && s.length > 0);
}

function firstAuthorSurname(paper: ClassifyPaperLike): string | null {
  const last = authorSurnames(paper)[0];
  return last && last.length >= 3 ? last : null;
}

/**
 * R2-21: how a citing paper writes the cited paper's author list in an
 * author-year citation: "Kipf and Welling", "Kipf & Welling" (two
 * authors), "Hamilton, Ying, and Leskovec" (three). "<first> et al" is
 * added by {@link citedAliases} for any author count.
 */
function authorListAliases(paper: ClassifyPaperLike): string[] {
  const s = authorSurnames(paper);
  if (s.length === 2) return [`${s[0]} and ${s[1]}`, `${s[0]} & ${s[1]}`];
  if (s.length === 3) {
    return [
      `${s[0]}, ${s[1]}, and ${s[2]}`,
      `${s[0]}, ${s[1]} and ${s[2]}`,
      `${s[0]}, ${s[1]}, & ${s[2]}`,
    ];
  }
  return [];
}

/** The part of a title before its first colon (the method name for
 * "Swin Transformer: Hierarchical …"), or `null` when that part is long. */
export function titleStem(title: string): string | null {
  const idx = title.indexOf(":");
  if (idx <= 0) return null;
  const stem = title.slice(0, idx).trim();
  return stem.split(/\s+/).length <= 5 ? stem : null;
}

/** Acronym of a multi-word name ("Pyramid Vision Transformer" -> "pvt"). */
function acronym(name: string): string | null {
  const words = name.split(/[\s-]+/).filter((w) => /^\p{Lu}/u.test(w));
  if (words.length < 3) return null;
  return words.map((w) => w[0]).join("");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** #505: function words that, as the second word of a title stem, make the
 * first word a family name (“NeRF in the Wild”, “BERT for …”). */
const STEM_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "the",
  "in",
  "of",
  "for",
  "on",
  "with",
  "to",
  "from",
  "at",
  "by",
  "and",
  "as",
  "via",
  "into",
  "under",
  "without",
  "beyond",
  "towards",
  "toward",
]);

/** Plural nouns that make “<family> <noun>” a group of the family's works. */
const FAMILY_GROUP_NOUNS = [
  "works",
  "methods",
  "approaches",
  "models",
  "variants",
  "papers",
  "studies",
  "frameworks",
  "techniques",
];

/** “nerf works”, “nerf-based methods”, …: a family name that refers to the
 * cited paper only as one of a group of the family's works (#505). */
function familyGroupAliases(family: string): string[] {
  return FAMILY_GROUP_NOUNS.flatMap((n) => [`${family} ${n}`, `${family}-based ${n}`]);
}

/** #505: while set, every #505 narrowing is off (the rules as they were
 * before #505). Only {@link withPre505Rules} sets it. */
let pre505 = false;

/**
 * #505: run `fn` under the rules as they were before #505. The pair-level
 * guard in `classifyApiRelationV3` compares both answers so that narrowing
 * a sentence (a contrast that no longer targets the cited paper, a build-on
 * that became usage) can never open another path to a strong relation (the
 * abstract fallback, the scope-build override). Synchronous only.
 */
export function withPre505Rules<T>(fn: () => T): T {
  const prev = pre505;
  pre505 = true;
  try {
    return fn();
  } finally {
    pre505 = prev;
  }
}

/** Whether {@link withPre505Rules} is running (for rules in other modules). */
export function pre505RulesActive(): boolean {
  return pre505;
}

/** Lower-cased names by which the citing paper may refer to the cited one. */
export function citedAliases(cited: ClassifyPaperLike): string[] {
  const sets = aliasSets(cited);
  return pre505 ? sets.legacy : sets.strict;
}

/** The aliases ({@link citedAliases}) and the pre-#505 set (`legacy`: the
 * standalone family word instead of its group phrases). */
function aliasSets(cited: ClassifyPaperLike): { strict: string[]; legacy: string[] } {
  const title = str((cited as Record<string, unknown>).title);
  // Both lists keep the pre-#505 insertion order: marker votes are settled
  // by it on ties (`inferCitedMarker`), so `legacy` must equal the old list.
  const strict = new Set<string>();
  const legacy = new Set<string>();
  const add = (a: string) => {
    strict.add(a);
    legacy.add(a);
  };
  const stem = titleStem(title);
  // R2-39: a stem made of field words only names a field, not a paper.
  const fieldOnly =
    stem
      ?.toLowerCase()
      .split(/[\s-]+/)
      .every((w) => GENERIC_WORDS.has(w)) ?? false;
  const names = stem && !fieldOnly ? [stem] : [];
  for (const name of names) {
    add(name.toLowerCase());
    // "PVT v2" is also written "PVTv2"; "FlashAttention-2" as "FlashAttention 2".
    add(name.toLowerCase().replace(/\s+(v?\d)\b/g, "$1"));
    const acr = acronym(name);
    if (acr) add(acr.toLowerCase());
    // The first distinctive word of a multi-word stem ("Swin" of "Swin
    // Transformer", "Tokens-to-Token" of "Tokens-to-Token ViT").
    const words = name.split(/\s+/);
    if (words.length > 1) {
      const w = (words[0] as string).replace(/[^\p{L}\p{N}-]/gu, "");
      if (w.length >= 3 && !GENERIC_WORDS.has(w.toLowerCase())) {
        // #505: when the second word is a function word (“NeRF in the
        // Wild”), the first word is the family name (NeRF), not this
        // paper's: it names the paper only as one of a group of the
        // family's works (“previous NeRF works [34, 31, 27]”).
        if (STEM_FUNCTION_WORDS.has((words[1] as string).toLowerCase())) {
          for (const g of familyGroupAliases(w.toLowerCase())) strict.add(g);
          legacy.add(w.toLowerCase());
        } else {
          add(w.toLowerCase());
        }
      }
    }
  }
  const surname = firstAuthorSurname(cited);
  if (surname) add(`${surname.toLowerCase()} et al`);
  if (surname) for (const x of authorListAliases(cited)) add(x.toLowerCase());
  const keep = (xs: Set<string>) => [...xs].filter((x) => x.length >= 3);
  return { strict: keep(strict), legacy: keep(legacy) };
}

/** The year written right after an author mention: "et al. (2017b)",
 * "Welling, 2016", "Leskovec 2017)". */
const YEAR_AFTER = /^\.?\s*,?\s*\(?\s*((?:1[89]|20)\d{2})([a-z]?)\b/;

function mentions(sentence: string, alias: string, afterHyphen = false): boolean {
  // Word-bounded, case-insensitive; "Swin" matches "Swin-B" but not "CSWin".
  // #505: nor after a hyphen — "mip-NeRF" names another work than NeRF
  // (`afterHyphen` restores the pre-#505 match for the loose tests).
  const before = afterHyphen || pre505 ? "\\p{L}\\p{N}" : "\\p{L}\\p{N}-";
  const re = new RegExp(`(?<![${before}])${escapeRe(foldText(alias))}(?![\\p{L}])`, "giu");
  const text = foldText(sentence);
  const years = new Set<string>();
  let hit = false;
  for (const m of text.matchAll(re)) {
    hit = true;
    const y = YEAR_AFTER.exec(text.slice((m.index ?? 0) + m[0].length));
    if (y === null) continue;
    // R2-21: an author citation is ambiguous when the same author list is
    // cited with a lettered year ("Hamilton et al. (2017b)" — the same
    // authors have several papers that year) or with two different years
    // in one sentence ("Kipf & Welling, 2017 … Kipf & Welling, 2016").
    if (y[2]) return false;
    years.add(y[1] as string);
  }
  return hit && years.size <= 1;
}

/** Family / generic acronyms that never name one paper on their own. */
const GENERIC_NAMES: ReadonlySet<string> = new Set(
  [
    "AI",
    "ML",
    "NLP",
    "CV",
    "NN",
    "NNS",
    "DNN",
    "CNN",
    "RNN",
    "GNN",
    "MLP",
    "LSTM",
    "GRU",
    "GPU",
    "TPU",
    "CPU",
    "SOTA",
    "LLM",
    "MOE",
    "API",
    "PCA",
    "SVM",
    "WL",
    "ROI",
    "IEEE",
    "ACM",
  ].map((w) => w.toLowerCase()),
);

/** A token shaped like a method name: two or more capitals ("GCN",
 * "GraphSAGE", "MoNet", "PATCHY-SAN"), letters/digits/hyphens only. */
const METHOD_NAME = /^(?=(?:[^\p{Lu}]*\p{Lu}){2})\p{L}[\p{L}\p{N}-]{1,24}$/u;

function normaliseName(raw: string): string | null {
  // "GCNs" / "DCNNs" -> "GCN" / "DCNN" (plural of an all-caps acronym).
  const name = /^\p{Lu}[\p{Lu}\p{N}-]+s$/u.test(raw) ? raw.slice(0, -1) : raw;
  if (!METHOD_NAME.test(name)) return null;
  const low = name.toLowerCase();
  if (GENERIC_NAMES.has(low) || GENERIC_WORDS.has(low) || low.length < 3) return null;
  return low;
}

/**
 * R2-21: method names the citing paper itself gives the cited paper,
 * read from the pair's contexts: a name-shaped token written right before
 * the cited paper's own citation — "GCN (Kipf and Welling 2017)",
 * "GraphSAGE (Hamilton, Ying, and Leskovec 2017)", "GRAPHSAGE [16]" when
 * 16 is the cited paper's inferred marker, "network (GCN) [4]". Many
 * method papers carry their name only in the abstract or not at all
 * ("Semi-Supervised Classification with Graph Convolutional Networks"),
 * so the title stem cannot supply it. The name only counts for this
 * pair's sentences (it comes from them).
 */
export function contextMethodNames(
  contexts: readonly string[],
  cited: ClassifyPaperLike,
  marker: number | null,
): string[] {
  return [...new Set(contextNames(contexts, cited, marker).map((n) => n.name))];
}

/** #1178: one place where a context gives the cited paper a name. `alone`:
 * the citation is the cited paper's only, and the name is not the last word of
 * a longer one. “GANs [17, 5, 47]” and “Wasserstein GAN [1]” are not alone. */
function contextNames(
  contexts: readonly string[],
  cited: ClassifyPaperLike,
  marker: number | null,
): { name: string; alone: boolean }[] {
  const surname = firstAuthorSurname(cited)?.toLowerCase() ?? null;
  const out: { name: string; alone: boolean }[] = [];
  const NAME_BEFORE = /(?<![\p{L}\p{N}_-])\(?([\p{L}][\p{L}\p{N}-]{1,24})\)?\s*([[(])/gu;
  for (const raw of contexts) {
    if (typeof raw !== "string") continue;
    const c = foldText(raw);
    for (const m of c.matchAll(NAME_BEFORE)) {
      const name = normaliseName(m[1] as string);
      if (name === null) continue;
      const at = (m.index ?? 0) + m[0].length;
      const rest = c.slice(at, at + 120);
      let cites = false;
      let group = false;
      if (m[2] === "[") {
        const close = rest.indexOf("]");
        if (marker !== null && close > 0) {
          const markers = numericMarkers(`[${rest.slice(0, close + 1)}`);
          cites = markers.includes(marker);
          group = markers.length > 1;
        }
      } else if (surname !== null) {
        // "(Kipf and Welling 2017)", "(Hamilton et al., 2017)", "(Kipf & Welling, 2017; …)".
        const head = rest.toLowerCase();
        cites =
          head.startsWith(surname) &&
          /^[\s,&]|^\s*et\s+al|^\s+and\b/.test(head.slice(surname.length));
        // Not "(Hamilton et al., 2017b)": a lettered year may be another paper.
        const close = head.indexOf(")");
        if (cites && /\b(?:1[89]|20)\d{2}[a-z]\b/.test(head.slice(0, close > 0 ? close : 60)))
          cites = false;
        group = head.slice(0, close > 0 ? close : head.length).includes(";");
      }
      if (!cites) continue;
      const word = /(?<=[^.!?\s]\s+)(\p{Lu}[\p{L}\p{N}-]*)\s+$/u.exec(c.slice(0, m.index))?.[1];
      const longer = word !== undefined && !NOT_A_NAME_PART.has(word.toLowerCase());
      out.push({ name, alone: !group && !longer });
    }
  }
  return out;
}

/**
 * #1178: whether the title uses `name` for something that existed before the
 * paper: the name itself after the first word (“Wasserstein GAN”, “Improved
 * Techniques for Training GANs”), or its expansion after a word that narrows
 * it (“… with Deep Convolutional Generative Adversarial Networks”). Not
 * “Generative Adversarial Networks” nor “… with Graph Convolutional Networks”:
 * that paper may be the one that gave the name.
 */
function titleBuildsOnName(name: string, title: string): boolean {
  const words = title.toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? [];
  if (words.some((w, i) => i > 0 && (w === name || w === `${name}s`))) return true;
  return words.some(
    (_, i) =>
      i > 0 &&
      i + name.length <= words.length &&
      !STEM_FUNCTION_WORDS.has(words[i - 1] as string) &&
      [...name].every((ch, k) => (words[i + k] as string).startsWith(ch)),
  );
}

/**
 * #1178: names the contexts give the cited paper that are only the name of its
 * family: no context cites the paper alone under the name
 * ({@link contextNames}), and its title uses it for earlier work
 * ({@link titleBuildsOnName}).
 */
function familyNames(
  contexts: readonly string[],
  cited: ClassifyPaperLike,
  marker: number | null,
): string[] {
  const title = foldText(str((cited as Record<string, unknown>).title));
  const found = contextNames(contexts, cited, marker);
  const alone = new Set(found.filter((n) => n.alone).map((n) => n.name));
  return [...new Set(found.map((n) => n.name))].filter(
    (n) => !alone.has(n) && titleBuildsOnName(n, title) && !ownNameIn(n, abstractOf(cited) ?? ""),
  );
}

/** #1085: words that, before a name, do not make it another work's name. */
const NOT_A_NAME_PART: ReadonlySet<string> = new Set(
  (
    "a an the this that these those our we their its in of on for from to with by as and or both " +
    "like unlike while when where since using following extending original vanilla standard " +
    "classic classical basic plain conventional traditional popular recent"
  ).split(" "),
);

/**
 * #1085: longer names built on an alias of the cited paper that belong to
 * another work. The contexts themselves have to show it: a capitalised word
 * right before the alias, not at the start of a sentence, and the longer name
 * directly followed by a numeric marker group WITHOUT the cited paper's
 * marker ("Faster R-CNN [27]", "Mask R-CNN [13]" for R-CNN = [11]). A longer
 * name that is also written with the cited marker, or that is one of the
 * cited paper's own names or part of its title, is not taken. Without an
 * inferred marker nothing is.
 */
function otherWorkNames(
  contexts: readonly string[],
  cited: ClassifyPaperLike,
  aliases: readonly string[],
  marker: number | null,
): string[] {
  if (marker === null) return [];
  const title = foldText(str((cited as Record<string, unknown>).title)).toLowerCase();
  const others = new Set<string>();
  const own = new Set<string>(aliases);
  for (const raw of contexts) {
    if (typeof raw !== "string") continue;
    const c = foldText(raw);
    for (const alias of aliases) {
      if (/ et al$/.test(alias)) continue;
      const re = new RegExp(
        `(?<=[^.!?\\s]\\s+)(\\p{L}[\\p{L}\\p{N}-]*)\\s+(${escapeRe(foldText(alias))})\\s*(\\[[^\\]]{1,80}\\])`,
        "giu",
      );
      for (const m of c.matchAll(re)) {
        const word = m[1] as string;
        if (!/^\p{Lu}/u.test(word) || NOT_A_NAME_PART.has(word.toLowerCase())) continue;
        const markers = numericMarkers(m[3] as string);
        if (markers.length === 0) continue;
        const name = `${word} ${m[2] as string}`.toLowerCase();
        if (markers.includes(marker)) own.add(name);
        else others.add(name);
      }
    }
  }
  return [...others].filter((n) => !own.has(n) && !title.includes(n));
}

/**
 * #1085: `sentence` with the longer names of other works
 * ({@link CitedIdentity.otherNames}) replaced, so that "a variant of Faster
 * R-CNN from [39]" no longer names R-CNN. Unchanged when there are none.
 */
export function withoutOtherNames(sentence: string, id: CitedIdentity): string {
  let out = sentence;
  for (const n of id.otherNames ?? []) {
    const body = foldText(n).split(/\s+/).map(escapeRe).join("\\s+");
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}-])${body}(?![\\p{L}])`, "giu"), "another work");
  }
  return out;
}

/** #1092: cue words that are also the participle of a proper name. Only the
 * ones real citation contexts were seen to misread are listed. */
const NAME_PARTICIPLE = /^Extended$/;
/** #1092: before a capitalised participle, these make it a verb ("we
 * Extended X") or the citing paper's own work ("our Extended X", "we propose
 * Extended X"). */
const NOT_BEFORE_A_NAME: ReadonlySet<string> = new Set(
  (
    "i we our they it that which who also further then has have had is are was were be been being " +
    "propose proposes proposed present presents presented introduce introduces introduced " +
    "develop develops developed"
  ).split(" "),
);
/** #1092: words a title-case heading writes in lower case. */
const HEADING_SMALL_WORDS: ReadonlySet<string> = new Set(
  (
    "a an the of on in at to for from with without by via over under into onto and or nor but as " +
    "vs using through between across et al is are"
  ).split(" "),
);

/** #1092: a heading or title: no lower-case word but the small ones. */
function isTitleCase(text: string): boolean {
  const words = text.match(/\p{L}[\p{L}\p{N}'’-]*/gu) ?? [];
  return !words.some((w) => /^\p{Ll}/u.test(w) && !HEADING_SMALL_WORDS.has(w));
}

/**
 * #1092: the cue at `at` is a part of a proper name, not a verb: "Extended"
 * in "a … Federated Extended MNIST (…) dataset" or "we use Extended MNIST
 * [5]". It is written with a capital in running text, a word or a list item
 * stands before it in the same sentence, and the next word has a capital too.
 * A sentence start, a title-case heading, all-caps text and lower-case
 * "extended" stay cues.
 */
export function cueInsideName(sentence: string, at: number, cueText: string): boolean {
  if (!NAME_PARTICIPLE.test(cueText)) return false;
  if (!/^[\s-]+\p{Lu}/u.test(sentence.slice(at + cueText.length))) return false;
  // The word before, or the citation of the list item before ("MNIST [19], ").
  const before = /(?:(\p{L}[\p{L}\p{N}]*),?|[)\]],)[\s-]+$/u.exec(sentence.slice(0, at));
  if (before === null || NOT_BEFORE_A_NAME.has((before[1] ?? "").toLowerCase())) return false;
  return !isTitleCase(sentence);
}

/** Every numeric marker of a sentence ("[3, 7-9]" -> 3, 7, 8, 9). */
export function numericMarkers(sentence: string): number[] {
  const out: number[] = [];
  for (const m of sentence.matchAll(/\[([^\]]{1,80})\]/g)) {
    const items = (m[1] as string).split(/[,;]/);
    if (!items.every((it) => /^\s*\d{1,4}\s*(?:[-–—]\s*\d{1,4}\s*)?$/.test(it))) continue;
    for (const it of items) {
      const r = /^\s*(\d{1,4})\s*[-–—]\s*(\d{1,4})\s*$/.exec(it);
      if (r) {
        const a = Number(r[1]);
        const b = Number(r[2]);
        for (let n = a; n <= b && n - a < 50; n++) out.push(n);
      } else out.push(Number(it.trim()));
    }
  }
  return out;
}

/**
 * Infer the cited paper's reference marker from the contexts:
 *   1. a bibliography line "[n] …" that carries the first author's surname
 *      or most of the title words;
 *   2. otherwise the marker written right after one of the aliases
 *      ("Swin Transformer [28]", "Swin-B [30]");
 *   3. otherwise the majority marker of the single-citation sentences.
 */
export function inferCitedMarker(
  contexts: readonly string[],
  cited: ClassifyPaperLike,
  aliases: readonly string[] = citedAliases(cited),
): number | null {
  const surname = firstAuthorSurname(cited)?.toLowerCase() ?? null;
  const titleWords = str((cited as Record<string, unknown>).title)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 4 && !GENERIC_WORDS.has(w));
  for (const c of contexts) {
    if (!isBibliographyLine(c)) continue;
    const m = /^\s*\[(\d{1,4})\]/.exec(c);
    if (!m) continue;
    const low = foldText(c).toLowerCase();
    const hits = titleWords.filter((w) => low.includes(w)).length;
    if (
      (surname && low.includes(surname)) ||
      (titleWords.length > 0 && hits * 2 >= titleWords.length)
    ) {
      return Number(m[1]);
    }
  }
  const votes = new Map<number, number>();
  const vote = (n: number, w: number) => votes.set(n, (votes.get(n) ?? 0) + w);
  for (const c of contexts) {
    const folded = foldText(c);
    for (const alias of aliases) {
      const re = new RegExp(
        `(?<![\\p{L}\\p{N}])${escapeRe(foldText(alias))}(?:[-\\s]?[\\p{L}\\p{N}]{1,6})?\\s*\\[(\\d{1,4})\\]`,
        "giu",
      );
      for (const m of folded.matchAll(re)) vote(Number(m[1]), 3);
    }
    const ms = numericMarkers(c);
    if (ms.length === 1 && citationTargetCount(c) === 1) vote(ms[0] as number, 1);
  }
  let best: number | null = null;
  let bestVotes = 0;
  for (const [n, v] of votes) {
    if (v > bestVotes) {
      best = n;
      bestVotes = v;
    }
  }
  return best ?? commonMarker(contexts);
}

/**
 * R2-23: the one numeric marker every marker-carrying context shares.
 * S2 attaches a context to the pair because it carries the cited paper's
 * marker, so when no sentence cites it alone or by name, the marker common
 * to all of them is the cited one (V-MoE: "[54] … [39]", "[54, 39, 22]",
 * "inspired by [54] who … [26]" -> 54). Needs two or more such contexts
 * and exactly one shared marker; author-year contexts give nothing.
 */
export function commonMarker(contexts: readonly string[]): number | null {
  let common: number[] | null = null;
  let seen = 0;
  for (const c of contexts) {
    if (typeof c !== "string" || isBibliographyLine(c)) continue;
    const ms = numericMarkers(c);
    if (ms.length === 0) continue;
    seen += 1;
    common = common === null ? [...new Set(ms)] : common.filter((n: number) => ms.includes(n));
  }
  if (common === null || seen < 2 || common.length !== 1) return null;
  return common[0] ?? null;
}

/**
 * R2-23: attribution of a cue to the cited paper. A sentence often names
 * several works, and a cue word is about the work it governs: the cited
 * paper must appear in the cue's own span — from the cue to the end of
 * its clause (next "." / ";") — by name, version-family name or reference
 * marker:
 *   - "Our approach is inspired by [54] who proposed …, with … [26]" and
 *     "As our architecture is adapted from Swin Transformer [28]" are
 *     about the cited paper;
 *   - "in ChebNet and MoNet we used three convolutional layers, …
 *     pooling layers based on the Graclus method [16]" is not about
 *     ChebNet; "prior works [8, 15] that …, we study the frameworks that
 *     are based on Siamese networks, including MoCo [19]" is not about
 *     [15].
 * When the sentence names the cited paper only by its marker and cites
 * several works, the FIRST marker group of the span must carry it.
 * `exempt` patterns put the cited paper before the cue by construction
 * ("GCN [26] … as particular instances of our approach") and always pass;
 * so does a sentence without any recognisable citation (S2 stripped the
 * markers, nothing to attribute).
 */
export function cueTargetsCited(
  sentence: string,
  id: CitedIdentity,
  cues: readonly RegExp[],
  exempt: readonly RegExp[] = [],
  /** "clause" (default): up to the next "." / ";"; "phrase": up to the next
   * "," too — for abstract sentences, where nothing but the name ties the
   * cue to the cited paper ("Unlike the recently-proposed Vision
   * Transformer (ViT) …, we introduce the Pyramid Vision Transformer
   * (PVT)" is about ViT, not about a "PVT …" paper). */
  scope: "clause" | "phrase" = "clause",
  /** #1092: cue matches to pass over (see {@link cueInsideName}). */
  skip?: (sentence: string, at: number, cueText: string) => boolean,
): boolean {
  if (exempt.some((p) => p.test(sentence))) return true;
  // R2-39: a sentence without any citation ("Building upon this, we
  // introduce VRPO", "Based on the setup in Section 4.3, …") ties a cue to
  // the cited paper only through its name inside the cue's span (below).
  // #505: a name inside an appositive bracket (“(a NeRF variant …)”) does
  // not tie the cue to the cited paper.
  const byName = (raw: string) => {
    const span = maskAppositives(raw);
    return id.aliases.some((a) => mentions(span, a)) || namesVersionFamily(span, id);
  };
  // #505: whether the sentence names the cited paper at all gates the
  // unnamed fallbacks below; it keeps the pre-#505 names so that a hidden
  // name never opens a fallback.
  const namedInWords =
    (id.looseAliases ?? id.aliases).some((a) => mentions(sentence, a, true)) ||
    namesVersionFamily(sentence, id, true);
  const multi = citationTargetCount(sentence) > 1;
  for (const p of cues) {
    const re = new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`);
    for (const m of sentence.matchAll(re)) {
      if (skip?.(sentence, m.index ?? 0, m[0])) continue;
      // R2-39: what the cue governs — the first citation (or self
      // reference) in its object, the owner named by "proposed by / introduced
      // in", a third-party subject — decides when it can be read.
      const gov = cueGovernor(sentence, m.index ?? 0, m[0], id);
      if (gov === "cited") return true;
      if (gov !== "none") continue;
      const tail = sentence.slice(m.index ?? 0);
      const stop = tail.search(scope === "phrase" ? /[.;,](?:\s|$)/ : /[.;](?:\s|$)/);
      const span = (stop >= 0 ? tail.slice(0, stop) : tail).slice(0, 300);
      if (byName(span)) return true;
      if (id.marker !== null) {
        if (namedInWords || !multi) {
          if (numericMarkers(span).includes(id.marker)) return true;
        } else {
          const group = /\[[^\]]{1,80}\]/.exec(span);
          if (group && numericMarkers(group[0]).includes(id.marker)) return true;
        }
      } else if (!namedInWords && !multi && citationTargetCount(span) >= 1) {
        // The only work the sentence cites, cited inside the cue's span.
        return true;
      }
    }
  }
  return false;
}

/**
 * R2-39: what a cue governs, read from its own words:
 *  - `cited`: the first citation of the cue's object (from the cue to the
 *    clause end, outside brackets: "," / ";" / ":" / "." or a relative
 *    "which / who / while …") is the cited paper's (name, marker, author-year
 *    group) — or the owner a "proposed by / introduced in / released by"
 *    phrase names is ("the semi-autoregressive denoising strategy
 *    introduced in LLaDA [22]");
 *  - `other`: another work comes first ("We adopt the zero residual-block
 *    initialization [13], which adaLN-zero [35] also follows"), owns the
 *    object ("enhancements of GRPO [16] proposed by DAPO [4]", "models
 *    released by SimpleRLZoo (Zeng et al., 2025)"), is the subject of an
 *    active build verb ("Flow Matching methods [28, 1, 30] extend this
 *    framework"), or the cited paper is only the destination of an
 *    extension ("can readily extend to other policy gradient methods such
 *    as PPO [37]");
 *  - `self`: the object is the citing paper itself — a section / figure /
 *    table / equation / appendix / algorithm reference ("building on the
 *    observations … discussed in Section 3"), or an anaphor without any
 *    citation ("Building upon this", "this line of research");
 *  - `distant`: the object is a long phrase (12 words or more) without any
 *    citation — whatever the clause cites later is not what the cue is
 *    about ("On-Policy RL with Extended Generation Budget Our prior … a
 *    vanilla implementation of GRPO …");
 *  - `none`: the object is short and carries none of these; the caller
 *    falls back to the clause-level test ("builds on the common
 *    hierarchical VLA paradigm, as in Shi et al. (2025)").
 */
export type CueGovernor = "cited" | "other" | "self" | "distant" | "none";

/** Periods of abbreviations ("et al.", "e.g.", "Sec.") blanked so they do
 * not end a clause; same length, so offsets stay valid. */
function maskAbbrev(s: string): string {
  return s.replace(
    /\b(?:et\s+al|e\.g|i\.e|cf|vs|Sec|Secs|Fig|Figs|Tab|Eq|Eqs|Eqn|Alg|Thm|App|resp|approx|No)\./gi,
    (m) => `${m.slice(0, -1)} `,
  );
}

/** The object span of a cue ending at `from`: up to the clause end outside
 * brackets, or a relative / contrastive connective. */
function objectSpanEnd(masked: string, from: number): { end: number; capped: boolean } {
  const max = Math.min(masked.length, from + 220);
  let depth = 0;
  let words = 0;
  for (let i = from; i < max; i++) {
    const ch = masked[i] as string;
    if (ch === "(" || ch === "[") depth += 1;
    else if ((ch === ")" || ch === "]") && depth > 0) depth -= 1;
    else if (depth === 0) {
      if (ch === ";" || ch === ":" || ch === ",") return { end: i, capped: false };
      if (ch === "." && /^(?:\s|$)/.test(masked.slice(i + 1, i + 2))) {
        return { end: i, capped: false };
      }
      // A noun phrase, not the rest of the sentence: at most 12 words
      // outside brackets ("… with Extended Generation Budget Our prior …
      // indicated that a vanilla implementation of GRPO …" is not about GRPO).
      if (/\s/.test(ch) && i > from && /\S/.test(masked[i - 1] as string)) {
        words += 1;
        if (words >= 12) return { end: i, capped: true };
      }
      if (
        /\s/.test(ch) &&
        /^\s(?:which|who|whose|where|while|whereas|because|since|but|although|though)\b/i.test(
          masked.slice(i, i + 12),
        )
      )
        return { end: i, capped: false };
    }
  }
  return { end: max, capped: max < masked.length };
}

const SELF_REF_RE =
  /(?:\b(?:[Ss]ections?|[Ss]ecs?|[Ff]ig(?:ure)?s?|[Tt]ab(?:le)?s?|[Ee]q(?:uation)?s?|[Ee]qn|[Aa]ppendi(?:x|ces)|[Aa]pp|[Aa]lg(?:orithm)?s?|[Tt]heorems?|[Tt]hm|[Ll]emmas?|[Pp]ropositions?|[Dd]efinitions?)\b|§)\s*[(~]?\s*(?:\d|[A-Z](?:\.\d|\b))/;
const ANAPHOR_RE = /^\s*(?:the\s+former|the\s+latter|this|these|those|that)\b/i;
const OWNER_RE =
  /\b(?:proposed|introduced|developed|presented|released|described|suggested|designed|devised|open-?sourced|provided|trained)\s+(?:by|in|from)\s/gi;
const DESTINATION_CUE_RE = /\b(?:extend\w*|extension|generali[sz]\w*)\b/i;
const ACTIVE_BUILD_RE =
  /\b(?:extend|extends|extended|build|builds|built|generali[sz]e|generali[sz]es|generali[sz]ed|modif(?:y|ies|ied)|improves?|improved|adapts?|adapted|subsumes?|subsumed)\b/i;
const FIRST_PERSON_RE = /(?<![\w-])(?:we|our|ours|us)(?![\w-])/i;
/** R2-40: noun cues (“a variant of X”) and the apposition right before
 * them: “<work> (<citation>), a [few words] ” (group 1 = the citation). */
const VARIANT_NOUN_RE =
  /^(?:variant|version|adaptation|modification|instantiation|extension)\s+of\b/i;
/** #505: the citing paper's own model / method as a cue's object. */
const OWN_OBJECT_RE =
  /^\s*(?:the\s+)?our\s+(?:own\s+)?(?:[\w-]+\s+){0,2}?(?:models?|methods?|approach(?:es)?|frameworks?|networks?|architectures?|systems?|pipelines?|algorithms?)\b/i;
const APPOSITION_HEAD_RE = /([[(][^\][()]{1,160}[\])])\s*,\s*(?:a|an)\s+(?:[\w-]+\s+){0,3}$/;
const YEAR_RE = /\b(?:1[89]|20)\d{2}[a-z]?\b/;
const ENUMERATION_RE =
  /\b(?:such\s+as|e\.?g\b|including|like|for\s+(?:example|instance)|namely)\b/i;

interface GovEvent {
  at: number;
  kind: CueGovernor;
  /** The "to" of "extend … to X": what follows is a destination. */
  destination?: boolean;
}

interface CiteUnit {
  at: number;
  cited: boolean | null;
}

/** #505: blank out appositive brackets “(a …)” / “(an …)” (offsets kept). */
function maskAppositives(text: string): string {
  if (pre505) return text;
  return text.replace(/\((?:a|an)\s[^()]*\)/gi, (m) => " ".repeat(m.length));
}

/** Citation units of `text` (positions relative to it): numeric bracket
 * groups, author-year groups, "Name et al." mentions, and the cited
 * paper's names. `cited` = whether the unit is the cited paper's (`null` =
 * cannot tell). */
function citationUnits(
  text: string,
  sentence: string,
  id: CitedIdentity,
  withNames = true,
): CiteUnit[] {
  const out: CiteUnit[] = [];
  const surnameRe =
    id.surname && id.surname.length >= 2
      ? new RegExp(`(?<![\\p{L}])${escapeRe(id.surname)}(?![\\p{L}])`, "iu")
      : null;
  const single = citationTargetCount(sentence) === 1;
  for (const m of text.matchAll(/[[(]([^\][()]{1,160})[\])]/g)) {
    const inner = m[1] as string;
    const nums = numericMarkers(`[${inner}]`);
    if (nums.length > 0) {
      out.push({
        at: m.index ?? 0,
        cited: id.marker !== null ? nums.includes(id.marker) : single ? true : null,
      });
    } else if (YEAR_RE.test(inner) && /\p{Lu}[\p{L}'’-]+/u.test(inner)) {
      out.push({
        at: m.index ?? 0,
        cited: surnameRe !== null ? surnameRe.test(inner) : single ? true : null,
      });
    }
  }
  for (const m of text.matchAll(/(?<![\p{L}])(\p{Lu}[\p{L}'’-]+)\s+et\s+al\b/gu)) {
    out.push({
      at: m.index ?? 0,
      cited: surnameRe !== null ? surnameRe.test(m[1] as string) : null,
    });
  }
  // #505: names inside an appositive bracket (“mip-NeRF (a NeRF variant
  // …)”) describe the work before it; they are not what a cue governs.
  const named = withNames ? maskAppositives(text) : text;
  const before = pre505 ? "\\p{L}\\p{N}" : "\\p{L}\\p{N}-";
  for (const a of withNames ? id.aliases : []) {
    if (/ et al$/.test(a)) continue;
    const re = new RegExp(`(?<![${before}])${escapeRe(foldText(a))}(?![\\p{L}])`, "iu");
    const m = re.exec(named);
    if (m) out.push({ at: m.index, cited: true });
  }
  return out.sort((x, y) => x.at - y.at);
}

export function cueGovernor(
  sentence: string,
  cueAt: number,
  cueText: string,
  id: CitedIdentity,
): CueGovernor {
  const folded = foldText(sentence);
  // Offsets come from `sentence`; fold only when that keeps them valid.
  const text = folded.length === sentence.length ? folded : sentence;
  const masked = maskAbbrev(text);
  const at = Math.min(cueAt, text.length);
  const from = at + cueText.length;
  // A cue that carries the cited paper itself ("Following [39], we …",
  // "Following ImageReward [32], we …") governs it.
  if (citationUnits(text.slice(at, from), sentence, id).some((u) => u.cited === true)) {
    return "cited";
  }
  // Third-party subject of an active build verb: the clause before the cue
  // cites a work and has no first-person word.
  const verb = ACTIVE_BUILD_RE.exec(cueText);
  const head = masked.slice(0, at);
  const clauseStart = Math.max(
    head.lastIndexOf(". "),
    head.lastIndexOf(";"),
    head.lastIndexOf(":"),
  );
  if (verb !== null && !/^(?:building|extending|built|extended)\b/i.test(cueText.trim())) {
    const subject = head.slice(clauseStart + 1);
    if (
      !FIRST_PERSON_RE.test(subject) &&
      !FIRST_PERSON_RE.test(cueText) &&
      citationUnits(subject, sentence, id, false).length > 0
    ) {
      return "other";
    }
    // R2-40: a relative clause about other works (“Point3R [95] and
    // StreamVGGT [106], which extend CUT3R and VGGT [87]”): the antecedent
    // after the last first-person word cites only other works.
    if (/\b(?:which|who|that)\s+(?:also\s+|further\s+)?$/i.test(head)) {
      const fps = [...head.matchAll(new RegExp(FIRST_PERSON_RE.source, "gi"))];
      const last = fps.length > 0 ? (fps[fps.length - 1]?.index ?? 0) : clauseStart + 1;
      const units = citationUnits(head.slice(Math.max(last, clauseStart + 1)), sentence, id, false);
      if (units.length > 0 && units.every((u) => u.cited === false)) return "other";
    }
  }
  // R2-40: a passive participle that describes another work (“GenEx [33],
  // a panoramic video generation model built upon stable video diffusion
  // [5]”): the clause before it cites only other works, no first person.
  if (/^(?:built|extended|derived|adapted)\b/i.test(cueText.trim())) {
    const before = head.slice(clauseStart + 1);
    const units = citationUnits(before, sentence, id, false);
    if (
      !FIRST_PERSON_RE.test(before) &&
      units.length > 0 &&
      units.every((u) => u.cited === false)
    ) {
      return "other";
    }
  }
  // R2-40: a variant named in an apposition belongs to the work before it
  // (“We use LightningDiT (Yao et al., 2025), a variant of DiT (Peebles &
  // Xie, 2023), as our model backbone” is about LightningDiT).
  if (VARIANT_NOUN_RE.test(cueText)) {
    const app = APPOSITION_HEAD_RE.exec(text.slice(0, at));
    if (app !== null) {
      const own = citationUnits(app[1] as string, sentence, id);
      if (own.length > 0 && own.every((u) => u.cited === false)) return "other";
    }
  }
  const { end, capped } = objectSpanEnd(masked, from);
  const object = text.slice(from, end);
  // #505: “a variant of our own model in which we use … NeRF-W [6, 27]” is
  // a variant of the citing paper's model, not of the cited paper.
  if (!pre505 && VARIANT_NOUN_RE.test(cueText) && OWN_OBJECT_RE.test(object)) return "self";
  const units = citationUnits(object, sentence, id);
  // The owner a "proposed by / introduced in" phrase names owns the object.
  for (const m of masked.slice(from, end).matchAll(OWNER_RE)) {
    const after = (m.index ?? 0) + m[0].length;
    const owner = units.find((u) => u.at >= after - 1 && u.at <= after + 60);
    if (owner && owner.cited !== null) return owner.cited ? "cited" : "other";
  }
  const events: GovEvent[] = units
    .filter((u) => u.cited !== null)
    .map((u) => ({ at: u.at, kind: u.cited ? "cited" : "other" }));
  const self = SELF_REF_RE.exec(masked.slice(from, end));
  if (self) events.push({ at: self.index, kind: "self" });
  if (units.length === 0 && ANAPHOR_RE.test(object)) events.push({ at: 0, kind: "self" });
  if (DESTINATION_CUE_RE.test(cueText)) {
    const to = /\bto\s/i.exec(object);
    if (to) events.push({ at: to.index, kind: "other", destination: true });
    // R2-40: “We extend the patch-level pathway with MM-DiT blocks [9]” —
    // what follows “with / using / via” is the instrument; the extended
    // thing is the citing paper's own, unless the cited paper came first
    // (“We extend visual instruction tuning (Liu et al., 2023) with …”).
    const by = /\b(?:with|using|via)\s/i.exec(object);
    if (by) events.push({ at: by.index, kind: "other", destination: true });
  }
  if (events.length === 0) return capped ? "distant" : "none";
  events.sort((x, y) => x.at - y.at);
  const first = events[0] as GovEvent;
  // An enumeration ("unlike … mechanisms such as Sinkhorn [20], Reformer [18]
  // and Routing Transformer [19]") puts every listed work under the cue:
  // the clause-level test decides.
  const list = ENUMERATION_RE.exec(object);
  if (list !== null && list.index <= first.at && first.kind === "other" && !first.destination) {
    return "none";
  }
  return first.kind;
}

/**
 * R2-38: whether `span` (a part of `sentence`, e.g. the few words after a
 * cue) refers to the cited paper: by name, by its inferred reference
 * marker, or — in a sentence citing one work only — by any citation.
 */
export function spanMentionsCited(span: string, sentence: string, id: CitedIdentity): boolean {
  if (id.aliases.some((a) => mentions(span, a)) || namesVersionFamily(span, id)) return true;
  if (id.marker !== null) return numericMarkers(span).includes(id.marker);
  return citationTargetCount(sentence) === 1 && citationTargetCount(span) >= 1;
}

/** #1123: “<cue> [the original] DenseNets, we …”: the whole object of the
 * contrast cue is one or more names without a citation, and a first-person
 * main clause follows (group 1 = the names, group 2 = the main clause). */
const NAMED_PARTY_RE =
  /^\s+(?:(?:the|a|an)\s+)?(?:(?:original|standard|vanilla|classic|classical|conventional|plain|traditional|typical|basic)\s+)?(\p{L}[\p{L}\p{N}-]*(?:\s+(?:and|or)\s+\p{L}[\p{L}\p{N}-]*)*),\s+((?:we|our)\b.*)$/isu;
/** #1123: what follows is the source of a reason or of the choice made. */
const REASON_RE =
  /\b(?:because|since|as\s+(?:(?:also|previously)\s+)?(?:shown|suggested|recommended|reported|observed|noted|argued|found|demonstrated|discussed)\s+(?:in|by))\b/i;
/** #1123: name parts too common to tell two works apart. */
const COMMON_NAME_PART = /^(?:nets?|networks?|formers?|models?)$/;

/**
 * #1123: whether `name` could be a name of the paper titled `title`: a part of
 * it begins a title word (“DenseNet” / “Densely Connected …”, “ResNet” /
 * “… Residual …”), or, for an acronym, its letters appear in order in the
 * title from a word start (“CARN” / “… Cascading Residual Network”). Errs on
 * the side of yes; an unknown title is always yes.
 */
function mayNamePaper(name: string, title: string | null | undefined): boolean {
  if (!title) return true;
  const words = title.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const parts = (name.match(/\p{Lu}?\p{Ll}{2,}/gu) ?? [])
    .map((x) => x.toLowerCase())
    .filter((x) => x.length >= 3 && !COMMON_NAME_PART.test(x));
  if (parts.some((x) => words.some((w) => w.startsWith(x)))) return true;
  if (parts.length > 0) return false;
  const letters = [...name.replace(/s$/, "").toLowerCase()].filter((c) => /\p{L}/u.test(c));
  return words.some((_, i) => {
    const text = words.slice(i).join(" ");
    let from = 0;
    return letters.every((c, k) => {
      const at = text.indexOf(c, from);
      from = at + 1;
      return at >= 0 && (k > 0 || at === 0);
    });
  });
}

/** #1123: a comparison before a name: it is somebody else's (“outperforms
 * DenseNet”, “compared with densely connected networks (DenseNet)”). */
const COMPARED_WITH =
  "than|outperform\\w*|surpass\\w*|beat\\w*|exceed\\w*|compar\\w*|unlike|contrast|versus|vs|like|such\\s+as|including|over|against|baselines?";
const COMPARED_WITH_RE = new RegExp(`\\b(?:${COMPARED_WITH})\\b`, "i");
/** #1123: between “we propose” and a name, also what makes the name a part of
 * something else (“a simplification of DenseNet”). */
const NOT_INTRODUCED_RE = new RegExp(
  `\\b(?:${COMPARED_WITH}|of|to|from|on|with|by|in|for|which|that|where|while|and)\\b`,
  "i",
);
/** #1123: words that introduce a paper's own name (“we propose …”, “called …”). */
const INTRODUCES_NAME =
  /\b(?:propos(?:e|es|ed|ing)|present(?:s|ed|ing)?|introduc(?:e|es|ed|ing)|develop(?:s|ed|ing)?|describe[sd]?|call(?:s|ed)?|named?|names|dub(?:s|bed)?|term(?:s|ed)?|denoted?|referred\s+to\s+as|our)\b/gi;
/** #1123: “we show that X …”, “the resulting model, X, …”. */
const SHOWN_AS_OWN =
  /\b(?:we\s+(?:also\s+)?(?:show|demonstrate|find)\s+that|resulting\s+[\w-]+,)\s+(?:the\s+)?["“]?$/i;
/** #1123: a sentence about a well-known work, not about the paper's own. */
const WELL_KNOWN =
  /^\s+(?:(?:is|are)\s+(?:(?:a|an|the|one|among)\s+)?(?:of\s+)?(?:the\s+)?(?:most\s+)?(?:popular|common\w*|widely|standard|well[\s-]known|famous|state|dominant|successful)|ha(?:s|ve)\s+(?:been|become|shown|achieved|attracted|emerged))\b/i;
/** #1123: the abstract introduces a name (“we propose LinMT”, “called LinMT”).
 * When it is the one asked about, that place already counts as its own. */
const INTRODUCED_NAME =
  /\b(?:propose|present|introduce|develop|called|named|dubbed|termed)\s+(?:the\s+)?["“]?\p{Lu}[\w-]*\p{Lu}/u;
/** #1123: what follows a name that opens a list of names: “ByteNet, LSTM and
 * GRU are outperformed”. Not “ByteNet, a fast and causal network, …”. */
const LISTED_NAME =
  "(?:the\\s+)?(?=[\\p{L}\\p{N}-]*\\p{Lu})[\\p{L}\\p{N}-]+(?:\\s+[\\p{L}\\p{N}-]+)?";
const OPENS_LIST = new RegExp(
  `^[”"]?(?:,\\s+${LISTED_NAME})*,\\s+(?:${LISTED_NAME}\\s+)?(?:and|or)\\s+${LISTED_NAME}`,
  "u",
);
/** #1123: how far around a name its sentence is read. Abstracts can repeat a
 * name many times: an open window would cost their length squared. */
const NAME_WINDOW = 400;

/**
 * #1123: whether `abstract` uses `name` as the paper's own: introduced (“we
 * propose X”, “a model called X”, “we show that X …”), defined (“a deep
 * network (X)”), or the subject of a sentence (“The X is a …”, “X's decoder
 * …”, “On characters, X achieves …”). A name that only comes up as a work to
 * compare with (“it outperforms X”) is not, nor is a well-known one (“X is a
 * popular network”) when the abstract introduces another name.
 */
function ownNameIn(name: string, abstract: string): boolean {
  const text = maskAbbrev(foldText(abstract));
  const low = foldText(name).toLowerCase();
  const otherOwn = INTRODUCED_NAME.test(text);
  const re = new RegExp(`(?<![\\p{L}\\p{N}-])${escapeRe(low)}(?![\\p{L}\\p{N}])`, "giu");
  return [...text.matchAll(re)].some((m) => {
    const from = Math.max(0, m.index - NAME_WINDOW);
    const head = text.slice(from, m.index);
    const starts = [". ", "; ", ": ", "! ", "? "].map((c) => head.lastIndexOf(c));
    const before = head.slice(Math.max(...starts) + 1);
    const end = m.index + m[0].length;
    const after = text.slice(end, end + NAME_WINDOW);
    // The start of the sentence, or a short lead (“On characters, X …”; not
    // “Compared with our model, X …”).
    const lead = /^\s*([^,]{1,60},\s+)?(?:(?:the|our|this)\s+)?["“]?$/i.exec(before);
    // “In experiments, X, LSTM and GRU are outperformed …”: a list of works,
    // unless the list is what the paper introduces.
    const listed =
      OPENS_LIST.test(after) &&
      !/^[^.;]*\b(?:are|were)\s+(?:introduced|proposed|presented)\b/i.test(after);
    if (!listed && lead !== null && /^["”]?(?:[,:]|['’]s\b|\s+\p{Ll})/u.test(after)) {
      return !/\bour\b/i.test(lead[1] ?? "") && !(otherOwn && WELL_KNOWN.test(after));
    }
    if (!listed && SHOWN_AS_OWN.test(before)) return true;
    const intro = [...before.matchAll(INTRODUCES_NAME)].pop();
    if (intro !== undefined) {
      const gap = before.slice(intro.index + intro[0].length);
      if (!NOT_INTRODUCED_RE.test(gap)) return true;
      // “we present a network for translation, the ByteNet”.
      if (/,\s+(?:the\s+)?["“]?$/i.test(gap) && !COMPARED_WITH_RE.test(gap)) return true;
    }
    return (
      /\p{L}\s*\(["“]?$/u.test(before) && /^["”]?\)/.test(after) && !COMPARED_WITH_RE.test(before)
    );
  });
}

/**
 * #1123: the contrast cue at `at` is about another, named work, and the cited
 * paper is only cited in the main clause: “Unlike the original DenseNets, we
 * avoid … batch norm, … because they remove the range flexibility of the
 * features [30]” contrasts with DenseNet; [30] (EDSR) is the source of the
 * reason. True only when the text shows that the citation is not the named
 * work's: it follows a reason (“because … [30]”), or the cited paper is
 * mentioned there under its own name (“…, we drop it as EDSR [30] does”). A
 * bare marker in the main clause (“Unlike X, we use Y [30]”) can still be
 * X's own and stays a contrast, and so does everything when the name may be
 * the cited paper's: by its title, or because its abstract uses the name as
 * its own ({@link ownNameIn}; “Neural Machine Translation in Linear Time”:
 * “The ByteNet is …”), not as a work it compares with.
 */
export function contrastNamesOtherWork(
  sentence: string,
  at: number,
  cueText: string,
  id: CitedIdentity,
): boolean {
  if (!/^(?:unlike|in\s+contrast|as\s+opposed|differ)/i.test(cueText)) return false;
  const m = NAMED_PARTY_RE.exec(foldText(sentence.slice(at + cueText.length)));
  if (m === null) return false;
  const object = m[1] as string;
  if (spanMentionsCited(object, sentence, id)) return false;
  const parties = object.split(/\s+(?:and|or)\s+/i);
  if (parties.some((n) => normaliseName(n) === null || mayNamePaper(n, id.title))) return false;
  const rest = m[2] as string;
  const stop = maskAbbrev(rest).search(/[.;](?:\s|$)/);
  const main = stop >= 0 ? rest.slice(0, stop) : rest;
  // The named work comes up again: the citation may be its own.
  if (parties.some((n) => mentions(main, n, true) || mentions(main, n.replace(/s$/, ""), true))) {
    return false;
  }
  if (id.aliases.some((a) => !/ (?:et al$|and |& )/.test(a) && mentions(main, a))) return true;
  // The abstract uses the name as its own: [N] may be the named work's paper.
  const forms = parties.map((n) => n.replace(/s$/, "")).flatMap((n) => [n, `${n}s`]);
  if (forms.some((n) => ownNameIn(n, id.abstract ?? ""))) return false;
  const reason = REASON_RE.exec(main);
  return reason !== null && spanMentionsCited(main.slice(reason.index), sentence, id);
}

/**
 * R2-23: names under which the CITING paper refers to itself — its title
 * stem ("Swin Transformer", "ViViT", "SwinIR"). A sentence whose subject is
 * the citing method's own name is first-person in effect ("These merits
 * make Swin Transformer suitable …, in contrast to previous Transformer
 * based architectures [19]"). Stems that are also a name of the cited
 * paper, or generic words, are dropped.
 */
export function citingSelfNames(
  citingTitle: string | null | undefined,
  cited: CitedIdentity,
): string[] {
  const stem = titleStem(str(citingTitle));
  if (stem === null) return [];
  const low = stem.toLowerCase();
  if (low.length < 3 || GENERIC_WORDS.has(low) || GENERIC_NAMES.has(low)) return [];
  if ((cited.looseAliases ?? cited.aliases).includes(low)) return [];
  return [low];
}

/** Whether `sentence` mentions one of `names` (word-bounded, case-insensitive). */
export function mentionsAny(sentence: string, names: readonly string[]): boolean {
  // #505: the hyphen rule is about the cited paper's names; the citing
  // paper's own name still counts after a hyphen (“Full-DFNet”).
  return names.some((n) => mentions(sentence, n, true));
}

/**
 * R2-23: the citing paper calls its model a modified / extended version of
 * the cited one by name: "ViT-BN is our modified ViT that has BatchNorm"
 * (MoCo v3 <- ViT). The cited paper's name must follow directly.
 */
export function ownVariantOf(sentence: string, id: CitedIdentity): boolean {
  const text = foldText(sentence);
  return id.aliases.some((a) =>
    new RegExp(
      `\\bour\\s+(?:own\\s+)?(?:modified|extended|adapted|customi[sz]ed)\\s+(?:version\\s+of\\s+(?:the\\s+)?)?${escapeRe(foldText(a))}(?![\\p{L}])`,
      "iu",
    ).test(text),
  );
}

/** #1123: the abstract the generator holds for a paper (paper dict or graph
 * node), else its TL;DR, else `null`. */
function abstractOf(paper: ClassifyPaperLike): string | null {
  const p = paper as Record<string, unknown>;
  return str(p.abstract) || str(p.short_abstract) || str(p.tldr) || null;
}

/** Identity of the cited paper for one pair's contexts. */
export function citedIdentity(
  cited: ClassifyPaperLike | null | undefined,
  contexts: readonly string[],
): CitedIdentity {
  if (!cited) return { aliases: [], marker: null };
  const sets = aliasSets(cited);
  const legacy = sets.legacy;
  const aliases = pre505 ? legacy : sets.strict;
  // #505: the marker and the context names are inferred from the pre-#505
  // names, so the narrowed aliases never move the marker to another work.
  const marker = inferCitedMarker(contexts, cited, legacy);
  const found = contextMethodNames(contexts, cited, marker);
  const names = found.filter((n) => !legacy.includes(n));
  const surname = firstAuthorSurname(cited)?.toLowerCase() ?? null;
  return {
    aliases: [...aliases, ...names],
    marker,
    surname,
    looseAliases: [...legacy, ...names],
    otherNames: otherWorkNames(contexts, cited, [...legacy, ...names], marker),
    title: foldText(str((cited as Record<string, unknown>).title)).toLowerCase() || null,
    abstract: abstractOf(cited),
    familyNames: familyNames(contexts, cited, marker).filter((n) => !legacy.includes(n)),
  };
}

/** Surnames of the author-year citations of a sentence ("Bronstein et al.
 * (2017)", "(Kipf and Welling, 2017)", "Atwood & Towsley 2016"). */
function authorYearSurnames(sentence: string): string[] {
  const re =
    /(?<![\p{L}])(\p{Lu}[\p{L}'’-]+)(?:\s+et\s+al\.?|\s*(?:,|and|&)\s*\p{Lu}[\p{L}'’-]+(?:,?\s*(?:and|&)\s*\p{Lu}[\p{L}'’-]+)?)?,?\s*\(?(?:1[89]|20)\d{2}[a-z]?\b/gu;
  return [...foldText(sentence).matchAll(re)].map((m) => (m[1] as string).toLowerCase());
}

/** How `sentence` refers to the cited paper (see {@link SentenceTarget}). */
export function sentenceTarget(sentence: string, id: CitedIdentity): SentenceTarget {
  if (id.aliases.some((a) => mentions(sentence, a))) return "named";
  const markers = numericMarkers(sentence);
  if (id.marker !== null && markers.includes(id.marker)) return "named";
  const count = citationTargetCount(sentence);
  if (id.marker !== null && markers.length > 0 && count === markers.length) return "other";
  // R2-21: the only citation is an author-year one of somebody else
  // ("We refer the reader to … Bronstein et al. (2017); Hamilton et al."
  // attached by S2 to Bianchi et al.'s ARMA paper).
  if (count === 1 && id.surname && markers.length === 0) {
    const cites = authorYearSurnames(sentence);
    if (cites.length > 0 && !cites.includes(id.surname)) return "other";
  }
  if (count === 1) return "single";
  if (count === 0) return "unmarked";
  if (count === 2) return "pair";
  return "multi";
}

/** R2-22: the sentence names the cited paper in words (title stem, acronym,
 * author, method name), not only through a reference marker. */
export function namesCitedPaper(sentence: string | null, id: CitedIdentity): boolean {
  return sentence !== null && id.aliases.some((a) => mentions(sentence, a));
}

/** The version family's name ("We follow the FlashAttention algorithms …
 * [2, 3, 4]" for FlashAttention-2 = [2]) singles the family out. */
function namesVersionFamily(sentence: string, id: CitedIdentity, loose = false): boolean {
  const aliases = loose ? (id.looseAliases ?? id.aliases) : id.aliases;
  const family = aliases
    .map((a) => a.replace(/[-\s]?(v\d+|\d+|\+\+)$/i, ""))
    .filter((f, i) => f.length >= 4 && f !== aliases[i]);
  return family.some((f) => mentions(sentence, f, loose));
}

/**
 * R2-22: the sentence identifies the cited paper ONLY through its reference
 * marker, and every marker group carrying it cites other works too ("prior
 * works [8, 15] that …, we study frameworks based on Siamese networks").
 * Such a sentence lumps the cited paper with others, so a build cue in it
 * cannot be attributed to the cited paper alone.
 */
export function namedOnlyInMarkerGroup(sentence: string, id: CitedIdentity): boolean {
  if (id.marker === null) return false;
  if (id.aliases.some((a) => mentions(sentence, a))) return false;
  if (namesVersionFamily(sentence, id)) return false;
  let carrying = 0;
  for (const m of sentence.matchAll(/\[([^\]]{1,80})\]/g)) {
    const ms = numericMarkers(m[0]);
    if (!ms.includes(id.marker)) continue;
    carrying += 1;
    if (ms.length === 1) return false;
  }
  return carrying > 0;
}

/**
 * #586: the cited paper is named only through an author-year group of two or
 * more works — “(Raffel et al., 2020; Lester et al., 2021)”, “(Zhao et al.,
 * 2021; Perez et al., 2021; Lu et al., 2021)” — and not in words anywhere else
 * in the sentence. A cue in such a sentence (“a variant of the T5 model
 * (Raffel; Lester)”, “unlike direct models … (Zhao; Perez; Lu)”) is about one
 * of the grouped works or about the group's finding; which one is not
 * knowable, so it must not become a strong relation of the cited paper.
 * The author-year twin of {@link namedOnlyInMarkerGroup}.
 */
export function namedOnlyInAuthorYearGroup(sentence: string, id: CitedIdentity): boolean {
  const surname = id.surname;
  if (!surname) return false;
  const word = new RegExp(`\\b${surname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  let inGroup = false;
  let stripped = sentence;
  for (const m of sentence.matchAll(/\(([^()]{1,300})\)/g)) {
    const items = (m[1] ?? "").split(";").filter((it) => /\b(?:19|20)\d{2}[a-z]?\b/.test(it));
    if (items.length < 2) continue;
    if (items.some((it) => word.test(it))) {
      inGroup = true;
      stripped = stripped.replace(m[0], " ");
    }
  }
  if (!inGroup) return false;
  if (id.aliases.some((a) => mentions(stripped, a))) return false;
  return !word.test(stripped);
}

/** The sentence points at the cited paper unambiguously. */
export function isStrongTarget(t: SentenceTarget): boolean {
  return t === "named" || t === "single";
}

/** A cue in the sentence may be attributed to the cited paper: strong
 * targets, sentences whose markers S2 stripped, and two-work sentences.
 * Sentences citing three or more works without naming the cited one, or
 * citing only other works, are background at most. */
export function isCueTarget(t: SentenceTarget): boolean {
  return t === "named" || t === "single" || t === "unmarked" || t === "pair";
}

/** Rank of a sentence as a quote: named by name > single citation >
 * named only by its marker in a multi-citation list > unmarked; others are
 * never quoted (they do not identify the cited paper). Among sentences
 * that name it, a sentence whose subject is the cited paper and fewer
 * cited works rank higher ("Swin Transformer layer (STL) [56] is based on
 * …" over "A concurrent work [82] proposed … based on the Swin
 * Transformer [56]"). */
function quoteRank(sentence: string, id: CitedIdentity): number {
  const t = sentenceTarget(sentence, id);
  const count = citationTargetCount(sentence);
  switch (t) {
    case "named": {
      const byName = id.aliases.some((a) => mentions(sentence, a));
      if (!byName) return count <= 1 ? 3 : 1.5;
      // The cited paper as the sentence's subject (named near the start)
      // beats a mention after another work ("A concurrent work [82] …").
      const head = sentence.slice(0, 30);
      const subject = id.aliases.some((a) => mentions(head, a)) ? 0.5 : 0;
      return 4 + subject + 1 / (1 + count);
    }
    case "single":
      return 3;
    case "unmarked":
      return 1;
    default:
      return 0;
  }
}

/** The best quotable sentence about the cited paper, or `null` when no
 * usable context identifies it. */
export function pickQuote(contexts: readonly string[], id: CitedIdentity): string | null {
  let best: string | null = null;
  let bestRank = 0;
  for (const c of contexts) {
    if (!isUsableContext(c)) continue;
    const rank = quoteRank(c, id);
    if (rank > bestRank) {
      best = c.replace(/\s+/g, " ").trim();
      bestRank = rank;
    }
  }
  return best;
}

/** Whether `sentence` may be shown as the quote for the cited paper. */
export function isQuotable(sentence: string | null, id: CitedIdentity): boolean {
  return sentence !== null && isUsableContext(sentence) && quoteRank(sentence, id) > 0;
}

// ---------------------------------------------------------------- short names

const SHORT_NAME_MAX = 32;

/** Short display name of a paper for Japanese rationales: the title stem
 * before the colon ("Swin Transformer"), else the title cut to
 * {@link SHORT_NAME_MAX} characters. Corner brackets are stripped. */
export function shortPaperName(paper: ClassifyPaperLike | null | undefined): string {
  const title = str(paper ? (paper as Record<string, unknown>).title : "")
    .replaceAll("「", "")
    .replaceAll("」", "");
  if (!title) return "引用元の論文";
  const stem = titleStem(title);
  const base = stem && Array.from(stem).length <= 40 ? stem : title;
  const cps = Array.from(base);
  return cps.length > SHORT_NAME_MAX ? `${cps.slice(0, SHORT_NAME_MAX - 1).join("")}…` : base;
}

/**
 * Replace the bare paper letters an LLM rationale uses ("B は A を置き換える",
 * "論文 A", "B (FlashAttention-2)") with the papers' short names, so a
 * reader sees which two papers are meant (UX P1-4). `a` = cited/older,
 * `b` = citing/newer.
 */
export function titleizeRationale(
  rationale: string,
  a: ClassifyPaperLike | null | undefined,
  b: ClassifyPaperLike | null | undefined,
): string {
  const names: Record<string, string> = { A: shortPaperName(a), B: shortPaperName(b) };
  // "論文 A", or a bare A/B not glued to another Latin letter/digit/hyphen.
  // R2-22: Japanese text may touch the letter ("Bは", "のAを"): kana/kanji
  // are letters (\p{L}) but do not make A/B part of a word, so only Latin
  // letters, digits, "_" and "-" count as glue.
  const glue = "[\\p{Script=Latin}\\p{N}_-]";
  const letter = `(?:論文\\s*([AB])|(?<!${glue})([AB]))`;
  // Not followed by another Latin letter/digit, nor by a space and an
  // English word ("A ConvNet for the 2020s" is a title, not paper A).
  const tail = `(?!${glue})(?!\\s+[A-Za-z])`;
  let out = rationale.replace(
    new RegExp(`${letter}\\s*[(（]([^)）]{1,40})[)）]`, "gu"),
    (_m, _l1: string, _l2: string, inner: string) => `「${inner.trim()}」`,
  );
  out = out.replace(
    new RegExp(`${letter}${tail}`, "gu"),
    (_m, l1: string | undefined, l2: string | undefined) => `「${names[(l1 ?? l2) as string]}」`,
  );
  return out;
}
