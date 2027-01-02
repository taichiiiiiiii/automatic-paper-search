import { describe, expect, it } from "vitest";
import { shareLogin } from "./support/login.js";
import {
  assertPractice,
  assertSameDatabase,
  childEnv,
  PRACTICE,
  practiceConfig,
} from "./support/practice.js";

/** The tests empty the database they run on, so this guard is the safety. */
describe("the real database the tests may empty", () => {
  it("is this one: a change of either constant has to be made here too", () => {
    expect(PRACTICE).toEqual({
      name: "paperpilot-accounts-practice",
      id: "a33f5acf-16f2-4b7e-b23e-e1e10b71e177",
    });
    expect(PRACTICE.name).toMatch(/-practice$/);
  });

  it("is the practice one, named by hand, and never in CI", () => {
    expect(() => assertPractice({ ACCOUNTS_PRACTICE_ID: PRACTICE.id })).not.toThrow();
    for (const id of [undefined, "", PRACTICE.name, PRACTICE.id.replace("a", "b")]) {
      expect(() => assertPractice({ ACCOUNTS_PRACTICE_ID: id }), String(id)).toThrow(/practice/);
    }
    expect(() => assertPractice({ ACCOUNTS_PRACTICE_ID: PRACTICE.id, CI: "true" })).toThrow(/CI/);
  });

  it("is reached with one login, read once", () => {
    const env: Record<string, string | undefined> = {};
    let asked = 0;
    const ask = () => {
      asked++;
      return '{"type":"oauth","token":"made-up"}';
    };
    shareLogin(env, ask);
    shareLogin(env, ask);
    expect([env.CLOUDFLARE_API_TOKEN, asked]).toEqual(["made-up", 1]);
    expect(() => shareLogin({}, () => '{"key":"made-up"}')).toThrow("wrangler gave no token");
  });

  it("leaves the token in no log file and no error", () => {
    expect(childEnv({ WRANGLER_WRITE_LOGS: "true", A: "b" })).toMatchObject({
      WRANGLER_WRITE_LOGS: "false",
      A: "b",
    });
    const failures = [
      () => {
        throw Object.assign(new Error("made-up"), { stdout: '{"token":"made-up"}' });
      },
      () => "made-up, not JSON",
    ];
    for (const ask of failures) {
      let error: unknown;
      try {
        shareLogin({}, ask);
      } catch (e) {
        error = e;
      }
      expect(error).toMatchObject({ message: "wrangler gave no token" });
      expect(Object.getOwnPropertyNames(error).sort()).toEqual(["message", "stack"]);
      expect((error as Error).stack).not.toContain("made-up");
    }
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
