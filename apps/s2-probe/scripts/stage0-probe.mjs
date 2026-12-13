#!/usr/bin/env node
// Local orchestrator for design 56 stage 0 (Issue #724). Throwaway.
//
//   node apps/s2-probe/scripts/stage0-probe.mjs s2    # G,C,G,C,G,C (about 30 min)
//   node apps/s2-probe/scripts/stage0-probe.mjs aux   # C only: arxiv (6 pages) then openalex (36)
//
// Env: PROBE_URL (https://paperpilot-s2-probe.<subdomain>.workers.dev),
//      PROBE_TOKEN (bearer; never printed). Needs `gh` logged in (read the
//      run state, dispatch stage0-s2-probe.yml). It never calls S2 itself;
//      the two arms send. Arms never overlap: C starts only after the G run
//      has completed, G is dispatched only after C reports done.
//      Guard: before EVERY block a preflight checks for production S2/arXiv runs,
//      a live stage0 G run and a running C; during a block production runs are
//      polled every 10 s. If one appears the block is aborted (POST /stop for C,
//      `gh run cancel` for G) and the whole sequence stops (exit 3). SIGINT /
//      SIGTERM / any error also stop C and cancel the G run this process started.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTIVE_STATUSES,
  makeCleanup,
  makePreflight,
  productionBusy,
  runCArm,
  withCleanup,
} from "../shared/guard.mjs";
import { GUARD_POLL_MS, runGuarded, runSequence } from "../shared/orchestrate.mjs";
import { makeProbe } from "../shared/probe-client.mjs";

const REPO = process.env.PROBE_REPO ?? "taichiiiiiiii/automatic-paper-search";
const WORKFLOW = "stage0-s2-probe.yml";
const REF = process.env.PROBE_REF ?? "develop";
const G_DEADLINE_MS = 25 * 60_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" });
const log = (m) => console.error(`[${new Date().toISOString()}] ${m}`);

const mode = process.argv[2];
if (mode !== "s2" && mode !== "aux") {
  console.error("usage: stage0-probe.mjs s2|aux");
  process.exit(1);
}

const probe = makeProbe({ baseUrl: process.env.PROBE_URL, token: process.env.PROBE_TOKEN });

/** Active (not finished) runs of this repo, any workflow. */
async function listRuns() {
  const out = [];
  for (const status of ACTIVE_STATUSES) {
    const res = JSON.parse(
      gh(
        "api",
        `repos/${REPO}/actions/runs?status=${status}&per_page=100`,
        "--jq",
        "{r: .workflow_runs}",
      ),
    );
    for (const r of res.r) out.push({ id: r.id, path: r.path, status: r.status });
  }
  return out;
}

const preflight = makePreflight({
  listRuns,
  getMeta: async () => (await probe("/results")).body?.meta,
});
const pollProduction = async () => productionBusy(await listRuns());

let gRun = null; // id of the G run started by THIS process (null when none live)
const cancelG = async (id) => gh("run", "cancel", String(id), "-R", REPO);
const cleanup = makeCleanup({
  stopC: () => probe("/stop", "POST"),
  cancelG,
  getGRun: () => gRun,
});
const abort = async (arm) => {
  log(`aborting arm ${arm}`);
  if (arm === "C") await probe("/stop", "POST");
  else if (gRun !== null) await cancelG(gRun);
};

const runC = (kind) => runCArm({ probe, kind, sleep, log });

async function runG() {
  const since = new Date(Date.now() - 5_000).toISOString();
  gh("workflow", "run", WORKFLOW, "-R", REPO, "--ref", REF);
  let id = null;
  for (let i = 0; i < 30 && id === null; i++) {
    await sleep(5_000);
    const runs = JSON.parse(
      gh(
        "run",
        "list",
        "-R",
        REPO,
        "--workflow",
        WORKFLOW,
        "--event",
        "workflow_dispatch",
        "--json",
        "databaseId,createdAt",
        "-L",
        "5",
      ),
    );
    id = runs.find((r) => r.createdAt >= since)?.databaseId ?? null;
  }
  if (id === null) throw new Error("dispatched G run not found");
  gRun = id;
  log(`G run ${id}`);
  const deadline = Date.now() + G_DEADLINE_MS;
  for (;;) {
    const r = JSON.parse(gh("run", "view", String(id), "-R", REPO, "--json", "status,conclusion"));
    if (r.status === "completed") {
      gRun = null;
      if (r.conclusion !== "success") throw new Error(`G run ${id} ${r.conclusion}`);
      break;
    }
    if (Date.now() > deadline) {
      await cancelG(id);
      throw new Error(`G run ${id} exceeded its deadline`);
    }
    await sleep(15_000);
  }
  const dir = mkdtempSync(join(tmpdir(), "s2probe-g-"));
  gh("run", "download", String(id), "-R", REPO, "-n", "arm-g-result", "-D", dir);
  const file = readdirSync(dir).find((f) => f.endsWith(".json"));
  return JSON.parse(readFileSync(join(dir, file), "utf8"));
}

let exitCode = 0;
await withCleanup(async () => {
  if (mode === "s2") {
    const out = await runSequence({
      preflight,
      poll: pollProduction,
      abort,
      runG,
      runC: () => runC("s2"),
      sleep,
      log,
    });
    console.log(out.table);
    console.log(
      JSON.stringify(
        { blocks: out.blocks, pairs: out.pairs, aborted: out.aborted, judgement: out.judgement },
        null,
        2,
      ),
    );
    if (out.aborted) exitCode = 3;
  } else {
    const result = {};
    for (const kind of ["arxiv", "openalex"]) {
      const busy = await preflight();
      if (busy.length > 0) {
        console.error(`refusing to start ${kind}: ${busy.join(", ")}`);
        exitCode = 2;
        break;
      }
      const res = await runGuarded({
        arm: "C",
        run: () => runC(kind),
        poll: pollProduction,
        abort,
        pollSleep: sleep,
        pollMs: GUARD_POLL_MS,
      });
      if (res.aborted) {
        console.error(`aborted ${kind}: ${res.reason}`);
        exitCode = 3;
        break;
      }
      const r = res.value;
      result[kind] = {
        summary: r.summary,
        rows: r.rows.map(({ id, status, durationMs, startedAt, headers, error }) => ({
          id,
          status,
          durationMs,
          startedAt,
          headers,
          error,
        })),
      };
    }
    console.log(JSON.stringify(result, null, 2));
  }
}, cleanup);
process.exit(exitCode);
