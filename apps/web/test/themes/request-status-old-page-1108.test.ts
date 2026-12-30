// #1108: a page opened before this change reads the new answers with these two
// functions only. The file passes on develop's own lib too (the PR links the
// run): every new answer moves the old bar, or ends the old wait.
import { describe, expect, it } from "vitest";
import { failureFromRun, stepForStage } from "../../lib/themes-request";

const run = (status: string, conclusion: string | null, stage: string | null, more = {}) =>
  JSON.parse(JSON.stringify({ status, conclusion, stage, notice: null, ...more }));

const ANSWERS: Array<[string, unknown, string | null, string | null]> = [
  ["accepted", run("queued", null, "queued"), "queue", null],
  ["building", run("in_progress", null, "generate"), "generate", null],
  ["verified", run("in_progress", null, "check"), "commit", null],
  ["applying", run("in_progress", null, "publish"), "publish", null],
  ["visible", run("completed", "success", "publish"), "publish", null],
  ["rebuilding", run("in_progress", null, null, { notice: "rebuilding" }), null, null],
  ["stopped", run("in_progress", null, "publish", { notice: "publish_stopped" }), "publish", null],
  [
    "same theme",
    run("completed", "cancelled", null, { notice: "same_theme", theme: "vit" }),
    null,
    "生成が中止されました",
  ],
  [
    "not public",
    run("completed", "cancelled", null, { notice: "not_public" }),
    null,
    "生成が中止されました",
  ],
  ["failed", run("completed", "failure", null), null, "生成に失敗しました"],
];

describe("#1108: an old page and the new answers", () => {
  it.each(ANSWERS)("%s", (_name, answer, step, title) => {
    const got = answer as Parameters<typeof failureFromRun>[0];
    expect(stepForStage(got?.stage)).toBe(step);
    const failure = failureFromRun(got);
    expect(failure?.title ?? null).toBe(title);
    if (failure) expect(failure.runUrl).toBe("");
  });
});
