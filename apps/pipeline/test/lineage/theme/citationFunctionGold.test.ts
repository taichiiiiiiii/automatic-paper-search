/**
 * R2-78 (#592 follow-up): gold set of the citation functions (`citation.function`,
 * R2-74) published on the lineage edges, each read by hand against its quoted
 * sentence and the two paper titles (rubric: docs/design/41 R2-78).
 *
 * 201 edges from the four themes that carry the field (semantic-segmentation,
 * prompt-tuning, neural-radiance-fields, state-space-models): up to 30 per
 * function, all of the rare ones, round-robin over themes in a fixed sha256
 * order. `cited_only` has no sentence and is not in the set.
 *
 * Two things are pinned:
 *  1. the measured precision per function (the published labels against the
 *     hand judgement) — the numbers the display tiers rest on;
 *  2. the replay: each quote goes through the same classifier path as the
 *     build (`classifyS2Pair` → `v1RelationFor` → `citationFunctionFor`) with
 *     the edge's S2 intents / isInfluential. The ids whose replay differs from
 *     the published function are listed (`REPLAY_DIFFERS`); the per-function
 *     precision of the replayed labels is pinned too. A rule change that moves
 *     any judged edge to another function fails here: re-judge the moved edges
 *     (the judgement only holds for the function it was made for), then update
 *     the numbers and design 41 R2-78.
 *  3. R2-78b: the sentence checks (`citationFunctionVeto`) that REMOVE a weak
 *     label. Removing needs no re-judgement (no new claim is made); the ids
 *     and reasons are pinned, and the precision after the checks is pinned
 *     twice: on the replayable edges (the one-sentence replay reproduces the
 *     published function) and on every judged edge (the check run on the
 *     published quote). Both numbers must equal core's tier table
 *     (`CITATION_FUNCTION_TIERS`), whose tiers follow from them.
 *     The checks were written while reading this sample, so these numbers are
 *     in-sample (optimistic); the tier rule keeps a margin for that.
 */

import { readFileSync } from "node:fs";
import {
  CITATION_FUNCTION_TIERS,
  CITATION_FUNCTIONS,
  type CitationFunction,
  tierForPrecision,
} from "@paperpilot/core/citation-function";
import { describe, expect, it } from "vitest";
import { classifyS2Pair, v1RelationFor } from "../../../src/lineage/classify/apiRelations.js";
import {
  citationFunctionFor,
  citationFunctionVeto,
  tableFunctionFor,
} from "../../../src/lineage/classify/citationFunction.js";
import { isSurveyLike } from "../../../src/lineage/shared/surveyLike.js";

interface GoldEdge {
  id: number;
  theme: string;
  src: string;
  dst: string;
  cited: { title: string; year: number | null; authors: string[] };
  citing: string;
  quote: string;
  quote_kind: "context" | "abstract";
  intents: string[];
  influential: boolean | null;
  function: CitationFunction;
  rule: string;
  judgement: "correct" | "wrong" | "unclear";
  note: string;
}

const GOLD = JSON.parse(
  readFileSync(new URL("./fixtures/citation-function-gold-v1.json", import.meta.url), "utf8"),
) as { edges: GoldEdge[] };

type Counts = { n: number; correct: number; wrong: number; unclear: number };

/** Measured on the published labels (design 41 R2-78 table). */
const PUBLISHED: Record<string, Counts> = {
  mentions: { n: 30, correct: 17, wrong: 9, unclear: 4 },
  compares: { n: 30, correct: 20, wrong: 9, unclear: 1 },
  uses_resource: { n: 30, correct: 16, wrong: 10, unclear: 4 },
  follows_setup: { n: 30, correct: 18, wrong: 8, unclear: 4 },
  surveyed: { n: 30, correct: 30, wrong: 0, unclear: 0 },
  s2_result: { n: 16, correct: 4, wrong: 10, unclear: 2 },
  contrasts: { n: 15, correct: 14, wrong: 1, unclear: 0 },
  builds_on: { n: 20, correct: 19, wrong: 0, unclear: 1 },
};

