/**
 * R2-11 (design 41 D7) workflow contract: both theme generators restore
 * the topic-embedding model and vector caches (SHA-pinned actions/cache)
 * before the theme CLI runs, keyed by the model revision pinned in
 * `topicEmbedding.ts`, at the paths the CLI reads (git-ignored lineage
 * cache), and never pass a flag that disables the gate.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  TOPIC_EMBEDDING_CACHE_NAMESPACE,
  TOPIC_EMBEDDING_MODEL,
} from "../../src/lineage/theme/topicEmbedding.js";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

const MODEL_DIR = "data/state/lineage-cache/models";
const VECTOR_DIR = "data/state/lineage-cache/embeddings";
/** #870: the vector cache's Actions key names the disk cache namespace, so a
 * pre-#870 cache (vectors computed 16 per batch) is never restored. */
const VECTOR_PREFIX = `topic-embedding-vectors-${TOPIC_EMBEDDING_CACHE_NAMESPACE}-${TOPIC_EMBEDDING_MODEL.revision.slice(0, 12)}-`;
const PRE_870_PREFIX = `topic-embedding-vectors-${TOPIC_EMBEDDING_MODEL.revision.slice(0, 12)}-`;

for (const file of ["regen-themes.yml", "theme-on-demand.yml"]) {
  describe(`${file} topic-embedding caches (R2-11)`, () => {
    const gen = jobsOf(readWorkflow(file)).find(([id]) => id === "generate")![1] as YamlDoc;
    const steps = gen.steps as YamlDoc[];
    const idx = (pred: (s: YamlDoc) => boolean) => steps.findIndex(pred);
    const model = steps[idx((s) => s.name === "Restore topic-embedding model")];
    const vectors = steps[idx((s) => s.name === "Restore topic-embedding vectors")];
    const cli = idx((s) => typeof s.run === "string" && s.run.includes("lineage/theme/cli.ts"));

    it("restores the model keyed by model + pinned revision", () => {
      expect(model.uses).toMatch(/^actions\/cache@[0-9a-f]{40}$/);
      expect(model.with.path).toBe(MODEL_DIR);
      expect(model.with.key).toContain(TOPIC_EMBEDDING_MODEL.revision);
      expect(model.with.key).toContain(TOPIC_EMBEDDING_MODEL.repo.replace("/", "-"));
    });

    it("rolls the vector cache forward per run, scoped to the revision", () => {
      // #643: theme-on-demand restores here and saves only new vectors at
      // the end of the job (r643-skip-unchanged-cache-saves.test.ts).
      if (file === "theme-on-demand.yml") {
        expect(vectors.uses).toBe(
          String(model.uses).replace(/^actions\/cache@/, "actions/cache/restore@"),
        );
      } else {
        expect(vectors.uses).toBe(model.uses);
      }
      expect(vectors.with.path).toBe(VECTOR_DIR);
      const prefix = VECTOR_PREFIX;
      expect(vectors.with.key.startsWith(prefix)).toBe(true);
      expect(vectors.with.key).toContain("${{ github.run_id }}");
      expect(vectors.with["restore-keys"].trim()).toBe(prefix);
    });

    it("runs both before the theme CLI, which keeps the embedding gate on", () => {
      expect(cli).toBeGreaterThan(steps.indexOf(vectors));
      expect(steps.indexOf(vectors)).toBeGreaterThan(steps.indexOf(model));
      expect(steps[cli].run).not.toContain("--no-topic-embedding");
      expect(steps[cli].run).not.toContain("--no-topic-gate");
    });
  });
}

describe("#870: every workflow's vector cache key names the namespace", () => {
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../.github/workflows");
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  it("no workflow keys or restores the pre-#870 vector cache", () => {
    let users = 0;
    for (const f of files) {
      const text = readFileSync(join(dir, f), "utf8");
      const keys = text.match(/topic-embedding-vectors-[A-Za-z0-9-]*/g) ?? [];
      if (keys.length > 0) users += 1;
      for (const k of keys) {
        expect(k.startsWith(VECTOR_PREFIX), `${f}: ${k}`).toBe(true);
        expect(k.startsWith(PRE_870_PREFIX), `${f}: ${k}`).toBe(false);
      }
    }
    // regen-themes, theme-on-demand, theme-feeds, pacer-measure
    expect(users).toBeGreaterThanOrEqual(4);
  });
});
