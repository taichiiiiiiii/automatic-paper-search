/**
 * Display tiers of the citation functions (design 41 R2-78 / R2-78b, #673).
 *
 * One table, read by BOTH sides:
 *  - the pipeline (`citationDetailFor`) does not WRITE a function whose
 *    measured precision is too low (`writeCitationFunction` = false): the
 *    lineage files are public data, read by the CSV export and by others,
 *    and a label there reads as a claim whether or not our UI draws it;
 *  - the web UI shows a written function only as its tier says
 *    (`show` = plain, `hedged` = dashed + 「推定」, `hide` = the plain
 *    「引用」 it shows today).
 *
 * The numbers come from the hand-judged gold set
 * (`apps/pipeline/test/lineage/theme/fixtures/citation-function-gold-v1.json`,
 * 201 edges; `citationFunctionGold.test.ts` pins them). Change a tier by
 * re-measuring and editing the numbers, never by hand-picking the tier: the
 * test recomputes every measured tier from its numbers with `tierForPrecision`.
 *
 * `write` and the display `tier` are separate decisions:
 *  - `write` follows the MEASURED tier (`tierForPrecision`): a function
 *    measured unreliable is not written; everything else is.
 *  - `tier` is what the UI draws. It equals the measured tier unless
 *    `displayOverride` lowers it, with the reason written next to it (e.g. a
 *    fresh, unseen sample came in lower than the in-sample estimate). An
 *    override may only LOWER the tier (show > hedged > hide), never raise it,
 *    and it never changes `write`: a non-claim like `mentions` stays in the
 *    data, the UI simply keeps drawing the plain 「引用」.
 */

import type { CitationFunction } from "./index.js";

export type CitationFunctionTier = "show" | "hedged" | "hide";

/** Precision at or above which a function is shown plainly. */
export const SHOW_AT = 0.85;
/** Precision at or above which a function is shown hedged; below it the
 * function is hidden AND not written (`write: false`). */
export const HEDGE_AT = 0.65;
/** Rules tuned on the same sample read optimistic: an estimate within this
 * margin above a threshold takes the lower tier until a fresh sample is judged. */
export const IN_SAMPLE_MARGIN = 0.05;
/** Fewer judged edges than this cannot carry a label. */
export const MIN_JUDGED = 10;

export interface CitationFunctionMeasure {
  /** Correct / judged on the published labels (R2-78, before R2-78b). */
  published: { correct: number; n: number };
  /** Correct / kept after the R2-78b sentence checks, on the edges whose
   * one-sentence replay reproduces the published function; `null` = not measured. */
  replayed: { correct: number; n: number } | null;
  /** Correct / kept after the R2-78b checks on every judged edge (the check
   * run on the published quote; covers the edges the replay cannot rebuild). */
  full: { correct: number; n: number } | null;
  /** The rules of this function were changed while looking at this sample. */
  tunedInSample: boolean;
}

/** Why the UI draws a function lower than its measured tier. */
export interface CitationFunctionDisplayOverride {
  tier: CitationFunctionTier;
  reason: string;
}

export interface CitationFunctionTierEntry extends CitationFunctionMeasure {
  /** Correct / judged on a FRESH sample the rules were not tuned on (one
   * judge, R2-78b follow-up); `null` = not judged yet. Recorded, not fed into
   * `tierForPrecision` (the samples are small); it is what an override cites. */
  fresh: { correct: number; n: number } | null;
  /** The tier the UI draws: `displayOverride?.tier ?? tierForPrecision(this)`. */
  tier: CitationFunctionTier;
  /** A documented lowering of the display tier; `null` = the measured tier. */
  displayOverride: CitationFunctionDisplayOverride | null;
  /** Whether the pipeline writes the function into the public data
   * (`tierForPrecision(this) !== "hide"`, or nothing to measure). */
  write: boolean;
  note: string;
}

/** Display order of the tiers, strongest first (an override may only move right). */
export const CITATION_FUNCTION_TIER_ORDER: readonly CitationFunctionTier[] = [
  "show",
  "hedged",
  "hide",
];

/** Date of the measurement the table rests on. */
export const CITATION_FUNCTION_TIERS_AS_OF = "2026-12-06";

/** The tier a measurement earns (the decision rule of design 41 R2-78b). */
export function tierForPrecision(m: CitationFunctionMeasure): CitationFunctionTier {
  const est = estimatedPrecision(m);
  if (est === null) return "hide";
  const margin = m.tunedInSample ? IN_SAMPLE_MARGIN : 0;
  if (est >= SHOW_AT + margin) return "show";
  if (est >= HEDGE_AT + margin) return "hedged";
  return "hide";
}

/** The conservative estimate: the lower of the replayed and full-set
 * precision after the checks (the published one when neither exists);
 * `null` when fewer than `MIN_JUDGED` edges carry the label. */
export function estimatedPrecision(m: CitationFunctionMeasure): number | null {
  const parts = [m.replayed, m.full].filter((p): p is { correct: number; n: number } => !!p);
  const use = parts.length > 0 ? parts : [m.published];
  if (use.some((p) => p.n < MIN_JUDGED)) return null;
  return Math.min(...use.map((p) => p.correct / p.n));
}

export const CITATION_FUNCTION_TIERS: Readonly<
  Record<CitationFunction, CitationFunctionTierEntry>
