#!/usr/bin/env -S npx tsx
/**
 * CI only: runs a Playwright install command (`playwright install --with-deps
 * <browser>` or `playwright install-deps <browser>`) with bounded retries
 * that recover from an apt-get left running by a timed-out attempt (#700).
 *
 * Why this exists (e2e.yml, the two "Install browser" steps):
 *   - #512: the runner's apt mirror can stall, so each attempt is bounded and
 *     retried.
 *   - #548 / #700: the bound stops pnpm/playwright but NOT the root apt-get
 *     that playwright starts through `sudo`. A signal from this (non-root)
 *     process group cannot reach a root process (EPERM), and sudo does not
 *     relay a signal that came from the command's own process group. The
 *     leftover apt-get keeps downloading and holds the dpkg lock, so a retry
 *     started next to it only waits for the lock and fails with "Unable to
 *     acquire the dpkg frontend lock" (run 48099705527, job 147631413337).
 *
 * Policy: before a retry, wait for a leftover apt-get/dpkg to finish -- for as
 * long as the step budget allows, never killing it (killing dpkg mid-configure
 * breaks the package state, and the leftover is the process actually doing
 * the work; once it finishes, the retry's `apt-get update` hits and the
 * install is a no-op). If it is still running when less than one minimal
 * attempt fits in the budget, fail without starting a retry that could only
 * wait for the lock. Without a leftover (e.g. a DNS failure), back off 30 s x
 * attempt as before.
 *
 * Time bound: no attempt starts after `deadline - MIN_ATTEMPT_SECONDS`, each
 * attempt is cut at min(ATTEMPT_SECONDS, time left), and the group is killed
 * KILL_AFTER_SECONDS after the cut, so the whole run ends within
 * BUDGET_SECONDS + KILL_AFTER_SECONDS (26 + 0.5 min, below the step's 28 min;
 * pinned by apps/pipeline/test/workflows/e2e-cross-browser.test.ts).
 *
 * Usage (from apps/web): tsx scripts/playwright-install-retry.ts -- <command...>
 *
 * The PW_RETRY_*_S environment variables override the durations (seconds,
 * may be fractional). They exist for the recovery test
 * (apps/pipeline/test/workflows/e2e-apt-retry.test.ts); e2e.yml sets none.
 */
import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BUDGET_SECONDS = 1560;
export const ATTEMPT_SECONDS = 420;
export const KILL_AFTER_SECONDS = 30;
export const MAX_ATTEMPTS = 3;
export const MIN_ATTEMPT_SECONDS = 60;
export const POLL_SECONDS = 10;
export const BACKOFF_SECONDS = 30;

interface Settings {
  budget: number;
  attempt: number;
  killAfter: number;
  minAttempt: number;
  poll: number;
  backoff: number;
}

