/**
 * #791 (design 57 §9.3/§15, stage 3 PR3c): the THROWAWAY queue experiment
 * must never touch the production queue. Delete with the two workflows.
 *
 * - dispatch-only (the callee is workflow_call only), no schedule/push;
 * - only test concurrency groups (`exp791-*`), never
 *   `paperpilot-pages-production` or a `pages-release-caller-*` group;
 * - the callee mirrors pages-release.yml's queue shape (workflow-level
 *   FIFO, `queue: max`, no cancel) and the caller job mirrors the
 *   theme-on-demand `release` job (job-level, `queue: max`, no cancel);
 * - github.token only: no `secrets.*`, the only permission anywhere is the
 *   orchestrator's `actions: write`; no checkout, no wrangler.
 */
import { describe, expect, it } from "vitest";
import { jobsOf, readWorkflow, readWorkflowRawText } from "./helpers.js";

const FILES = ["exp-791-pages-queue.yml", "exp-791-release.yml"];

describe("#791 queue experiment stays off the production queue", () => {
  it("triggers: workflow_dispatch (orchestrator/caller) and workflow_call (callee) only", () => {
    expect(Object.keys(readWorkflow("exp-791-pages-queue.yml").on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(readWorkflow("exp-791-release.yml").on)).toEqual(["workflow_call"]);
  });

  it("only exp791-* concurrency groups, shaped like the production ones", () => {
    const callee = readWorkflow("exp-791-release.yml");
    expect(callee.concurrency).toEqual({
      group: "exp791-pages-production",
      "cancel-in-progress": false,
      queue: "max",
    });
    // same keys as the production callee's concurrency
    expect(Object.keys(callee.concurrency).sort()).toEqual(
      Object.keys(readWorkflow("pages-release.yml").concurrency).sort(),
    );
    const doc = readWorkflow("exp-791-pages-queue.yml");
    expect(doc.concurrency).toBeUndefined();
    const jobs = new Map(jobsOf(doc));
    const release = jobs.get("release")!;
    expect(release.uses).toBe("./.github/workflows/exp-791-release.yml");
    expect(release.concurrency["cancel-in-progress"]).toBe(false);
    expect(release.concurrency.queue).toBe("max");
    expect(release.concurrency.group).toMatch(/^exp791-caller-\$\{\{/);
    expect(jobs.get("orchestrate")!.concurrency.group).toBe("exp791-orchestrator");
    for (const f of FILES) {
      // comments may name the production group they stand for; code may not
      const code = readWorkflowRawText(f)
        .split("\n")
        .filter((l) => !l.trim().startsWith("#"))
        .join("\n");
      expect(code, f).not.toMatch(/paperpilot-pages-production|pages-release-caller-/);
    }
  });

  it("github.token only; actions: write on the orchestrator is the only permission", () => {
    for (const f of FILES) {
      const doc = readWorkflow(f);
      const raw = readWorkflowRawText(f);
      expect(doc.permissions, f).toEqual({});
      expect(raw, f).not.toMatch(/secrets\.|actions\/checkout|wrangler|secrets: inherit/);
      for (const [id, j] of jobsOf(doc)) {
        const want =
          f === "exp-791-pages-queue.yml" && id === "orchestrate" ? { actions: "write" } : {};
        expect(j.permissions, `${f} / ${id}`).toEqual(want);
      }
    }
  });

  it("the orchestrator only dispatches this experiment's own workflow", () => {
    const raw = readWorkflowRawText("exp-791-pages-queue.yml");
    expect(raw).toMatch(/WF: exp-791-pages-queue\.yml/);
    for (const m of raw.matchAll(/gh workflow run ("?\$?[A-Za-z0-9_.-]+"?)/g)) {
      expect(m[1]).toBe('"$WF"');
    }
  });
});