/** Ids whose replay through today's rules gives another function than the
 * published function (id → replayed function; `null` = no label). The replay
 * sees one sentence only: the rationale cuts quotes at 240 characters (the cue
 * can be in the cut part), and a numeric marker (“[32, 33, 46, 60]”) can only
 * be tied to the cited paper with the pair's other contexts, so these replay
 * as `mentions`. #173 is the reporting difference #664 took out of contrasts. */
const REPLAY_DIFFERS: Record<number, CitationFunction | null> = {
  31: "mentions",
  41: "mentions",
  42: "mentions",
  48: "mentions",
  49: "mentions",
  52: "mentions",
  55: "mentions",
  63: "mentions",
  65: "mentions",
  75: "mentions",
  93: "mentions",
  94: "mentions",
  110: "mentions",
  112: "mentions",
  113: "mentions",
  116: "mentions",
  118: "mentions",
  173: "compares",
  175: "mentions",
  194: "mentions",
};

/** Precision of the replayed labels: edges whose replay keeps the published
 * function, counted per function (unclear counts against). */
const REPLAYED: Record<string, Counts> = {
  mentions: { n: 30, correct: 17, wrong: 9, unclear: 4 },
  compares: { n: 23, correct: 16, wrong: 6, unclear: 1 },
  uses_resource: { n: 27, correct: 15, wrong: 8, unclear: 4 },
  follows_setup: { n: 23, correct: 13, wrong: 7, unclear: 3 },
  surveyed: { n: 30, correct: 30, wrong: 0, unclear: 0 },
  s2_result: { n: 16, correct: 4, wrong: 10, unclear: 2 },
  contrasts: { n: 13, correct: 13, wrong: 0, unclear: 0 },
  builds_on: { n: 19, correct: 18, wrong: 0, unclear: 1 },
};

/** The edge replayed through the build's path: `base` = the design §1.1
 * table alone (before R2-78b), `now` = with the R2-78b sentence checks. */
function replay(e: GoldEdge): { base: CitationFunction | null; now: CitationFunction | null } {
  const abs = e.quote_kind === "abstract";
  const r = classifyS2Pair({
    found: true,
    intents: e.intents,
    contexts: abs ? [] : [e.quote],
    isInfluential: e.influential,
    citingTitle: e.citing,
    citingSurvey: isSurveyLike({ title: e.citing }),
    cited: { title: e.cited.title, year: e.cited.year, authors: e.cited.authors } as never,
    citingAbstract: abs ? e.quote : null,
  });
  const mapped =
    v1RelationFor(r.relation, { contrast: r.contrast, targetsCited: r.singleTarget }) ??
    "baseline_only";
  return { base: tableFunctionFor(r, mapped), now: citationFunctionFor(r, mapped) };
}

/** R2-78b: ids whose replayed label the sentence checks remove (id → reason).
 * All are judged wrong or unclear except #162 (s2_result, correct: “the
 * combination that defines DSS” names no result) and #175 (published
 * `contrasts`, correct; its cut quote replays as `mentions`, which the check
 * removes — the build sees the whole sentence and keeps `contrasts`, which
 * no check touches). */
const R2_78B_DROPPED: Record<number, string> = {
  1: "mention_states_use",
  4: "mention_states_comparison",
  5: "mention_states_contrast",
  11: "mention_states_use",
  15: "mention_states_use",
  16: "mention_states_contrast",
  29: "mention_states_use",
  46: "sota_claim_only",
  51: "reported_finding",
  69: "similarity_remark",
  77: "negated_use",
  79: "negated_use",
  86: "states_comparison",
  87: "similarity_remark",
  91: "method_not_setup",
  95: "method_not_setup",
  102: "departs_from_setup",
  105: "method_not_setup",
  114: "method_not_setup",
  120: "method_not_setup",
  151: "s2_result_without_results",
  152: "s2_result_without_results",
  153: "s2_result_without_results",
  154: "s2_result_without_results",
  155: "s2_result_without_results",
  156: "s2_result_without_results",
  158: "s2_result_without_results",
  159: "s2_result_without_results",
  160: "s2_result_without_results",
  161: "s2_result_without_results",
  162: "s2_result_without_results",
  165: "s2_result_without_results",
  175: "mention_states_contrast",
};

