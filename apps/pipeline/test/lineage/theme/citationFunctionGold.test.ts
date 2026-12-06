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
 */

import { readFileSync } from "node:fs";
import type { CitationFunction } from "@paperpilot/core/citation-function";
import { describe, expect, it } from "vitest";
import { classifyS2Pair, v1RelationFor } from "../../../src/lineage/classify/apiRelations.js";
import { citationFunctionFor } from "../../../src/lineage/classify/citationFunction.js";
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

function replay(e: GoldEdge): CitationFunction | null {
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
  return citationFunctionFor(r, mapped);
}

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

const replayed = GOLD.edges.map((e) => ({ e, now: replay(e) }));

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
    const differs: Record<number, CitationFunction | null> = {};
    for (const { e, now } of replayed) if (now !== e.function) differs[e.id] = now;
    expect(differs).toEqual(REPLAY_DIFFERS);
  });

  it("pins the precision of the replayed labels", () => {
    const kept = replayed.filter(({ e, now }) => now === e.function).map(({ e }) => e);
    expect(count(kept)).toEqual(REPLAYED);
  });

  it("no judged-wrong edge moved INTO a shown function by the replay", () => {
    // A wrong edge may leave its function (that is a fix); it must not land on
    // a function the display shows unhedged without being re-judged.
    const shown = new Set<CitationFunction>(["surveyed", "builds_on", "contrasts"]);
    const landed = replayed.filter(
      ({ e, now }) =>
        now !== null && now !== e.function && shown.has(now) && e.judgement !== "correct",
    );
    expect(landed.map(({ e }) => e.id)).toEqual([]);
  });
});
