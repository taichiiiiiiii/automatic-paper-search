// Port of paperpilot/tests/viewer/test_theme_request_progress.mjs onto
// lib/themes-request.ts's exported pure functions (no VM/source-text
// extraction needed here -- these are plain TS exports).
import { describe, expect, it } from "vitest";
import {
  failureFromRun,
  PROGRESS_STEP_LABELS,
  PROGRESS_STEPS,
  progressPercentFor,
  REQUEST_ID_RE,
  safeRunUrl,
  statusUrlForRequest,
} from "../../lib/themes-request";

describe("PROGRESS_STEPS contract", () => {
  it('is an array with at least 3 entries including "ready"', () => {
    expect(Array.isArray(PROGRESS_STEPS)).toBe(true);
    expect(PROGRESS_STEPS.length).toBeGreaterThanOrEqual(3);
    expect(PROGRESS_STEPS).toContain("ready");
  });

  it("PROGRESS_STEP_LABELS has exactly one label per step, in the same order (anti PR-#229-drift guard)", () => {
    expect(Object.keys(PROGRESS_STEP_LABELS)).toEqual([...PROGRESS_STEPS]);
    for (const step of PROGRESS_STEPS) {
      expect(typeof PROGRESS_STEP_LABELS[step]).toBe("string");
      expect(PROGRESS_STEP_LABELS[step].length).toBeGreaterThan(0);
    }
  });
});

describe("progressPercentFor", () => {
  it("dispatch is at 0%", () => {
    expect(progressPercentFor("dispatch")).toBe(0);
  });

  it("ready is at 100%", () => {
    expect(progressPercentFor("ready")).toBe(100);
  });

  it("queue is strictly between 0 and 100", () => {
    const v = progressPercentFor("queue");
    expect(v).toBeGreaterThan(0);
    expect(v).toBeLessThan(100);
  });

  it("percent increases monotonically across PROGRESS_STEPS", () => {
    for (let i = 1; i < PROGRESS_STEPS.length; i++) {
      const prev = progressPercentFor(PROGRESS_STEPS[i - 1]!);
      const cur = progressPercentFor(PROGRESS_STEPS[i]!);
      expect(cur).toBeGreaterThan(prev);
    }
  });

  it("an unknown step falls back to 0% (defensive)", () => {
    expect(progressPercentFor("unknown-step")).toBe(0);
  });
});

describe("request ID polling", () => {
  const requestId = "theme-123e4567-e89b-42d3-a456-426614174000";

  it("accepts the generated request ID format", () => {
    expect(REQUEST_ID_RE.test(requestId)).toBe(true);
  });

  it("builds the status URL from request_id and normalises a trailing slash", () => {
    expect(statusUrlForRequest("https://worker.example/", requestId)).toBe(
      `https://worker.example/api/themes/status?request_id=${requestId}`,
    );
  });

  it("a malformed request ID cannot trigger status polling", () => {
    expect(statusUrlForRequest("https://worker.example", "bad")).toBeNull();
  });

  it("a line-terminated request ID cannot trigger status polling", () => {
    expect(statusUrlForRequest("https://worker.example", `${requestId}\n`)).toBeNull();
  });

  it("a missing API base disables status polling", () => {
    expect(statusUrlForRequest("", requestId)).toBeNull();
  });
});

describe("failureFromRun", () => {
  it("null/undefined run -> null", () => {
    expect(failureFromRun(null)).toBeNull();
    expect(failureFromRun(undefined)).toBeNull();
  });

  it("queued / in_progress -> null (still in flight)", () => {
    expect(failureFromRun({ status: "queued" })).toBeNull();
    expect(failureFromRun({ status: "in_progress" })).toBeNull();
  });

  it("completed/success -> null (manifest poll handles success)", () => {
    expect(failureFromRun({ status: "completed", conclusion: "success" })).toBeNull();
  });

  it("failure conclusion -> a failure object with title/message/runUrl", () => {
    const failure = failureFromRun({
      status: "completed",
      conclusion: "failure",
      html_url: "https://github.com/owner/repo/actions/runs/123",
    });
    expect(failure).not.toBeNull();
    expect(failure?.title.length).toBeGreaterThan(0);
    expect(failure?.message.length).toBeGreaterThan(0);
    expect(failure?.runUrl).toBe("https://github.com/owner/repo/actions/runs/123");
  });

  it("cancelled conclusion with no html_url -> empty-string runUrl (no broken link)", () => {
    const cancelled = failureFromRun({ status: "completed", conclusion: "cancelled" });
    expect(cancelled).not.toBeNull();
    expect(cancelled?.runUrl).toBe("");
  });

  it("timed_out conclusion mentions timeout (i18n smoke)", () => {
    const timedOut = failureFromRun({
      status: "completed",
      conclusion: "timed_out",
      html_url: "https://x/run/9",
    });
    expect(timedOut?.title).toContain("タイムアウト");
  });

  it("unknown conclusion (e.g. neutral) -> null (don't surface fake failures)", () => {
    expect(failureFromRun({ status: "completed", conclusion: "neutral" })).toBeNull();
  });
});

