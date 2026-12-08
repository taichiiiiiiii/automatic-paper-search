/**
 * #700: the e2e install steps' retry must recover from an apt-get that a
 * timed-out attempt left running (in CI it is root, started by playwright
 * through sudo, so the attempt's bound cannot stop it and it keeps the dpkg
 * lock). Normal CI runs never take this path, so this test drives the real
 * script (apps/web/scripts/playwright-install-retry.ts) with:
 *   - a fake `pgrep` on PATH that reports apt-get/dpkg while a lock file exists;
 *   - a fake install command whose first attempt takes the lock, starts a
 *     "leftover" in its own session (out of reach of the attempt's
 *     process-group kill, like the root apt-get) and then hangs; any attempt
 *     started while the lock is held fails like apt does ("Unable to acquire
 *     the dpkg frontend lock").
 * Durations are scaled down through the script's PW_RETRY_*_S overrides.
 */
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workflowsDir } from "./helpers.js";

const SCRIPT = join(
  workflowsDir(),
  "..",
  "..",
  "apps",
  "web",
  "scripts",
  "playwright-install-retry.ts",
);

// Scaled settings (seconds). BUDGET + KILL_AFTER bounds the whole run.
const SCALE = {
  PW_RETRY_BUDGET_S: "6",
  PW_RETRY_ATTEMPT_S: "1",
  PW_RETRY_KILL_AFTER_S: "0.3",
  PW_RETRY_MIN_ATTEMPT_S: "0.8",
  PW_RETRY_POLL_S: "0.1",
  PW_RETRY_BACKOFF_S: "0.1",
};

const FAKE_INSTALL = `
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const dir = process.env.FAKE_DIR;
const lock = dir + "/lock";
const countFile = dir + "/count";
const n = (existsSync(countFile) ? Number(readFileSync(countFile, "utf8")) : 0) + 1;
writeFileSync(countFile, String(n));
const log = (msg) => appendFileSync(dir + "/attempts.log", "attempt " + n + ": " + msg + "\\n");
if (existsSync(lock)) {
  log("lock held");
  console.log("E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend)");
  process.exit(100);
}
const scenario = process.env.FAKE_SCENARIO;
if (scenario === "ok") { log("installed"); process.exit(0); }
if (scenario === "fail") { log("mirror error"); process.exit(1); }
if (scenario === "flaky") {
  if (n < 3) { log("mirror error"); process.exit(1); }
  log("installed"); process.exit(0);
}
// leftover / stuck: the first attempt leaves a lock holder behind and hangs.
if (n === 1) {
  writeFileSync(lock, "");
  const holdMs = Number(process.env.FAKE_HOLD_MS);
  const holder = spawn(process.execPath, ["-e",
    "setTimeout(() => { require('fs').writeFileSync(process.argv[1] + '/installed', ''); require('fs').rmSync(process.argv[1] + '/lock', { force: true }); }, Number(process.argv[2]));",
    dir, String(holdMs)], { detached: true, stdio: "ignore" });
  writeFileSync(dir + "/holder.pid", String(holder.pid));
  holder.unref();
  log("slow mirror, hanging");
  setInterval(() => {}, 1000);
} else {
  log(existsSync(dir + "/installed") ? "installed (already done by the leftover)" : "installed");
  process.exit(0);
}
`;

interface RunResult {
  code: number | null;
  output: string;
  elapsed: number;
  dir: string;
}

const dirs: string[] = [];

function run(scenario: string, holdMs = 0): Promise<RunResult> {
  const dir = mkdtempSync(join(tmpdir(), "pw-retry-"));
  dirs.push(dir);
  const bin = join(dir, "bin");
  writeFileSync(join(dir, "fake-install.mjs"), FAKE_INSTALL);
  // Fake pgrep: apt-get/dpkg "exist" while the lock file does.
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pgrep"), `#!/bin/sh\n[ -f "${dir}/lock" ]\n`);
  chmodSync(join(bin, "pgrep"), 0o755);
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", SCRIPT, "--", process.execPath, join(dir, "fake-install.mjs")],
      {
        env: {
          ...process.env,
          ...SCALE,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          FAKE_DIR: dir,
          FAKE_SCENARIO: scenario,
          FAKE_HOLD_MS: String(holdMs),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (d: Buffer) => {
      output += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      output += d.toString();
    });
    child.on("exit", (code: number | null) =>
      done({ code, output, elapsed: (Date.now() - started) / 1000, dir }),
    );
  });
}

function attempts(dir: string): string[] {
  const file = join(dir, "attempts.log");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    const pidFile = join(dir, "holder.pid");
    if (existsSync(pidFile)) {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8")));
      } catch {
        // already gone
      }
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

const BOUND = Number(SCALE.PW_RETRY_BUDGET_S) + Number(SCALE.PW_RETRY_KILL_AFTER_S);
// Node + tsx start-up of the script itself, on a loaded runner.
const STARTUP_SLACK = 4;

describe("playwright-install-retry.ts (#700)", () => {
  it("recovers: waits for the leftover apt-get past the old fixed wait, then retries once and succeeds", async () => {
    // The leftover holds the lock for 3.5 s from the start of attempt 1, i.e.
    // ~2.5 s past the 1 s cut: longer than one attempt + backoff, so a retry
    // started after a fixed short wait (the #548 shape) would hit the lock.
    const r = await run("leftover", 3500);
    expect(r.code, r.output).toBe(0);
    expect(attempts(r.dir)).toEqual([
      "attempt 1: slow mirror, hanging",
      "attempt 2: installed (already done by the leftover)",
    ]);
    expect(r.output).toMatch(/attempt 1 failed \(timed out/);
    expect(r.output).toMatch(/still running; waiting for it/);
    expect(r.output).not.toMatch(/Unable to acquire the dpkg frontend lock/);
  }, 30_000);

  it("gives up within the budget without starting a retry into a lock that is never released", async () => {
    const r = await run("stuck", 60_000);
    expect(r.code, r.output).toBe(1);
    expect(attempts(r.dir)).toEqual(["attempt 1: slow mirror, hanging"]);
    expect(r.output).toMatch(/::error::apt-get\/dpkg still running .* no time left/);
    expect(r.elapsed).toBeLessThanOrEqual(BOUND + STARTUP_SLACK);
    // It did wait for the leftover: the run used (most of) the budget.
    expect(r.elapsed).toBeGreaterThanOrEqual(
      Number(SCALE.PW_RETRY_BUDGET_S) - Number(SCALE.PW_RETRY_MIN_ATTEMPT_S) - 0.5,
    );
  }, 30_000);

  it("succeeds on the first attempt without retrying", async () => {
    const r = await run("ok");
    expect(r.code, r.output).toBe(0);
    expect(attempts(r.dir)).toEqual(["attempt 1: installed"]);
  }, 30_000);

  it("retries a plain failure (no leftover) and stops after the third attempt", async () => {
    const flaky = await run("flaky");
    expect(flaky.code, flaky.output).toBe(0);
    expect(attempts(flaky.dir)).toHaveLength(3);
    const fail = await run("fail");
    expect(fail.code, fail.output).toBe(1);
    expect(attempts(fail.dir)).toHaveLength(3);
    expect(fail.output).toMatch(/attempt 3 failed \(exit 1\)/);
  }, 30_000);
});
