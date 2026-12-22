/**
 * #849 (design 56 stage 2 acceptance (1)): the snapshot ARCHIVE path end to
 * end through the REAL CLIs.
 *
 *   B  capture with a pinned clock (`--now`) on the recorded fixtures
 *   P  pack the snapshot into one tar.gz (sha256)
 *   R  `snapshotReplayCli.ts` (the runner half): verify + unpack + replay
 *      with NO fixtures behind it → byte-identical lineage, no request
 *   W  `containerRunCli.ts` (the Container half) in snapshot mode against a
 *      local stand-in for the run-result host: GET /v1/snapshot, replay,
 *      PUT the outputs, POST the summary with `restore` → the uploaded
 *      lineage is byte-identical too; the wrapper's own PAPERPILOT_RUN_* env
 *      is not a flag difference
 *   X  a wrong sha256 → restore fails, exit 2, no CLI run
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packSnapshot } from "../../src/lineage/shared/snapshotArchive.js";
import { type CliRun, describeRun, runCli } from "./support/runCli.js";
import { createSandbox, type Sandbox } from "./support/sandbox.js";
import { THEME_ARGS, THEME_DIR } from "./support/scenarios.js";

const LINEAGE = `${THEME_DIR}/lineage.json`;
const FIXTURES = ["theme-s2-counts", "theme-http"];
const NOW = "2026-12-24T00:00:00Z";
const ARGS = [...THEME_ARGS, "--now", NOW];

function themeSandbox(): Sandbox {
  return createSandbox({
    copyData: [THEME_DIR, "data/published/identity-aliases-v1.json"],
    files: { "data/published/conferences.json": [] },
  });
}

interface Stand {
  server: Server;
  url: string;
  gets: number;
  outputs: Map<string, Buffer>;
  summary: Record<string, unknown> | null;
}

/** A local stand-in for the run-result host (the RunResult entrypoint). */
function standIn(archive: Buffer): Promise<Stand> {
  const stand: Stand = {
    server: createServer(),
    url: "",
    gets: 0,
    outputs: new Map(),
    summary: null,
  };
  stand.server.on("request", (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.method === "GET" && req.url === "/v1/snapshot") {
        stand.gets += 1;
        res.writeHead(200, { "content-length": String(archive.length) });
        res.end(archive);
      } else if (req.method === "PUT" && req.url?.startsWith("/v1/output/")) {
        stand.outputs.set(req.url.slice("/v1/output/".length), body);
        res.writeHead(201, { "content-type": "application/json" });
        res.end("{}");
      } else if (req.method === "POST" && req.url === "/v1/summary") {
        stand.summary = JSON.parse(body.toString("utf-8")) as Record<string, unknown>;
        res.writeHead(204);
        res.end();
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  return new Promise((done) => {
    stand.server.listen(0, "127.0.0.1", () => {
      const port = (stand.server.address() as AddressInfo).port;
      stand.url = `http://127.0.0.1:${port}/v1/summary`;
      done(stand);
    });
  });
}

/** The wrapper as the Container runs it: no fixture layer at all (any real
 * request would be a replay miss, exit 7). */
function runWrapper(sb: Sandbox, env: Record<string, string>): Promise<CliRun> {
  const entry = join(sb.root, "apps/pipeline/src/lineage/theme/containerRunCli.ts");
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", entry, ...ARGS], {
      cwd: sb.root,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        TMPDIR: process.env.TMPDIR ?? "/tmp",
        LANG: "C.UTF-8",
        TZ: "UTC",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      done({ code: code ?? (signal ? 137 : 1), stdout, stderr, requests: [] });
    });
  });
}

