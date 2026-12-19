// All `gh` calling code of the stage 0 orchestrator, behind an injected
// gh(...args) -> Promise<string> so vitest can drive it. Throwaway (#724).
import { ACTIVE_STATUSES } from "./guard.mjs";

const base = (path) =>
  String(path ?? "")
    .split("/")
    .pop();

export function makeGhOps({
  gh,
  repo,
  workflow,
  ref,
  sleep,
  log = (_m) => {},
  now = Date.now,
  pollMs = 5_000,
  findTries = 30,
  deadlineMs = 25 * 60_000,
  cancelTries = 3,
}) {
  /** dispatched: set BEFORE `gh workflow run`; id: set once the new run is found. */
  const state = { dispatched: false, id: null };
  const failures = [];

  /**
   * All recent runs of the repo (ONE unfiltered call, filtered client-side).
   * ASSUMPTION: per_page=100 (the API maximum, no pagination) is enough. The
   * repo's recent run volume while this probe runs is far below 100 runs, so a
   * fresh stage0 run or a production run cannot fall off the first page. If the
   * repo ever gets >100 runs between two polls this would miss runs.
   */
  async function listRuns() {
    const res = JSON.parse(
      await gh(
        "api",
        `repos/${repo}/actions/runs?per_page=100`,
        "--jq",
        "{r: [.workflow_runs[] | {id, path, status}]}",
      ),
    );
    return res.r.map((r) => ({ id: r.id, path: r.path, status: r.status }));
  }
  const stage0Runs = async () => (await listRuns()).filter((r) => base(r.path) === workflow);
  const activeStage0 = async () =>
    (await stage0Runs()).filter((r) => ACTIVE_STATUSES.includes(r.status));

  /** Snapshot stage0 run ids, dispatch, then pick the id that was not in the snapshot. */
  async function dispatchAndFindId() {
    const before = new Set((await stage0Runs()).map((r) => r.id));
    state.dispatched = true; // BEFORE the dispatch: any failure from here on must cancel
    await gh("workflow", "run", workflow, "-R", repo, "--ref", ref);
    for (let i = 0; i < findTries; i++) {
      await sleep(pollMs);
      const fresh = (await stage0Runs()).filter((r) => !before.has(r.id));
      if (fresh.length > 0) {
        state.id = Math.max(...fresh.map((r) => r.id));
        return state.id;
      }
    }
    throw new Error("dispatched G run not found");
  }

  const viewStatus = async (id) =>
    JSON.parse(await gh("run", "view", String(id), "-R", repo, "--json", "status,conclusion"));

  /**
   * Cancel EVERY active stage0 run (the concurrency group guarantees they are
   * ours) and confirm each reached `completed`; retry the cancel up to 3 times.
   * Never throws. No-op when nothing was dispatched by this process.
   */
  async function cancelAllStage0() {
    if (!state.dispatched) return { ok: true, ids: [] };
    let pending = [];
    // The dispatched run may not be listed yet: keep looking for a while.
    for (let i = 0; i < findTries; i++) {
      try {
        pending = (await activeStage0()).map((r) => r.id);
      } catch (e) {
        log(`!! listing stage0 runs failed: ${e instanceof Error ? e.message : e}`);
      }
      if (pending.length > 0 || state.id !== null) break;
      await sleep(pollMs);
    }
    const all = new Set(pending);
    if (state.id !== null) all.add(state.id);
    if (all.size === 0) {
      // dispatched, but no id and nothing active after the whole lookup window:
      // never report this as a clean cancel (a queued run could still appear).
      const msg =
        "!!!! UNCONFIRMED: dispatched run never observed; check manually: gh run list -w stage0-s2-probe.yml";
      log(msg);
      failures.push(msg);
      return { ok: false, ids: [] };
    }
    let left = [...all];
    for (let attempt = 1; attempt <= cancelTries && left.length > 0; attempt++) {
      for (const id of left) {
        try {
          await gh("run", "cancel", String(id), "-R", repo);
        } catch (e) {
          log(
            `!! gh run cancel ${id} failed (try ${attempt}): ${e instanceof Error ? e.message : e}`,
          );
        }
      }
      await sleep(pollMs);
      const still = [];
      for (const id of left) {
        try {
          if ((await viewStatus(id)).status !== "completed") still.push(id);
        } catch {
          still.push(id);
        }
      }
      left = still;
    }
    const ids = [...all].sort((a, b) => a - b);
    if (left.length > 0) {
      const msg = `!!!! UNCONFIRMED: stage0 G run(s) ${left.join(",")} not confirmed completed after ${cancelTries} cancels; CANCEL MANUALLY (gh run cancel <id>)`;
      log(msg);
      failures.push(msg);
      return { ok: false, ids };
    }
    state.dispatched = false;
    state.id = null;
    return { ok: true, ids };
  }

  /** Dispatch G and wait for it. Returns the run id of a successful run. */
  async function runG() {
    const id = await dispatchAndFindId();
    log(`G run ${id}`);
    const deadline = now() + deadlineMs;
    for (;;) {
      const r = await viewStatus(id);
      if (r.status === "completed") {
        state.dispatched = false;
        state.id = null;
        if (r.conclusion !== "success") throw new Error(`G run ${id} ${r.conclusion}`);
        return id;
      }
      if (now() > deadline) {
        await cancelAllStage0();
        throw new Error(`G run ${id} exceeded its deadline`);
      }
      await sleep(pollMs * 3);
    }
  }

  return { state, failures, listRuns, dispatchAndFindId, cancelAllStage0, runG };
}