> = Object.freeze({
  surveyed: {
    published: { correct: 30, n: 30 },
    replayed: { correct: 30, n: 30 },
    full: { correct: 30, n: 30 },
    fresh: null,
    tunedInSample: false,
    tier: "show",
    displayOverride: null,
    write: true,
    note: "概説で紹介",
  },
  builds_on: {
    published: { correct: 19, n: 20 },
    replayed: { correct: 18, n: 19 },
    full: { correct: 19, n: 20 },
    fresh: null,
    tunedInSample: false,
    tier: "show",
    displayOverride: null,
    write: true,
    note: "手法を発展（強い関係 extends と同じ辺）",
  },
  contrasts: {
    published: { correct: 14, n: 15 },
    replayed: { correct: 13, n: 13 },
    full: { correct: 14, n: 15 },
    fresh: null,
    tunedInSample: false,
    tier: "show",
    displayOverride: null,
    write: true,
    note: "違いを指摘（強い関係 contrasts と同じ辺）",
  },
  compares: {
    published: { correct: 20, n: 30 },
    replayed: { correct: 16, n: 21 },
    full: { correct: 20, n: 25 },
    fresh: { correct: 10, n: 12 },
    tunedInSample: true,
    tier: "hedged",
    displayOverride: null,
    write: true,
    note: "比較の対象（推定）。「最高性能」だけの文と他者の報告を外した。新しい標本 10/12",
  },
  follows_setup: {
    published: { correct: 18, n: 30 },
    replayed: { correct: 13, n: 17 },
    full: { correct: 18, n: 22 },
    fresh: { correct: 4, n: 4 },
    tunedInSample: true,
    tier: "hide",
    displayOverride: {
      tier: "hide",
      reason:
        "新しい標本では 4 本しか判定できず（4/4、Wilson 下限 0.51）、標本内の再生後 13/17 の Wilson 下限も 0.53。0.65 を保つと言えるまで画面は「引用」のまま（書くのは続ける）",
    },
    write: true,
    note: "設定にならう。設定の語がない「手法の採用」を外した。画面は「引用」のまま（displayOverride）",
  },
  mentions: {
    published: { correct: 17, n: 30 },
    replayed: { correct: 17, n: 23 },
    full: { correct: 17, n: 21 },
    fresh: { correct: 7, n: 12 },
    tunedInSample: true,
    tier: "hide",
    displayOverride: {
      tier: "hide",
      reason:
        "新しい標本で 7/12 = 0.58 と 0.65 を下回り、標本内の再生後 17/23 の Wilson 下限も 0.54。公開中の mentions 855 本のうち 433 本は引用文がなく測っていない。主張のない「引用」なので書くのは続ける",
    },
    write: true,
    note: "引用（今の灰色のまま）。利用・違い・比較を述べる文を外した。画面は「引用」のまま（displayOverride）",
  },
  uses_resource: {
    published: { correct: 16, n: 30 },
    replayed: { correct: 15, n: 22 },
    full: { correct: 16, n: 24 },
    fresh: null,
    tunedInSample: true,
    tier: "hide",
    displayOverride: null,
    write: false,
    note: "0.667 は 0.65 に近く、同じ標本で直した数字なので書かない",
  },
  s2_result: {
    published: { correct: 4, n: 16 },
    replayed: { correct: 3, n: 4 },
    full: { correct: 3, n: 4 },
    fresh: null,
    tunedInSample: true,
    tier: "hide",
    displayOverride: null,
    write: false,
    note: "結果の語がない文を外すと 4 本しか残らず、精度を言えない",
  },
  cited_only: {
    published: { correct: 0, n: 0 },
    replayed: null,
    full: null,
    fresh: null,
    tunedInSample: false,
    tier: "hide",
    displayOverride: null,
    write: true,
    note: "参考文献リストにある事実（文の読み取りではない）。表示は「引用」のまま",
  },
});

/** The tier the measurement alone earns (before any display override). */
export function measuredCitationFunctionTier(fn: CitationFunction): CitationFunctionTier {
  return tierForPrecision(CITATION_FUNCTION_TIERS[fn]);
}

/** The display tier of `fn` (`hide` for an unknown value). */
export function citationFunctionTier(fn: string): CitationFunctionTier {
  return Object.hasOwn(CITATION_FUNCTION_TIERS, fn)
    ? CITATION_FUNCTION_TIERS[fn as CitationFunction].tier
    : "hide";
}

/** Whether the pipeline writes `fn` into a lineage file. */
export function writeCitationFunction(fn: CitationFunction): boolean {
  return CITATION_FUNCTION_TIERS[fn].write;
}

/*
 * Viewer helpers (design 41 R2-79, #679). The web viewer's single gate is
 * `citationFunctionDisplay` (apps/web/lib/lineage/citation-function.ts),
 * which reads the DISPLAY tier above; these names only keep the viewer's
 * vocabulary and accept an absent function.
 */

/** Display tier as the viewer names it (same values as `CitationFunctionTier`). */
export type CitationTier = CitationFunctionTier;

/** When the numbers of the table were measured (shown in the legend). */
export const CITATION_TIER_MEASURED_AT = CITATION_FUNCTION_TIERS_AS_OF;

/** Display tier of `fn`; an absent, unknown or non-string value is `hide`. */
export function citationTierOf(fn: string | null | undefined): CitationTier {
  return typeof fn === "string" ? citationFunctionTier(fn) : "hide";
}
