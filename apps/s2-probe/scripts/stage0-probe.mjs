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
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSequence } from "../shared/orchestrate.mjs";

const REPO = process.env.PROBE_REPO ?? "taichiiiiiiii/automatic-paper-search";
const WORKFLOW = "stage0-s2-probe.yml";
const REF = process.env.PROBE_REF ?? "develop";
// Workflows that send to S2 / arXiv with the production key.
const BUSY_WORKFLOWS = [
  "theme-on-demand.yml",
  "regen-themes.yml",
  "regen-retry.yml",
  "conference-lineage-regen.yml",
  "conference-on-demand.yml",
  "conference-watch.yml",
  "collect-weekly.yml",
  "collect-daily-watch.yml",
  "theme-feeds.yml",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" });
const log = (m) => console.error(`[${new Date().toISOString()}] ${m}`);

function busyRuns() {
  const busy = [];
  for (const wf of BUSY_WORKFLOWS) {
    for (const status of ["in_progress", "queued"]) {
      const out = JSON.parse(
        gh(
          "run",
          "list",
          "-R",
          REPO,
          "--workflow",
          wf,
          "--status",
          status,
          "--json",
          "databaseId",
          "-L",
          "5",
        ),
      );
      for (const r of out) busy.push(`${wf}#${r.databaseId}`);
    }
  }
  return busy;
}

function probe(path, method = "GET") {
  const base = process.env.PROBE_URL;
  const token = process.env.PROBE_TOKEN;
  if (!base || !token) throw new Error("PROBE_URL and PROBE_TOKEN are required");
  return fetch(new URL(path, base), {
    method,
    headers: { authorization: `Bearer ${token}` },
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
}

async function runC(kind) {
  const started = await probe(`/start?arm=C&kind=${kind}`, "POST");
  if (started.status !== 202)
    throw new Error(`C start failed: ${started.status} ${JSON.stringify(started.body)}`);
  for (;;) {
    await sleep(kind === "arxiv" ? 15_000 : 10_000);
    const r = await probe("/results");
    const state = r.body?.meta?.state;
    if (state === "done" || state === "stopped") return r.body;
  }
}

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
  log(`G run ${id}`);
  for (;;) {
    const r = JSON.parse(gh("run", "view", String(id), "-R", REPO, "--json", "status,conclusion"));
    if (r.status === "completed") {
      if (r.conclusion !== "success") throw new Error(`G run ${id} ${r.conclusion}`);
      break;
    }
    await sleep(15_000);
  }
  const dir = mkdtempSync(join(tmpdir(), "s2probe-g-"));
  gh("run", "download", String(id), "-R", REPO, "-n", "arm-g-result", "-D", dir);
  const file = readdirSync(dir).find((f) => f.endsWith(".json"));
  return JSON.parse(readFileSync(join(dir, file), "utf8"));
}

const mode = process.argv[2];
const busy = busyRuns();
if (busy.length > 0) {
  console.error(`refusing to start: production runs in progress: ${busy.join(", ")}`);
  process.exit(2);
}
if (mode === "s2") {
  const out = await runSequence({ runG, runC: () => runC("s2"), sleep, log });
  console.log(out.table);
  console.log(
    JSON.stringify({ blocks: out.blocks, pairs: out.pairs, judgement: out.judgement }, null, 2),
  );
} else if (mode === "aux") {
  const result = {};
  for (const kind of ["arxiv", "openalex"]) {
    const r = await runC(kind);
    result[kind] = {
      summary: r.summary,
      rows: r.rows.map(({ id, status, durationMs, headers, error }) => ({
        id,
        status,
        durationMs,
        headers,
        error,
      })),
    };
  }
  console.log(JSON.stringify(result, null, 2));
} else {
  console.error("usage: stage0-probe.mjs s2|aux");
  process.exit(1);
}
