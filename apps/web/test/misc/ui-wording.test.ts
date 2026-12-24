import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RELATION_LABEL_JA, relationLabelFor } from "../../lib/lineage/relations";
import { RELATION_LABELS } from "../../lib/lineage/v2/layout";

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

  it.each([
    ["アブレーション", /アブレーション/],
    ["エッジ", /エッジ/],
    ["分析 as a relation name", /[・、]分析[は・]/],
    ["生成する as the request action", /生成する\s*<\/button>|自分で生成/],
  ])("shows no %s", (_word, pattern) => {
    expect(SOURCES.length).toBeGreaterThan(50);
    expect(SOURCES.filter((file) => pattern.test(code(join(WEB, file))))).toEqual([]);
  });
});
