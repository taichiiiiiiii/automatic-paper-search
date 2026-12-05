/**
 * #643 (#570): the on-demand generate job saves its caches only when the
 * run changed them, and fast-publish runs its read-only reader checks side
 * by side. Contract:
 *  - the fetch cache is still saved even when the build failed
 *    (`always()`), and the vectors still only on success, each when its
 *    fingerprint after the build differs from the one after the restore
 *    (a missing fingerprint compares unequal, so it saves);
 *  - both fingerprints hash the same files the cache steps restore/save;
 *  - the vector cache keeps its key/prefix, now as restore + save;
 *  - the parallel reader step fails when any check fails and waits for all.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, type YamlDoc } from "./helpers.js";

const onDemand = Object.fromEntries(jobsOf(readWorkflow("theme-on-demand.yml"))) as Record<
  string,
  YamlDoc
>;
const gen = onDemand.generate.steps as YamlDoc[];
const step = (name: string) => gen.find((s) => s.name === name) as YamlDoc;
const at = (name: string) => gen.findIndex((s) => s.name === name);

describe("theme-on-demand generate: cache saves only when changed (#643)", () => {
  const before = step("Fingerprint the restored caches");
  const after = step("Fingerprint the caches to save");
  const fetchSave = step("Save upstream fetch cache");
  const vecSave = step("Save topic-embedding vectors");
  const fetchRestore = step("Restore upstream fetch cache");
  const vecRestore = step("Restore topic-embedding vectors");

  it("fingerprints after the restores and before the saves", () => {
    expect(before.id).toBe("cache_before");
    expect(after.id).toBe("cache_after");
    expect(at("Fingerprint the restored caches")).toBeGreaterThan(
      at("Restore upstream fetch cache"),
    );
    expect(at("Fingerprint the restored caches")).toBeGreaterThan(
      at("Restore topic-embedding vectors"),
    );
    expect(at("Fingerprint the restored caches")).toBeLessThan(at("Generate theme lineage"));
    expect(at("Fingerprint the caches to save")).toBeGreaterThan(at("Upload generated candidate"));
    expect(at("Fingerprint the caches to save")).toBeLessThan(at("Save upstream fetch cache"));
    expect(at("Save topic-embedding vectors")).toBeGreaterThan(
      at("Fingerprint the caches to save"),
    );
    expect(after.if).toBe("always()");
    expect(before.if).toBeUndefined();
  });

  it("saves the fetch cache even after a failure, unless unchanged", () => {
    expect(fetchSave.if).toBe(
      "always() && steps.cache_after.outputs.fetch != steps.cache_before.outputs.fetch",
    );
  });

  it("saves the vectors on success only (as the old post step did), unless unchanged", () => {
    expect(vecSave.if).toBe(
      "success() && steps.cache_after.outputs.vectors != steps.cache_before.outputs.vectors",
    );
    expect(String(vecRestore.uses)).toMatch(/^actions\/cache\/restore@[0-9a-f]{40}/);
    expect(String(vecSave.uses)).toMatch(/^actions\/cache\/save@[0-9a-f]{40}/);
    expect(vecSave.with.key).toBe(vecRestore.with.key);
    expect(vecSave.with.path).toBe(vecRestore.with.path);
    // No combined actions/cache left for the vectors (its post step saved every run).
    expect(gen.filter((s) => String(s.with?.path ?? "").includes("embeddings"))).toHaveLength(2);
  });

  it("both fingerprints run the same script over the restored files", () => {
    expect(String(after.run).startsWith(String(before.run))).toBe(true);
    const script = String(before.run);
    for (const p of String(fetchRestore.with.path).trim().split("\n")) {
      const name = p.trim().replace("data/state/lineage-cache/", "");
      expect(script, name).toContain(name);
    }
    expect(script).toContain("find embeddings -type f -print0");
  });

  it("the fingerprint is content-only and stable, and changes with a byte", () => {
    const dir = mkdtempSync(join(tmpdir(), "r643-"));
    try {
      const outFile = join(dir, "out");
      const run = () => {
        writeFileSync(outFile, "");
        execFileSync("bash", ["-c", String(before.run)], {
          cwd: dir,
          env: { ...process.env, GITHUB_OUTPUT: outFile },
        });
        return execFileSync("cat", [outFile], { encoding: "utf8" });
      };
      const empty = run();
      expect(empty).toMatch(/^fetch=[0-9a-f]{64}\nvectors=[0-9a-f]{64}\n$/);
      const cache = join(dir, "data/state/lineage-cache");
      writeFileSync(join(cache, "s2_references.json"), "{}");
      execFileSync("mkdir", ["-p", join(cache, "embeddings")]);
      writeFileSync(join(cache, "embeddings", "v1.json"), "[1]");
      const one = run();
      expect(one).not.toBe(empty);
      expect(run()).toBe(one);
      writeFileSync(join(cache, "s2_references.json"), "{}");
      expect(run()).toBe(one);
      writeFileSync(join(cache, "embeddings", "v1.json"), "[2]");
      const two = run();
      expect(two.split("\n")[0]).toBe(one.split("\n")[0]);
      expect(two.split("\n")[1]).not.toBe(one.split("\n")[1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fast-publish reader checks in parallel (#643)", () => {
  const release = readWorkflow("pages-release.yml") as YamlDoc;
  const steps = release.jobs["fast-publish"].steps as YamlDoc[];
  const reader = steps.find((s) => String(s.name).startsWith("Reader checks in parallel"));

  it("is gated on eligibility and runs before the marker", () => {
    expect(reader?.if).toBe("steps.eligible.outputs.eligible == 'true'");
    const names = steps.map((s) => s.name);
    expect(names.indexOf(reader?.name)).toBeLessThan(
      names.indexOf("Write deterministic deployment marker"),
    );
    for (const old of [
      "Data-only check (contract, publish guard, data-only diff)",
      "Theme seed audit",
      "Lineage quality audit",
      "Search index check",
      "Verify the reused web build against this checkout",
    ]) {
      expect(names, old).not.toContain(old);
    }
  });

  /** The step's script with each `pnpm exec tsx <cli> ...` replaced by a stub. */
  function runWith(exitCodes: number[]): { code: number; out: string } {
    const dir = mkdtempSync(join(tmpdir(), "r643-readers-"));
    try {
      let i = 0;
      const script = String(reader?.run).replace(/pnpm exec tsx [^>]*>/g, () => {
        const code = exitCodes[i++] ?? 0;
        return `bash -c 'sleep 0.$((RANDOM % 3)); echo check-${i}; exit ${code}' >`;
      });
      expect(i).toBe(5);
      try {
        const out = execFileSync("bash", ["-e", "-c", script], {
          env: { ...process.env, RUNNER_TEMP: dir },
          encoding: "utf8",
        });
        return { code: 0, out };
      } catch (e) {
        const err = e as { status: number; stdout: string };
        return { code: err.status, out: err.stdout };
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("passes when all five pass, and prints every log", () => {
    const r = runWith([0, 0, 0, 0, 0]);
    expect(r.code).toBe(0);
    for (let k = 1; k <= 5; k++) expect(r.out).toContain(`check-${k}`);
    expect(r.out).not.toContain("::error::");
  });

  for (let bad = 0; bad < 5; bad++) {
    it(`fails when check ${bad + 1} fails, after waiting for all`, () => {
      const codes = [0, 0, 0, 0, 0];
      codes[bad] = 3;
      const r = runWith(codes);
      expect(r.code).toBe(1);
      for (let k = 1; k <= 5; k++) expect(r.out).toContain(`check-${k}`);
      expect(r.out).toContain("FAILED (exit 3)");
      expect(r.out).toContain("::error::reader check");
    });
  }
});
