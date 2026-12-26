import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Relation } from "../../lib/lineage/core";
import { RELATION_LABEL_JA, relationLabelFor } from "../../lib/lineage/relations";
import { labelForRelation, RELATION_LABELS } from "../../lib/lineage/v2/layout";

// #521 U14: one name per thing on screen.
const WEB = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Source without block comments and whole-line `//` comments: what is left
 * holds every string a reader can see (JSX text, title, aria-label, meta). */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

const SOURCES = ["app", "components", "lib"].flatMap((dir) =>
  readdirSync(join(WEB, dir), { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => join(dir, name)),
);

describe("UI wording (#521 U14)", () => {
  it("names the ablation relation 成分分析 in every label table", () => {
    expect(RELATION_LABEL_JA.ablation).toBe("成分分析");
    expect(RELATION_LABELS.ablation).toBe("成分分析");
    expect(relationLabelFor("ablation", false)).toBe("成分分析（候補）");
  });

  it("names every relation in the Focus View as the other viewers do", () => {
    // The Focus View (/lineage, lineage-artifact-v2) shows the same six
    // relation kinds as the conference and theme viewers (design 41 D6:
    // the v2 claims keep today's kind names), so its table must not drift.
    expect(Object.keys(RELATION_LABELS).sort()).toEqual(Object.keys(RELATION_LABEL_JA).sort());
    expect(RELATION_LABELS).toEqual(RELATION_LABEL_JA);
    for (const relation of Object.keys(RELATION_LABEL_JA) as Relation[]) {
      expect(labelForRelation(relation)).toBe(RELATION_LABEL_JA[relation]);
    }
    expect(labelForRelation("baseline_only")).toBe("参照（背景）");
    expect(labelForRelation("contrasts")).toBe("対立");
  });

  it.each([
    ["アブレーション", /アブレーション/],
    ["エッジ", /エッジ/],
    ["分析 as a relation name", /[・、]分析[は・]/],
    ["生成する as the request action", /生成する\s*<\/button>|自分で生成/],
    ["ベースライン比較", /ベースライン比較/],
    // Label use only: 対照的・対照群・対照実験 (ordinary words) stay allowed.
    ["対照 as a relation name", /対照(?![的群実区])/],
  ])("shows no %s", (_word, pattern) => {
    expect(SOURCES.length).toBeGreaterThan(50);
    expect(SOURCES.filter((file) => pattern.test(code(join(WEB, file))))).toEqual([]);
  });
});