describe("theme snapshot archive: capture -> pack -> replay on the runner and through the wrapper (#849)", () => {
  const boxes: Sandbox[] = [];
  const stands: Stand[] = [];
  let snap: string;
  let capture: CliRun;
  let replay: CliRun;
  let wrapper: CliRun;
  let badSha: CliRun;
  let bytesB: string;
  let bytesR: string;
  let packed: ReturnType<typeof packSnapshot>;
  let report: Record<string, unknown>;
  let stand: Stand;
  let badStand: Stand;

  beforeAll(async () => {
    const b = themeSandbox();
    const r = themeSandbox();
    const w = themeSandbox();
    const x = themeSandbox();
    boxes.push(b, r, w, x);
    snap = b.path("..", "snapshot");
    capture = await runCli(b, "lineage/theme/cli.ts", ARGS, {
      fixtures: FIXTURES,
      env: { PAPERPILOT_OFFLINE_CAPTURE: snap },
    });
    bytesB = readFileSync(b.path(LINEAGE), "utf8");

    packed = packSnapshot(snap);
    const archive = b.path("..", "snapshot.tar.gz");
    writeFileSync(archive, packed.bytes);

    const reportPath = r.path("..", "replay-report.json");
    replay = await runCli(
      r,
      "lineage/theme/snapshotReplayCli.ts",
      ["--archive", archive, "--sha256", packed.sha256, "--report", reportPath, "--", ...ARGS],
      // The wrapper-only variables must not count as a flag difference.
      { env: { PAPERPILOT_RUN_RESULT_URL: "http://run-result.paperpilot.internal/v1/summary" } },
    );
    bytesR = readFileSync(r.path(LINEAGE), "utf8");
    report = JSON.parse(readFileSync(reportPath, "utf8")) as Record<string, unknown>;

    stand = await standIn(packed.bytes);
    stands.push(stand);
    wrapper = await runWrapper(w, {
      PAPERPILOT_RUN_RESULT_URL: stand.url,
      PAPERPILOT_RUN_SNAPSHOT_SHA256: packed.sha256,
    });

    badStand = await standIn(packed.bytes);
    stands.push(badStand);
    badSha = await runWrapper(x, {
      PAPERPILOT_RUN_RESULT_URL: badStand.url,
      PAPERPILOT_RUN_SNAPSHOT_SHA256: "0".repeat(64),
    });
  }, 600_000);
  afterAll(() => {
    for (const s of stands) s.server.close();
    for (const sb of boxes) sb.cleanup();
  });

  it("captures with the pinned clock", () => {
    expect(capture.code, describeRun(capture)).toBe(0);
    const manifest = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    expect(manifest.complete).toBe(true);
    expect(manifest.clock).toBe("2026-12-24T00:00:00.000Z");
    expect(manifest.run.argv).toMatchObject({ now: NOW, output: null, resultJson: null });
    const generatedAt = (JSON.parse(bytesB) as { meta: { generated_at: string } }).meta
      .generated_at;
    expect(Date.parse(generatedAt)).toBe(Date.parse(NOW));
  });

  it("the runner replay of the ARCHIVE is byte-identical, sends nothing, reports the restore time", () => {
    expect(replay.code, describeRun(replay)).toBe(0);
    expect(replay.requests).toEqual([]);
    expect(bytesR).toBe(bytesB);
    expect(report).toMatchObject({ sha256: packed.sha256, exitCode: 0, files: packed.files });
    expect(typeof report.restoreMs).toBe("number");
    expect(replay.stderr).toMatch(/offline replay: \d+ request\(s\) served/);
  });

  it("the Container wrapper restores over the run-result host and uploads identical bytes", () => {
    expect(wrapper.code, describeRun(wrapper)).toBe(0);
    expect(stand.gets).toBe(1);
    expect(stand.outputs.get("lineage.json")?.toString("utf8")).toBe(bytesB);
    expect(stand.summary).toMatchObject({ exitCode: 0, status: "ok" });
    expect(typeof stand.summary?.restore).toBe("number");
    expect(wrapper.stdout).toMatch(/PAPERPILOT_RUN_RESTORE \{"ms":\d+/);
    expect(wrapper.stderr).not.toMatch(/differs from the capture/);
  });

  it("a wrong sha256 ends the run with exit 2 before the CLI starts", () => {
    expect(badSha.code, describeRun(badSha)).toBe(2);
    expect(badSha.stderr).toMatch(/snapshot restore failed: .*does not match/);
    expect(badStand.outputs.size).toBe(0);
    expect(badStand.summary).toMatchObject({ exitCode: 2, restore: null, nodes: null });
  });
});
