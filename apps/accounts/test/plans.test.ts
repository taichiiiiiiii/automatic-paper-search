import { expect, it } from "vitest";
import { type Db, finishBuild, type Statement } from "../src/index.js";
import { freshDb, sql, useDatabases } from "./support/db.js";
import { NOW, resultFor } from "./support/world.js";

useDatabases();

it("the end of a build reads the lineages it changes, not everybody's", async () => {
  const real = await freshDb();
  const texts: string[] = [];
  const db: Db = {
    prepare: (text): Statement => {
      texts.push(text);
      return real.prepare(text);
    },
    batch: (statements) => real.batch(statements),
  };
  await finishBuild(db, { buildId: "b", result: resultFor("graph-nets", "res-1"), now: NOW });
  const update = texts.filter((t) => t.startsWith("UPDATE lineages"));
  expect(update).toHaveLength(1);
  for (const text of update) {
    const values = [...new Set(text.match(/\?\d+/g))].map(() => null);
    const plan = await sql<{ detail: string }>(real, `EXPLAIN QUERY PLAN ${text}`, ...values);
    const steps = plan.map((p) => p.detail);
    expect(steps).toContainEqual(expect.stringMatching(/^SEARCH lineages USING PRIMARY KEY/));
    expect(steps.filter((d) => /^SCAN (lineages|requests|w)\b/.test(d))).toEqual([]);
  }
});