/** Precision after R2-78b on the replayable edges (replay base = published). */
const REPLAYED_AFTER: Record<string, Counts> = {
  mentions: { n: 23, correct: 17, wrong: 3, unclear: 3 },
  compares: { n: 21, correct: 16, wrong: 4, unclear: 1 },
  uses_resource: { n: 22, correct: 15, wrong: 4, unclear: 3 },
  follows_setup: { n: 17, correct: 13, wrong: 2, unclear: 2 },
  surveyed: { n: 30, correct: 30, wrong: 0, unclear: 0 },
  s2_result: { n: 4, correct: 3, wrong: 0, unclear: 1 },
  contrasts: { n: 13, correct: 13, wrong: 0, unclear: 0 },
  builds_on: { n: 19, correct: 18, wrong: 0, unclear: 1 },
};

/** Precision after R2-78b on every judged edge: the check run on the
 * published quote with the published function (covers the 20 edges the
 * one-sentence replay cannot rebuild). */
const FULL_AFTER: Record<string, Counts> = {
  mentions: { n: 21, correct: 17, wrong: 1, unclear: 3 },
  compares: { n: 25, correct: 20, wrong: 4, unclear: 1 },
  uses_resource: { n: 24, correct: 16, wrong: 5, unclear: 3 },
  follows_setup: { n: 22, correct: 18, wrong: 2, unclear: 2 },
  surveyed: { n: 30, correct: 30, wrong: 0, unclear: 0 },
  s2_result: { n: 4, correct: 3, wrong: 0, unclear: 1 },
  contrasts: { n: 15, correct: 14, wrong: 1, unclear: 0 },
  builds_on: { n: 20, correct: 19, wrong: 0, unclear: 1 },
};

function count(edges: GoldEdge[]): Record<string, Counts> {
  const out: Record<string, Counts> = {};
  for (const e of edges) {
    const c = out[e.function] ?? { n: 0, correct: 0, wrong: 0, unclear: 0 };
    out[e.function] = c;
    c.n += 1;
    c[e.judgement] += 1;
  }
  return out;
}

/** Wilson score interval lower bound (95%). */
function wilsonLower(k: number, n: number, z = 1.96): number {
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const r = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return (c - r) / d;
}

const replayed = GOLD.edges.map((e) => ({ e, ...replay(e) }));

