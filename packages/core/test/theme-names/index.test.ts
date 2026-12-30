/**
 * #1108 (design 57 §19.9.10): the shared theme-name rules and the block list.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getRepoRoot } from "../../src/schemas/paths.js";
import {
  manifestThemeSlugs,
  parseThemeSuppressions,
  sameThemeSlugs,
  THEME_SUPPRESSIONS_SCHEMA,
  ThemeNamesError,
  themeAliasGroups,
  themeSpelling,
  themeSuppression,
} from "../../src/theme-names/index.js";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const list = (...slugs: string[]) => ({
  schema: THEME_SUPPRESSIONS_SCHEMA,
  suppressions: slugs.map((s) => ({ slug_sha256: sha(s), date: "2026-12-30" })),
});
const ask = (slug: string, listed: string[], aliases: unknown = {}) =>
  themeSuppression(slug, parseThemeSuppressions(list(...listed)), () => aliases);
const config = (name: string) =>
  JSON.parse(readFileSync(join(getRepoRoot(), "data", "config", name), "utf8"));

describe("the committed files", () => {
  it("the block list is in shape and the alias file is readable", () => {
    expect(() => parseThemeSuppressions(config("theme_suppressions.json"))).not.toThrow();
    expect(themeAliasGroups(config("theme_aliases.json")).length).toBeGreaterThan(5);
  });
});

describe("theme names", () => {
  it("groups the names of an alias entry, without the notes", () => {
    const groups = themeAliasGroups({
      _doc: "x",
      _topic_terms: { a: ["b"] },
      "Big A": ["C d", "日本"],
    });
    expect(groups).toEqual([["big-a", "c-d"]]);
    expect(sameThemeSlugs("bigas", groups)).toEqual(["bigas", "big-a", "c-d"]);
    expect(sameThemeSlugs("other", groups)).toEqual(["other"]);
    expect(themeSpelling("diffusion-models")).toBe("diffusionmodel");
  });

  it("refuses any other shape, without quoting it", () => {
    for (const raw of [null, {}, [null], [{ theme: "secret-name" }], [{ slug: "Secret Name" }]])
      expect(() => manifestThemeSlugs(raw)).toThrow(ThemeNamesError);
    for (const raw of [null, [], { a: "secret" }, { a: [1] }])
      expect(() => themeAliasGroups(raw)).toThrow(ThemeNamesError);
    try {
      manifestThemeSlugs([{ slug: "Secret Name" }]);
    } catch (e) {
      expect(String(e)).not.toMatch(/secret/i);
    }
  });
});

describe("the block list", () => {
  it("an empty list blocks nothing and never reads the aliases", async () => {
    const never = () => {
      throw new Error("read");
    };
    expect(await themeSuppression("alpha", parseThemeSuppressions(list()), never)).toBeNull();
  });

  it("blocks the slug, its plural and its aliases in both directions", async () => {
    expect(await ask("alpha-beta", ["alpha-beta"])).toBe("exact");
    expect(await ask("alpha-betas", ["alpha-beta"])).toBe("alias");
    expect(await ask("alpha-beta", ["alpha-betas"])).toBe("alias");
    const aliases = { "alpha beta": ["AB image patches"] };
    expect(await ask("ab-image-patches", ["alpha-beta"], aliases)).toBe("alias");
    expect(await ask("alphabetas", ["alpha-beta"], aliases)).toBe("alias");
    expect(await ask("alpha-beta", ["ab-image-patches"], aliases)).toBe("alias");
    expect(await ask("gamma", ["alpha-beta"], aliases)).toBeNull();
  });

  it("the form written together blocks every hyphenation; a hyphenated one does not block it", async () => {
    expect(await ask("alpha-beta", ["alphabeta"])).toBe("alias");
    expect(await ask("al-phabetas", ["alphabeta"])).toBe("alias");
    expect(await ask("alphabeta", ["alpha-beta"])).toBeNull(); // data/README.md: list both
  });

  it("holds a hash and a date only: a name, a reason or another shape is refused", () => {
    const row = { slug_sha256: sha("a"), date: "2026-12-30" };
    const of = (suppressions: unknown) => ({ schema: THEME_SUPPRESSIONS_SCHEMA, suppressions });
    expect(parseThemeSuppressions(of([row])).size).toBe(1);
    for (const raw of [
      null,
      [],
      {},
      "x",
      of(null),
      of({}),
      { ...of([]), schema: "other" },
      { ...of([]), note: "x" },
      of([null]),
      of(["a"]),
      of([{ ...row, slug: "secret-name" }]),
      of([{ ...row, reason: "secret" }]),
      of([{ date: row.date }]),
      of([{ slug_sha256: row.slug_sha256 }]),
      of([{ ...row, slug_sha256: "secret-name" }]),
      of([{ ...row, slug_sha256: row.slug_sha256.toUpperCase() }]),
      of([{ ...row, date: "today" }]),
    ]) {
      expect(() => parseThemeSuppressions(raw), JSON.stringify(raw)).toThrow(
        "theme suppressions file is not in the expected shape",
      );
    }
  });

  it("malformed aliases are an error once something is listed", async () => {
    await expect(ask("gamma", ["alpha"], [])).rejects.toThrow(ThemeNamesError);
  });
});
