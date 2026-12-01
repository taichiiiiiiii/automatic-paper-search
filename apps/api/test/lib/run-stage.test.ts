import { describe, expect, it } from "vitest";
import { stageFromJobs } from "../../src/lib/run-stage.js";

const job = (name: string, status: string, conclusion: string | null = null) => ({
  name,
  status,
  conclusion,
});

describe("stageFromJobs (#457)", () => {
  it("is queued before any job exists or while generate waits for a runner", () => {
    expect(stageFromJobs([])).toBe("queued");
    expect(stageFromJobs([job("generate", "queued")])).toBe("queued");
  });

  it("is generate while the generate job runs", () => {
    expect(stageFromJobs([job("generate", "in_progress")])).toBe("generate");
  });

  it("is check from promote to validate", () => {
    expect(stageFromJobs([job("generate", "completed", "success")])).toBe("check");
    expect(
      stageFromJobs([
        job("generate", "completed", "success"),
        job("promote", "completed", "success"),
        job("release / validate", "in_progress"),
      ]),
    ).toBe("check");
  });

  it("is publish from build to record, and after the last job", () => {
    const done = (n: string) => job(n, "completed", "success");
    const upto = ["generate", "promote", "release / validate"].map(done);
    expect(stageFromJobs([...upto, job("release / build", "in_progress")])).toBe("publish");
    expect(
      stageFromJobs(
        [
          ...upto,
          "release / build",
          "release / admit",
          "release / deploy",
          "release / smoke",
          "release / record",
        ].map((n) => (typeof n === "string" ? done(n) : n)),
      ),
    ).toBe("publish");
  });

  it("maps the #602 publish job, and still the old admit/deploy/smoke names", () => {
    const done = (n: string) => job(n, "completed", "success");
    const upto = ["generate", "promote", "release / validate", "release / build"].map(done);
    expect(stageFromJobs([...upto, job("release / publish", "in_progress")])).toBe("publish");
    expect(stageFromJobs([...upto, done("release / publish"), done("release / record")])).toBe(
      "publish",
    );
    // An older run (before #602) with the three separate jobs.
    expect(
      stageFromJobs([
        ...upto,
        done("release / admit"),
        job("release / deploy", "in_progress"),
        job("release / smoke", "queued"),
      ]),
    ).toBe("publish");
    // record is still waited for after the publish job.
    const recordPending = stageFromJobs([...upto, done("release / publish")]);
    expect(recordPending).toBe("publish");
    // Validate still running is "check" even when publish-era names are absent.
    expect(
      stageFromJobs([done("generate"), done("promote"), job("release / validate", "in_progress")]),
    ).toBe("check");
  });

  it("maps the #603 fast-publish job, and passes over it when skipped or absent", () => {
    const done = (n: string) => job(n, "completed", "success");
    const skipped = (n: string) => job(n, "completed", "skipped");
    const upto = ["generate", "promote"].map(done);
    expect(stageFromJobs([...upto, job("release / fast-publish", "in_progress")])).toBe("publish");
    // fast path: validate/build/publish skipped, record running
    expect(
      stageFromJobs([
        ...upto,
        done("release / fast-publish"),
        skipped("release / validate"),
        skipped("release / build"),
        skipped("release / publish"),
        job("release / record", "in_progress"),
      ]),
    ).toBe("publish");
    // full path: fast-publish skipped, validate running
    expect(
      stageFromJobs([
        ...upto,
        skipped("release / fast-publish"),
        job("release / validate", "in_progress"),
      ]),
    ).toBe("check");
  });

  it("ignores the upgrade job and unknown shapes", () => {
    expect(stageFromJobs([job("generate", "in_progress"), job("upgrade", "queued")])).toBe(
      "generate",
    );
    expect(stageFromJobs(null)).toBeNull();
    expect(stageFromJobs("x")).toBeNull();
  });
});
