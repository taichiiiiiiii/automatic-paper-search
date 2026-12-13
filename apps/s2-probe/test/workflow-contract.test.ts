import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ARXIV_IDS, USER_AGENT } from "../shared/constants.mjs";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const read = (p: string) => readFileSync(`${REPO}${p}`, "utf8");
// biome-ignore lint/suspicious/noExplicitAny: parsed YAML
const wf: any = parse(read(".github/workflows/stage0-s2-probe.yml"));
const raw = read(".github/workflows/stage0-s2-probe.yml");

describe("stage0-s2-probe.yml contract (arm G)", () => {
  it("is workflow_dispatch only", () => {
    expect(Object.keys(wf.on)).toEqual(["workflow_dispatch"]);
  });
  it("top-level permissions are empty; the one job only reads contents", () => {
    expect(wf.permissions).toEqual({});
    const jobs = Object.values(wf.jobs) as Array<{ permissions?: Record<string, string> }>;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.permissions).toEqual({ contents: "read" });
  });
  it("passes the key via env only and never interpolates into run:", () => {
    const job = Object.values(wf.jobs)[0] as {
      env: Record<string, string>;
      steps: Array<{ run?: string }>;
    };
    expect(job.env.PAPERPILOT_S2_API_KEY).toBe("${{ secrets.PAPERPILOT_S2_API_KEY }}");
    for (const s of job.steps) if (s.run) expect(s.run).not.toContain("${{");
  });
  it("has no retry mechanism and no schedule/push trigger", () => {
    for (const word of [
      "nick-fields",
      "retry-action",
      "max_attempts",
      "schedule:",
      "pull_request",
    ]) {
      expect(raw).not.toContain(word);
    }
    expect(raw).toContain("cancel-in-progress: false");
  });
  it("runs exactly the arm-g script, SHA-pinned actions only", () => {
    expect(raw).toContain("node apps/s2-probe/scripts/arm-g.mjs");
    for (const m of raw.matchAll(/uses:\s*(\S+)/g)) expect(m[1]).toMatch(/@[0-9a-f]{40}$/);
  });
  it("is marked throwaway", () => {
    expect(raw).toMatch(/THROWAWAY/);
  });
});

describe("probe data contract", () => {
  it("uses the pipeline User-Agent verbatim", () => {
    const src = read("apps/pipeline/src/collect/runtime/fetch.ts");
    expect(src).toContain(`"${USER_AGENT}"`);
  });
  it("96 distinct fixed arXiv ids", () => {
    expect(ARXIV_IDS).toHaveLength(96);
    expect(new Set(ARXIV_IDS).size).toBe(96);
  });
  it("production deploy workflows do not reference the probe package", () => {
    for (const f of ["pages.yml", "pages-release.yml", "pages-rollback.yml"]) {
      expect(read(`.github/workflows/${f}`)).not.toContain("s2-probe");
    }
  });
});