describe("citation-function gold set (R2-78)", () => {
  it("has the expected shape", () => {
    expect(GOLD.edges.length).toBe(201);
    expect(new Set(GOLD.edges.map((e) => e.id)).size).toBe(201);
    for (const e of GOLD.edges) {
      expect(e.quote.length).toBeGreaterThan(0);
      expect(e.note.length).toBeGreaterThan(0);
      expect(["correct", "wrong", "unclear"]).toContain(e.judgement);
    }
  });

  it("pins the measured precision of the published labels", () => {
    expect(count(GOLD.edges)).toEqual(PUBLISHED);
    // The tier numbers quoted in design 41 R2-78 (precision, Wilson 95% lower bound).
    const p = (f: string) => {
      const c = PUBLISHED[f] as Counts;
      return [Number((c.correct / c.n).toFixed(3)), Number(wilsonLower(c.correct, c.n).toFixed(3))];
    };
    expect(p("surveyed")).toEqual([1, 0.886]);
    expect(p("builds_on")).toEqual([0.95, 0.764]);
    expect(p("contrasts")).toEqual([0.933, 0.702]);
    expect(p("compares")).toEqual([0.667, 0.488]);
    expect(p("follows_setup")).toEqual([0.6, 0.423]);
    expect(p("mentions")).toEqual([0.567, 0.392]);
    expect(p("uses_resource")).toEqual([0.533, 0.361]);
    expect(p("s2_result")).toEqual([0.25, 0.102]);
  });

  it("replays through the build's classifier path; moved edges are listed", () => {
    // Table alone (before the R2-78b checks): the 20 one-sentence differences.
    const differs: Record<number, CitationFunction | null> = {};
    for (const { e, base } of replayed) if (base !== e.function) differs[e.id] = base;
    expect(differs).toEqual(REPLAY_DIFFERS);
  });

  it("pins the precision of the replayed labels", () => {
    const kept = replayed.filter(({ e, base }) => base === e.function).map(({ e }) => e);
    expect(count(kept)).toEqual(REPLAYED);
  });

  it("R2-78b: the sentence checks only remove labels, and only the listed ones", () => {
    const dropped: Record<number, string> = {};
    for (const { e, base, now } of replayed) {
      if (now === base) continue;
      // A check never relabels: it removes.
      expect(now).toBeNull();
      dropped[e.id] =
        citationFunctionVeto(base as CitationFunction, replayEvidence(e), e.rule) ?? "";
    }
    expect(dropped).toEqual(R2_78B_DROPPED);
  });

  it("R2-78b: pins the precision after the checks (replayable and full set)", () => {
    const kept = replayed
      .filter(({ e, base, now }) => base === e.function && now === e.function)
      .map(({ e }) => e);
    expect(count(kept)).toEqual(REPLAYED_AFTER);
    const full = GOLD.edges.filter(
      (e) => citationFunctionVeto(e.function, e.quote, e.rule) === null,
    );
    expect(count(full)).toEqual(FULL_AFTER);
  });

  it("R2-78b: core's tier table carries these numbers and its tiers follow from them", () => {
    for (const fn of CITATION_FUNCTIONS) {
      const t = CITATION_FUNCTION_TIERS[fn];
      if (fn === "cited_only") {
        // No sentence, not in the gold set: hidden, but written (a fact of the
        // reference list, not a reading of a sentence).
        expect([t.published.n, t.replayed, t.full, t.tier, t.write]).toEqual([
          0,
          null,
          null,
          "hide",
          true,
        ]);
        continue;
      }
      const pick = (c: Counts | undefined) => ({ correct: c?.correct, n: c?.n });
      expect(t.published).toEqual(pick(PUBLISHED[fn]));
      expect(t.replayed).toEqual(pick(REPLAYED_AFTER[fn]));
      expect(t.full).toEqual(pick(FULL_AFTER[fn]));
      // Write follows the measured tier; the display tier may only be lowered
      // by a documented override (core's tier test pins the table).
      expect(t.write).toBe(tierForPrecision(t) !== "hide");
      expect(t.tier).toBe(t.displayOverride?.tier ?? tierForPrecision(t));
    }
    const tiers = Object.fromEntries(
      CITATION_FUNCTIONS.map((f) => [f, CITATION_FUNCTION_TIERS[f].tier]),
    );
    expect(tiers).toEqual({
      builds_on: "show",
      contrasts: "show",
      surveyed: "show",
      compares: "hedged",
      follows_setup: "hide",
      mentions: "hide",
      uses_resource: "hide",
      s2_result: "hide",
      cited_only: "hide",
    });
  });

  it("no judged-wrong edge moved INTO a shown function by the replay", () => {
    // A wrong edge may leave its function (that is a fix); it must not land on
    // a function the display shows unhedged without being re-judged.
    const shown = new Set<CitationFunction>(
      CITATION_FUNCTIONS.filter((f) => CITATION_FUNCTION_TIERS[f].tier === "show"),
    );
    expect([...shown].sort()).toEqual(["builds_on", "contrasts", "surveyed"]);
    const landed = replayed.filter(
      ({ e, now }) =>
        now !== null && now !== e.function && shown.has(now) && e.judgement !== "correct",
    );
    expect(landed.map(({ e }) => e.id)).toEqual([]);
  });
});

/** The evidence the replay's classifier rests on (the quote, or the abstract
 * sentence); used to name the reason a check removed a label. */
function replayEvidence(e: GoldEdge): string | null {
  const abs = e.quote_kind === "abstract";
  return classifyS2Pair({
    found: true,
    intents: e.intents,
    contexts: abs ? [] : [e.quote],
    isInfluential: e.influential,
    citingTitle: e.citing,
    citingSurvey: isSurveyLike({ title: e.citing }),
    cited: { title: e.cited.title, year: e.cited.year, authors: e.cited.authors } as never,
    citingAbstract: abs ? e.quote : null,
  }).evidence;
}