function seconds(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[`PW_RETRY_${name}_S`];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`PW_RETRY_${name}_S must be a non-negative number, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/** Overrides may only shorten a duration, so the 28 min bound always holds. */
function settingsFrom(env: NodeJS.ProcessEnv): Settings {
  const capped = (name: string, fallback: number) =>
    Math.min(seconds(env, name, fallback), fallback);
  return {
    budget: capped("BUDGET", BUDGET_SECONDS),
    attempt: capped("ATTEMPT", ATTEMPT_SECONDS),
    killAfter: capped("KILL_AFTER", KILL_AFTER_SECONDS),
    minAttempt: capped("MIN_ATTEMPT", MIN_ATTEMPT_SECONDS),
    poll: capped("POLL", POLL_SECONDS),
    backoff: capped("BACKOFF", BACKOFF_SECONDS),
  };
}

const sleep = (s: number) => new Promise<void>((done) => setTimeout(done, Math.max(0, s) * 1000));

/**
 * True while an apt-get or dpkg process exists (whoever owns it), or the
 * `sudo -- sh -c "apt-get update && apt-get install ..."` playwright starts is
 * between its two apt-get runs (no apt-get for a moment, but more to come).
 */
function aptBusy(): boolean {
  const probes = [
    ...["apt-get", "dpkg"].map((name) => ["-x", name]),
    ["-f", "apt-get (update|install)"],
  ];
  return probes.some((args) => spawnSync("pgrep", args, { stdio: "ignore" }).status === 0);
}

/** Signals a whole process group; members we may not signal (root) are skipped by the kernel. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH: the group is gone. EPERM: no member we may signal.
  }
}

interface AttemptResult {
  code: number;
  timedOut: boolean;
}

/**
 * Like GNU `timeout --kill-after`: own process group, TERM at the bound, KILL
 * after the grace. On the GitHub runner this script runs as a normal user, so
 * these signals never reach the root apt-get/dpkg (sudo) -- the "never kill
 * apt" policy above relies on that; do not run it as root.
 */
function runAttempt(
  command: string,
  args: string[],
  limit: number,
  killAfter: number,
): Promise<AttemptResult> {
  return new Promise((done) => {
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const child = spawn(command, args, { stdio: "inherit", detached: true });
    // The child has its own group, so a cancelled step's TERM/INT is passed on.
    const forward = (signal: NodeJS.Signals) => {
      if (child.pid !== undefined) signalGroup(child.pid, signal);
      process.exit(128 + (signal === "SIGINT" ? 2 : 15));
    };
    process.once("SIGTERM", forward);
    process.once("SIGINT", forward);
    const termTimer = setTimeout(() => {
      timedOut = true;
      if (child.pid === undefined) return;
      const pid = child.pid;
      signalGroup(pid, "SIGTERM");
      killTimer = setTimeout(() => signalGroup(pid, "SIGKILL"), killAfter * 1000);
    }, limit * 1000);
    const finish = (code: number) => {
      process.removeListener("SIGTERM", forward);
      process.removeListener("SIGINT", forward);
      clearTimeout(termTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      // A timed-out attempt may leave user-level children behind; root ones survive this.
      if (timedOut && child.pid !== undefined) signalGroup(child.pid, "SIGKILL");
      done({ code, timedOut });
    };
    child.on("error", () => finish(127));
    child.on("exit", (code, signal) => finish(code ?? (signal ? 128 : 1)));
  });
}

export async function installWithRetry(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const s = settingsFrom(env);
  const deadline = Date.now() + s.budget * 1000;
  const left = () => (deadline - Date.now()) / 1000;
  const label = [command, ...args].join(" ");

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      if (aptBusy()) {
        console.log(
          `::notice::apt-get/dpkg from a previous attempt is still running; waiting for it (never killed, #700)`,
        );
        const startedWait = Date.now();
        while (aptBusy()) {
          if (left() < s.minAttempt) {
            console.log(
              `::error::apt-get/dpkg still running after ${Math.round((Date.now() - startedWait) / 1000)} s and no time left for another attempt; giving up`,
            );
            return 1;
          }
          await sleep(Math.min(s.poll, left() - s.minAttempt));
        }
        console.log(
          `apt-get/dpkg finished after ${Math.round((Date.now() - startedWait) / 1000)} s; retrying`,
        );
      } else {
        await sleep(Math.min(s.backoff * (attempt - 1), left() - s.minAttempt));
      }
    }
    const limit = Math.min(s.attempt, left());
    if (limit < s.minAttempt) {
      console.log(`::error::no time left in the ${s.budget} s budget for attempt ${attempt}`);
      return 1;
    }
    const result = await runAttempt(command, args, limit, s.killAfter);
    if (result.code === 0) return 0;
    console.log(
      `::warning::${label} attempt ${attempt} failed (${result.timedOut ? `timed out after ${Math.round(limit)} s` : `exit ${result.code}`})`,
    );
  }
  return 1;
}

function invokedAsScript(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url);
}

if (invokedAsScript()) {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf("--");
  const cmd = sep === -1 ? [] : argv.slice(sep + 1);
  if (sep !== 0 || cmd.length === 0) {
    console.error("usage: playwright-install-retry.ts -- <command> [args...]");
    process.exit(2);
  }
  installWithRetry(cmd[0]!, cmd.slice(1)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    },
  );
}
