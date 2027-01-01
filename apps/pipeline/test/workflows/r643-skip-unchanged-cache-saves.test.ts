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
 * #652 (after #653): the fingerprint steps hash tens of thousands of long
 * paths without hitting the argument-list limit, fail closed (non-zero, no
 * output) on an unreadable file, and are `continue-on-error` because they
 * are only an optimisation: an empty fingerprint always means "save".
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  jobsOf,
  readWorkflow,
  withoutAdmitGuard,
  withoutNewOnlyGuard,
  type YamlDoc,
} from "./helpers.js";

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
    expect(withoutNewOnlyGuard(after.if)).toBe(
      "always() && steps.cpu_gate.outputs.drift != 'true' && steps.rerun_guard.outcome == 'success'",
    );
    expect(withoutNewOnlyGuard(before.if)).toBeUndefined();
  });

  it("saves the fetch cache even after a failure, unless unchanged", () => {
    expect(withoutNewOnlyGuard(fetchSave.if)).toBe(
      "always() && steps.cpu_gate.outputs.drift != 'true' && steps.rerun_guard.outcome == 'success' && (steps.cache_after.outputs.fetch == '' || steps.cache_after.outputs.fetch != steps.cache_before.outputs.fetch)",
    );
  });

  it("saves the vectors on success only (as the old post step did), unless unchanged", () => {
    expect(withoutNewOnlyGuard(vecSave.if)).toBe(
      "success() && (steps.cache_after.outputs.vectors == '' || steps.cache_after.outputs.vectors != steps.cache_before.outputs.vectors)",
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

/** Runs a fingerprint script in `dir`; returns its exit code and what it wrote to GITHUB_OUTPUT. */
function runFingerprint(
  script: string,
  dir: string,
  env: Record<string, string> = {},
): { code: number; output: string; stdout: string } {
  const outFile = join(dir, "github-output");
  writeFileSync(outFile, "");
  let code = 0;
  let stdout = "";
  try {
    stdout = execFileSync("bash", ["-c", script], {
      cwd: dir,
      env: { ...process.env, ...env, GITHUB_OUTPUT: outFile },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (e) {
    const err = e as { status: number | null; stdout?: string };
    code = err.status ?? -1;
    stdout = err.stdout ?? "";
  }
  return { code, output: readFileSync(outFile, "utf8"), stdout };
}

const parse = (output: string) => {
  const m = /^fetch=([0-9a-f]{64})\nvectors=([0-9a-f]{64})\n$/.exec(output);
  expect(m, output.slice(0, 200)).not.toBeNull();
  return { fetch: m?.[1] as string, vectors: m?.[2] as string };
};

describe("cache fingerprints: large caches and failures (#652)", () => {
  const before = String(step("Fingerprint the restored caches").run);
  const after = String(step("Fingerprint the caches to save").run);

  it("never hands a file list to the hash as one argument list", () => {
    for (const script of [before, after]) {
      expect(script).not.toContain(`hash256 "\${files[@]}"`);
      expect(script).not.toContain(`hash256 "\${vec[@]}"`);
      expect(script).toContain(`hashfiles "\${files[@]}"`);
      expect(script).toContain(`hashfiles "\${vec[@]}"`);
      expect(script).toContain("xargs -0");
      expect(script).toContain("set -euo pipefail");
    }
  });

  it("hashes ~20,000 long-named files per cache: exit 0, stable, per-cache", () => {
    const dir = mkdtempSync(join(tmpdir(), "r652-large-"));
    try {
      const cache = join(dir, "data/state/lineage-cache");
      const deep = join(
        cache,
        "embeddings",
        ...Array.from({ length: 6 }, (_, k) => `level-${k}-${"d".repeat(40)}`),
      );
      mkdirSync(deep, { recursive: true });
      const N = 20_000;
      const pad = "x".repeat(120);
      for (let i = 0; i < N; i++) {
        writeFileSync(join(cache, `s2expand_${pad}_${i}.json`), `{"i":${i}}`);
        writeFileSync(join(deep, `vector-${pad}-${i}.json`), `[${i}]`);
      }

      // The case is large enough: the old `hash256 "${files[@]}"` form
      // fails on this host with "Argument list too long".
      const oldForm = before.replaceAll('hashfiles "${', 'hash256 "${');
      expect(oldForm).not.toBe(before);
      const old = runFingerprint(oldForm, dir);
      expect(old.code).not.toBe(0);
      expect(old.output).toBe("");

      const b = runFingerprint(before, dir);
      expect(b.code).toBe(0);
      const fp = parse(b.output);
      expect(runFingerprint(before, dir).output).toBe(b.output);

      const a = runFingerprint(after, dir, {
        BEFORE_FETCH: fp.fetch,
        BEFORE_VECTORS: fp.vectors,
      });
      expect(a.code).toBe(0);
      expect(a.output).toBe(b.output);
      expect(a.stdout).toContain("upstream fetch cache unchanged: not saved");
      expect(a.stdout).toContain("topic-embedding vectors unchanged: not saved");

      writeFileSync(join(cache, `s2expand_${pad}_${N - 1}.json`), `{"i":-1}`);
      const fetchChanged = parse(runFingerprint(after, dir).output);
      expect(fetchChanged.fetch).not.toBe(fp.fetch);
      expect(fetchChanged.vectors).toBe(fp.vectors);

      writeFileSync(join(deep, `vector-${pad}-0.json`), "[-1]");
      const vecChanged = parse(runFingerprint(before, dir).output);
      expect(vecChanged.fetch).toBe(fetchChanged.fetch);
      expect(vecChanged.vectors).not.toBe(fp.vectors);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  for (const which of ["fetch", "vectors"] as const) {
    it.skipIf(isRoot)(`fails closed on an unreadable ${which} file: non-zero, no output`, () => {
      const dir = mkdtempSync(join(tmpdir(), "r652-unreadable-"));
      const cache = join(dir, "data/state/lineage-cache");
      const vecDir = join(cache, "embeddings", "deep", "er");
      mkdirSync(vecDir, { recursive: true });
      const files = [
        join(cache, "s2_references.json"),
        join(cache, "s2expand_a.json"),
        join(cache, "s2expand_b.json"),
        join(vecDir, "v1.json"),
        join(vecDir, "v2.json"),
      ];
      for (const f of files) writeFileSync(f, "{}");
      const bad = which === "fetch" ? files[2] : files[4];
      try {
        expect(runFingerprint(before, dir).code).toBe(0);
        chmodSync(bad as string, 0);
        for (const script of [before, after]) {
          const r = runFingerprint(script, dir);
          expect(r.code).not.toBe(0);
          expect(r.output).toBe("");
        }
      } finally {
        chmodSync(bad as string, 0o644);
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  describe("a failed fingerprint can only make the caches save", () => {
    const cacheBefore = step("Fingerprint the restored caches");
    const cacheAfter = step("Fingerprint the caches to save");

    it("both fingerprint steps are continue-on-error (an optimisation only)", () => {
      expect(cacheBefore["continue-on-error"]).toBe(true);
      expect(cacheAfter["continue-on-error"]).toBe(true);
    });

    /** Evaluates a save step's `if:` for given fingerprint outputs (status functions true). */
    const evalIf = (cond: string, b: string, a: string): boolean => {
      const js = cond
        .replace(/\b(always|success)\(\)/g, "true")
        .replace(/steps\.new_only\.outputs\.exists/g, JSON.stringify(""))
        .replace(/steps\.cpu_gate\.outputs\.drift/g, JSON.stringify("false"))
        .replace(/steps\.rerun_guard\.outcome/g, JSON.stringify("success"))
        .replace(/steps\.cache_before\.outputs\.(fetch|vectors)/g, JSON.stringify(b))
        .replace(/steps\.cache_after\.outputs\.(fetch|vectors)/g, JSON.stringify(a))
        .replaceAll("==", "===")
        .replaceAll("!===", "!==");
      expect(js).not.toMatch(/steps\./);
      return new Function(`return (${js});`)() as boolean;
    };
    const h1 = "a".repeat(64);
    const h2 = "b".repeat(64);
    for (const name of ["Save upstream fetch cache", "Save topic-embedding vectors"]) {
      it(`${name}: skips only when both fingerprints are equal and non-empty`, () => {
        const cond = String(step(name).if);
        expect(evalIf(cond, h1, h1)).toBe(false);
        expect(evalIf(cond, h1, h2)).toBe(true);
        expect(evalIf(cond, "", h1)).toBe(true); // before failed
        expect(evalIf(cond, h1, "")).toBe(true); // after failed
        expect(evalIf(cond, "", "")).toBe(true); // both failed / skipped
      });
    }
  });
});

describe("fast-publish reader checks in parallel (#643)", () => {
  const release = readWorkflow("pages-release.yml") as YamlDoc;
  const steps = release.jobs["fast-publish"].steps as YamlDoc[];
  const reader = steps.find((s) => String(s.name).startsWith("Reader checks in parallel"));

  it("is gated on eligibility and runs before the marker", () => {
    // #1148: an App push ran the same checks before the decision (app_checks).
    expect(withoutAdmitGuard(reader?.if)).toBe(
      "steps.eligible.outputs.eligible == 'true' && inputs.data_only_base != ''",
    );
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
