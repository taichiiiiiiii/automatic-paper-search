/**
 * #624 (#570): setup-pnpm puts the runner's toolcache Node 22 on PATH
 * itself instead of a first `actions/setup-node` call (3-5 s per job on the
 * request -> live path). The contract: the toolcache step comes first and
 * picks exactly what setup-node's `tc.find('node', '22')` would (the newest
 * COMPLETE 22.x for the runner's arch); setup-node runs only when there is
 * none; corepack, the pnpm-cache setup-node (still Node 22) and the
 * frozen-lockfile install are unchanged and in the same order.
 *
 * The step's shell is executed for real against a fake toolcache.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readCompositeAction, type YamlDoc } from "./helpers.js";

const action = readCompositeAction();
const steps = action.runs.steps as YamlDoc[];
const idx = (pred: (s: YamlDoc) => boolean) => steps.findIndex(pred);
const toolcacheIdx = idx((s) => s.id === "toolcache-node");
const fallbackIdx = idx((s) => s.name === "Setup Node 22");
const corepackIdx = idx((s) => typeof s.run === "string" && s.run.includes("corepack enable"));
const cacheIdx = idx((s) => s.name === "Cache pnpm store");
const installIdx = idx(
  (s) => typeof s.run === "string" && s.run.includes("pnpm install --frozen-lockfile"),
);

describe("setup-pnpm step order (#624)", () => {
  it("finds the toolcache Node first, then the setup-node fallback, corepack, the pnpm cache and the install", () => {
    expect(toolcacheIdx).toBe(0);
    expect(fallbackIdx).toBe(1);
    expect(corepackIdx).toBeGreaterThan(fallbackIdx);
    expect(cacheIdx).toBeGreaterThan(corepackIdx);
    expect(installIdx).toBeGreaterThan(cacheIdx);
  });

  it("calls setup-node (Node 22, SHA-pinned) only when the toolcache had no Node 22", () => {
    const fallback = steps[fallbackIdx];
    expect(fallback.if).toBe("steps.toolcache-node.outputs.found != 'true'");
    expect(fallback.uses).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/);
    expect(fallback.with["node-version"]).toBe("22");
  });

  it("keeps the pnpm-cache setup-node unconditional, on Node 22, same pinned action", () => {
    const cache = steps[cacheIdx];
    expect(cache.if).toBeUndefined();
    expect(cache.uses).toBe(steps[fallbackIdx].uses);
    expect(cache.with["node-version"]).toBe("22");
    expect(cache.with.cache).toBe("pnpm");
    expect(steps[installIdx].run.trim()).toBe("pnpm install --frozen-lockfile");
  });
});

describe("toolcache Node selection, executed (#624)", () => {
  const script = steps[toolcacheIdx].run as string;
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** versions: name -> {arches with a `.complete` marker + node binary}. */
  function run(
    versions: Record<string, { complete?: string[]; binaryOnly?: string[] }>,
    runnerArch = "X64",
  ) {
    const root = mkdtempSync(join(tmpdir(), "r624-toolcache-"));
    dirs.push(root);
    const cache = join(root, "hostedtoolcache");
    for (const [v, spec] of Object.entries(versions)) {
      for (const arch of [...(spec.complete ?? []), ...(spec.binaryOnly ?? [])]) {
        const bin = join(cache, "node", v, arch, "bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "node"), "#!/bin/sh\n");
        chmodSync(join(bin, "node"), 0o755);
      }
      for (const arch of spec.complete ?? []) {
        writeFileSync(join(cache, "node", v, `${arch}.complete`), "");
      }
    }
    const pathFile = join(root, "path");
    const outFile = join(root, "out");
    writeFileSync(pathFile, "");
    writeFileSync(outFile, "");
    const res = spawnSync("bash", ["-c", script], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        RUNNER_ARCH: runnerArch,
        RUNNER_TOOL_CACHE: cache,
        GITHUB_PATH: pathFile,
        GITHUB_OUTPUT: outFile,
      },
      encoding: "utf-8",
    });
    expect(res.status, res.stderr).toBe(0);
    return {
      path: readFileSync(pathFile, "utf-8").trim(),
      output: readFileSync(outFile, "utf-8").trim(),
      cache,
    };
  }

  it("puts the newest complete 22.x (numeric, not lexical order) on PATH", () => {
    const r = run({
      "22.9.0": { complete: ["x64"] },
      "22.23.5": { complete: ["x64"] },
      "22.100.0": { binaryOnly: ["x64"] }, // no .complete: an interrupted download
      "20.19.0": { complete: ["x64"] },
      "24.1.0": { complete: ["x64"] },
    });
    expect(r.path).toBe(join(r.cache, "node", "22.23.5", "x64", "bin"));
    expect(r.output).toBe("found=true");
  });

  it("orders patch versions numerically within a minor", () => {
    const r = run({ "22.23.5": { complete: ["x64"] }, "22.23.10": { complete: ["x64"] } });
    expect(r.path).toBe(join(r.cache, "node", "22.23.10", "x64", "bin"));
  });

  it("uses the runner's arch only", () => {
    const r = run(
      { "22.23.5": { complete: ["x64"] }, "22.30.0": { complete: ["arm64"] } },
      "ARM64",
    );
    expect(r.path).toBe(join(r.cache, "node", "22.30.0", "arm64", "bin"));
  });

  it("falls back to setup-node when no complete Node 22 exists", () => {
    const r = run({ "20.19.0": { complete: ["x64"] }, "22.23.5": { binaryOnly: ["x64"] } });
    expect(r.path).toBe("");
    expect(r.output).toBe("found=false");
  });

  it("falls back on an empty toolcache or an unknown arch", () => {
    expect(run({}).output).toBe("found=false");
    expect(run({ "22.23.5": { complete: ["x64"] } }, "X86").output).toBe("found=false");
  });
});
