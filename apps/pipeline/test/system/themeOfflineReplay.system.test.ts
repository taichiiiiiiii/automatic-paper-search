/**
 * #758 (design 56 stage 2 acceptance (1)): capture -> offline replay round
 * trip through the REAL theme CLI.
 *
 *   A  normal run on the recorded fixtures (`theme-s2-counts`, `theme-http`)
 *   B  the same run with PAPERPILOT_OFFLINE_CAPTURE=<snap>
 *   C  PAPERPILOT_OFFLINE_REPLAY=<snap> with NO fixtures behind it
 *   D  a replay of a snapshot with one recorded request removed
 *   E  a replay with a behaviour flag the capture did not have (#758
 *      hardening: refused before any work, exit 2)
 *
 * B equals A except `generated_at` (a capture fixes the clock at its
 * start); C equals B byte for byte and sends no request at all; D fails
 * closed with exit 7 and names the missing request.
 */

import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CliRun, describeRun, runCli } from "./support/runCli.js";
import { createSandbox, type Sandbox } from "./support/sandbox.js";
import { THEME_ARGS, THEME_DIR } from "./support/scenarios.js";

const LINEAGE = `${THEME_DIR}/lineage.json`;
const FIXTURES = ["theme-s2-counts", "theme-http"];

function themeSandbox(): Sandbox {
  return createSandbox({
    copyData: [THEME_DIR, "data/published/identity-aliases-v1.json"],
    files: { "data/published/conferences.json": [] },
  });
}

function withoutGeneratedAt(text: string): string {
  return text.replace(/"generated_at": "[^"]*"/g, '"generated_at": "<t>"');
}

describe("theme CLI offline capture -> replay (#758)", () => {
  const boxes: Sandbox[] = [];
  let snap: string;
  let normal: CliRun;
  let capture: CliRun;
  let replay: CliRun;
  let miss: CliRun;
  let drift: CliRun;
  let bytesA: string;
  let bytesB: string;
  let bytesC: string;
  let missResult: Record<string, unknown>;
  let droppedUrl: string;

  beforeAll(async () => {
    const a = themeSandbox();
    const b = themeSandbox();
    const c = themeSandbox();
    const d = themeSandbox();
    const e = themeSandbox();
    boxes.push(a, b, c, d, e);
    snap = b.path("..", "snapshot");

    normal = await runCli(a, "lineage/theme/cli.ts", THEME_ARGS, { fixtures: FIXTURES });
    bytesA = readFileSync(a.path(LINEAGE), "utf8");

    capture = await runCli(b, "lineage/theme/cli.ts", THEME_ARGS, {
      fixtures: FIXTURES,
      env: { PAPERPILOT_OFFLINE_CAPTURE: snap },
    });
    bytesB = readFileSync(b.path(LINEAGE), "utf8");

    replay = await runCli(c, "lineage/theme/cli.ts", THEME_ARGS, {
      env: { PAPERPILOT_OFFLINE_REPLAY: snap },
    });
    bytesC = readFileSync(c.path(LINEAGE), "utf8");

    // D: the same snapshot with its first recorded request removed.
    const broken = d.path("..", "snapshot-broken");
    cpSync(snap, broken, { recursive: true });
    const index = join(broken, "http", "index.jsonl");
    const lines = readFileSync(index, "utf8").trim().split("\n");
    const dropped = JSON.parse(lines[0] as string) as { key: string; url: string; method: string };
    droppedUrl = `${dropped.method} ${dropped.url}`;
    writeFileSync(
      index,
      `${lines.filter((l: string) => (JSON.parse(l) as { key: string }).key !== dropped.key).join("\n")}\n`,
    );
    miss = await runCli(
      d,
      "lineage/theme/cli.ts",
      [...THEME_ARGS, "--result-json", d.path("..", "r.json")],
      {
        env: { PAPERPILOT_OFFLINE_REPLAY: broken },
      },
    );
    missResult = JSON.parse(readFileSync(d.path("..", "r.json"), "utf8")) as Record<
      string,
      unknown
    >;

    drift = await runCli(e, "lineage/theme/cli.ts", THEME_ARGS, {
      env: { PAPERPILOT_OFFLINE_REPLAY: snap, PAPERPILOT_S2_READAHEAD: "off" },
    });
  }, 400_000);
  afterAll(() => {
    for (const sb of boxes) sb.cleanup();
  });

  it("captures without changing the build", () => {
    expect(normal.code, describeRun(normal)).toBe(0);
    expect(capture.code, describeRun(capture)).toBe(0);
    expect(withoutGeneratedAt(bytesB)).toBe(withoutGeneratedAt(bytesA));
    expect(capture.stderr).toMatch(/offline capture: \d+ request\(s\) frozen/);
    const manifest = JSON.parse(readFileSync(join(snap, "manifest.json"), "utf8"));
    expect(manifest.complete).toBe(true);
    expect(manifest.requests).toBe(capture.requests.length);
    // #758 hardening: what was run is recorded (paths dropped), and how it ended.
    expect(manifest.exit_code).toBe(0);
    expect(manifest.run.argv).toMatchObject({
      theme: "Flash Attention",
      output: null,
      resultJson: null,
    });
    expect(manifest.run.flags).not.toHaveProperty("PAPERPILOT_FIXTURE_DIRS");
    // The capture's clock is what the replay reproduces.
    const generatedAt = (JSON.parse(bytesB) as { meta: { generated_at: string } }).meta
      .generated_at;
    expect(Date.parse(generatedAt)).toBe(Date.parse(manifest.clock));
  });

  it("replays byte-identically with no network", () => {
    expect(replay.code, describeRun(replay)).toBe(0);
    expect(replay.requests).toEqual([]);
    expect(bytesC).toBe(bytesB);
    expect(replay.stderr).toMatch(/offline replay: \d+ request\(s\) served/);
  });

  it("fails closed on a request the snapshot lacks, naming it", () => {
    expect(miss.code, describeRun(miss)).toBe(7);
    expect(miss.requests).toEqual([]);
    expect(miss.stderr).toContain(`no recorded response for ${droppedUrl}`);
    expect(miss.stderr).toMatch(/offline replay FAILED: \d+ request\(s\) not in the snapshot/);
    expect(missResult).toMatchObject({ exit_code: 7, status: "error" });
    expect(existsSync(join(snap, "manifest.json"))).toBe(true);
  });

  it("refuses a replay whose behaviour flags differ from the capture", () => {
    expect(drift.code, describeRun(drift)).toBe(2);
    expect(drift.requests).toEqual([]);
    expect(drift.stderr).toMatch(
      /flag PAPERPILOT_S2_READAHEAD differs: captured \(unset\), now off/,
    );
  });
});