describe("safeRunUrl", () => {
  it("rejects javascript: scheme", () => {
    expect(safeRunUrl("javascript:alert(1)")).toBeNull();
  });

  it("rejects http: (non-https) github.com", () => {
    expect(safeRunUrl("http://github.com/owner/repo/actions/runs/1")).toBeNull();
  });

  it("rejects a lookalike path on the wrong host", () => {
    expect(safeRunUrl("https://evil.test/github.com")).toBeNull();
  });

  it("rejects github.com appearing only in the query string", () => {
    expect(safeRunUrl("https://evil.test/?u=github.com")).toBeNull();
  });

  it("rejects github.com as a subdomain prefix of another host", () => {
    expect(safeRunUrl("https://github.com.evil.test/")).toBeNull();
  });

  it("rejects an unparseable string", () => {
    expect(safeRunUrl("not a url")).toBeNull();
  });

  it("rejects empty/null/undefined", () => {
    expect(safeRunUrl("")).toBeNull();
    expect(safeRunUrl(null)).toBeNull();
    expect(safeRunUrl(undefined)).toBeNull();
  });

  it("passes through a valid https://github.com/... run URL unchanged", () => {
    const validRunUrl = "https://github.com/owner/repo/actions/runs/1";
    expect(safeRunUrl(validRunUrl)).toBe(validRunUrl);
  });
});

describe("real progress (#457)", () => {
  it("maps the Worker's stage to a panel step", async () => {
    const { stepForStage } = await import("../../lib/themes-request");
    expect(stepForStage("queued")).toBe("queue");
    expect(stepForStage("generate")).toBe("generate");
    expect(stepForStage("check")).toBe("commit");
    expect(stepForStage("publish")).toBe("publish");
    expect(stepForStage("zzz")).toBeNull();
    expect(stepForStage(undefined)).toBeNull();
  });

  it("the bar moves with time in a step but never reaches the next step", async () => {
    const { progressPercentAt } = await import("../../lib/themes-request");
    const steps = ["queue", "generate", "commit", "publish"] as const;
    for (const s of steps) {
      const early = progressPercentAt(s, 0);
      const late = progressPercentAt(s, 60 * 60_000);
      expect(late).toBeGreaterThan(early);
      expect(late).toBeLessThan(100);
    }
    // a long wait in one step stays below the next step's start
    expect(progressPercentAt("generate", 3_600_000)).toBeLessThan(progressPercentAt("commit", 0));
    expect(progressPercentAt("commit", 3_600_000)).toBeLessThan(progressPercentAt("publish", 0));
    expect(progressPercentAt("publish", 3_600_000)).toBeLessThan(100);
    expect(progressPercentAt("ready", 0)).toBe(100);
    expect(progressPercentAt("unknown", 5)).toBe(0);
  });

  it("uses the measured typical durations of a new field on Cloudflare (#1108)", async () => {
    const { typicalStepMs } = await import("../../lib/themes-request");
    expect(typicalStepMs("dispatch")).toBe(5_000);
    expect(typicalStepMs("queue")).toBe(5_000);
    expect(typicalStepMs("generate")).toBe(4 * 60_000);
    expect(typicalStepMs("commit")).toBe(30_000);
    expect(typicalStepMs("publish")).toBe(5 * 60_000);
    expect(typicalStepMs("zzz")).toBeNull();
  });

  it("is monotone in time and across steps, and never goes backwards (#665)", async () => {
    const { progressPercentAt, PROGRESS_STEPS } = await import("../../lib/themes-request");
    const times = [0, 1_000, 5_000, 30_000, 70_000, 110_000, 150_000, 6 * 60_000, 3_600_000];
    let prevMax = -1;
    for (const s of PROGRESS_STEPS) {
      const vals = times.map((t) => progressPercentAt(s, t));
      vals.forEach((v, i) => {
        if (i > 0) expect(v).toBeGreaterThanOrEqual(vals[i - 1] ?? 0);
      });
      // entering a step never shows less than the longest wait in the previous one
      expect(progressPercentAt(s, 0)).toBeGreaterThan(prevMax);
      prevMax = progressPercentAt(s, 3_600_000);
    }
    expect(progressPercentAt("generate", -5_000)).toBe(progressPercentAt("generate", 0));
  });

  it("keeps moving through the long publish step of a measured run (#1108)", async () => {
    const { progressPercentAt } = await import("../../lib/themes-request");
    // Knowledge Graph Embedding (2026-12-31): 306 s to the publishing commit,
    // then 496 s until the page was live.
    const g60 = progressPercentAt("generate", 60_000);
    const g300 = progressPercentAt("generate", 300_000);
    expect(g60).toBeGreaterThan(12);
    expect(g300 - g60).toBeGreaterThan(10);
    expect(g300).toBeLessThan(41.5);
    // Every minute of the publish step is visible: it used to sit at 97.5 % from
    // the fourth minute on.
    for (let min = 1; min <= 8; min += 1) {
      const step =
        progressPercentAt("publish", min * 60_000) -
        progressPercentAt("publish", (min - 1) * 60_000);
      expect(step, `minute ${min}`).toBeGreaterThan(1);
    }
    expect(progressPercentAt("publish", 496_000)).toBeGreaterThan(80);
    expect(progressPercentAt("publish", 496_000)).toBeLessThan(95);
    // A request GitHub takes over: generate 508 s (run 47628731415) still waits
    // below the next step, and a 92 s check step does not stall at its start.
    expect(progressPercentAt("generate", 508_000)).toBeLessThan(41.5);
    expect(progressPercentAt("commit", 92_000)).toBeGreaterThan(45);
    // queue/dispatch take ~5 s: done well before the next step starts
    expect(progressPercentAt("queue", 5_000)).toBeGreaterThan(6);
  });
});
