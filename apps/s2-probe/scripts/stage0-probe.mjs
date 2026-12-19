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
//      polled every 5 s. If one appears the block is aborted (POST /stop for C,
//      `gh run cancel` on EVERY active stage0 run for G, confirmed completed) and
//      the whole sequence stops (exit 3). SIGINT / SIGTERM / any error also stop
//      C and cancel stage0 runs once G was dispatched (even before its id is
//      known). Unconfirmed stop/cancel -> exit 4. The Worker also stops C by
//      itself when /results was not polled for 30 s (dead-man lease).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeGhOps } from "../shared/gh-ops.mjs";
import {
  makeCleanup,
  makePreflight,
  productionBusy,
  runCArm,
  stopCVerified,
  withCleanup,
} from "../shared/guard.mjs";
import { GUARD_POLL_MS, runGuarded, runSequence } from "../shared/orchestrate.mjs";
import { makeProbe } from "../shared/probe-client.mjs";

const REPO = process.env.PROBE_REPO ?? "taichiiiiiiii/automatic-paper-search";
const WORKFLOW = "stage0-s2-probe.yml";
const REF = process.env.PROBE_REF ?? "develop";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gh = async (...args) =>
  execFileSync("gh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const log = (m) => console.error(`[${new Date().toISOString()}] ${m}`);

const mode = process.argv[2];
if (mode !== "s2" && mode !== "aux") {
  console.error("usage: stage0-probe.mjs s2|aux");
  process.exit(1);
}

const probe = makeProbe({ baseUrl: process.env.PROBE_URL, token: process.env.PROBE_TOKEN });

const ops = makeGhOps({ gh, repo: REPO, workflow: WORKFLOW, ref: REF, sleep, log });
const failures = ops.failures; // unconfirmed cancels / stops -> non-zero exit
const { listRuns } = ops;

const preflight = makePreflight({
  listRuns,
  getMeta: async () => {
    const r = await probe("/results");
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`); // fail closed
    return r.body?.meta;
  },
});
const pollProduction = async () => productionBusy(await listRuns());

const stopC = async () => {
  if (!(await stopCVerified({ probe, sleep, log }))) failures.push("arm C stop unconfirmed");
};
const cleanup = makeCleanup({
  stopC,
  cancelAllG: () => ops.cancelAllStage0(),
  hasG: () => ops.state.dispatched,
});
const abort = async (arm) => {
  log(`aborting arm ${arm}`);
  if (arm === "C") await stopC();
  else await ops.cancelAllStage0();
};

const runC = (kind) => runCArm({ probe, kind, sleep, log });

async function runG() {
  const id = await ops.runG();
  const dir = mkdtempSync(join(tmpdir(), "s2probe-g-"));
  await gh("run", "download", String(id), "-R", REPO, "-n", "arm-g-result", "-D", dir);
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
if (failures.length > 0) {
  for (const f of failures) console.error(`FAILURE: ${f}`);
  exitCode = 4;
}
process.exit(exitCode);
