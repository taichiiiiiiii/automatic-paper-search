import { describe, expect, it } from "vitest";
import {
  assertPractice,
  assertSameDatabase,
  PRACTICE,
  practiceConfig,
} from "./support/practice.js";

/** The tests empty the database they run on, so this guard is the safety. */
describe("the real database the tests may empty", () => {
  it("is the practice one, named by hand, and never in CI", () => {
    expect(() => assertPractice({ ACCOUNTS_PRACTICE_ID: PRACTICE.id })).not.toThrow();
    for (const id of [undefined, "", PRACTICE.name, PRACTICE.id.replace("a", "b")]) {
      expect(() => assertPractice({ ACCOUNTS_PRACTICE_ID: id }), String(id)).toThrow(/practice/);
    }
    expect(() => assertPractice({ ACCOUNTS_PRACTICE_ID: PRACTICE.id, CI: "true" })).toThrow(/CI/);
  });

  it("has both the ID and the name in the account", () => {
    const { id: uuid, name } = PRACTICE;
    expect(() => assertSameDatabase({ uuid, name })).not.toThrow();
    for (const found of [null, {}, { uuid }, { name }, { uuid, name: "paperpilot-accounts" }]) {
      expect(() => assertSameDatabase(found)).toThrow(/does not have/);
    }
  });

  it("is the only thing its config can reach", () => {
    const { d1_databases, name, compatibility_date, ...rest } = practiceConfig();
    expect(rest).toEqual({});
    expect(d1_databases.map((d) => d.database_id)).toEqual([PRACTICE.id]);
    expect([typeof name, typeof compatibility_date]).toEqual(["string", "string"]);
  });
});
