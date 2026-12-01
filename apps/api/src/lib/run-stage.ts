// #457: the coarse stage of a running theme-on-demand run, from its jobs.
//
// The page shows what is really happening instead of a timer. Only the job
// names and states are read (no logs, no actor); the stage names are the
// public vocabulary of the progress bar, not internal job names.

export type RunStage = "queued" | "generate" | "check" | "publish";

// Job order of theme-on-demand.yml (the `upgrade` job after publication is
// not part of the wait). An entry lists every name its job has had: #602
// folded `release / admit`, `release / deploy` and `release / smoke` into
// `release / publish`; the old names still map so older runs keep a stage.
// `optional` entries may be absent (older runs): then they are passed over.
const ORDER: ReadonlyArray<{ names: readonly string[]; stage: RunStage; optional?: true }> = [
  { names: ["generate"], stage: "generate" },
  { names: ["promote"], stage: "check" },
  // #603: the data-only fast path (skipped on every other release).
  { names: ["release / fast-publish"], stage: "publish", optional: true },
  { names: ["release / validate"], stage: "check" },
  { names: ["release / build"], stage: "publish" },
  {
    names: ["release / publish", "release / admit", "release / deploy", "release / smoke"],
    stage: "publish",
  },
  { names: ["release / record"], stage: "publish" },
];

interface JobLike {
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
}

/** The stage of the first job (in workflow order) that has not finished.
 * No job started yet -> "queued"; every known job finished -> "publish"
 * (the page then waits for the manifest). Unknown shapes -> null. */
export function stageFromJobs(jobs: unknown): RunStage | null {
  if (!Array.isArray(jobs)) return null;
  const byName = new Map<string, JobLike>();
  for (const j of jobs as JobLike[]) {
    if (j && typeof j.name === "string") byName.set(j.name, j);
  }
  if (byName.size === 0) return "queued";
  const generate = byName.get("generate");
  if (generate && generate.status === "queued") return "queued";
  for (const { names, stage, optional } of ORDER) {
    const present = names.map((n) => byName.get(n)).filter((j) => j !== undefined);
    if (present.length === 0) {
      if (optional) continue;
      return stage; // not created yet: the previous job just finished
    }
    if (present.some((j) => j.status !== "completed")) return stage;
  }
  return "publish";
}
