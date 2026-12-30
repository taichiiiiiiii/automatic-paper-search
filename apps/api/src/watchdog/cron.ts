// Which Cron Trigger runs the daily job (#1108).
//
// Cron schedules belong to the Worker script, not to a version: going back to
// an older version leaves a newer schedule registered. Without this check any
// extra schedule would run the whole daily job, dispatches included.

/** The daily job's schedule; pinned to wrangler.jsonc by test/watchdog/cron.test.ts. */
export const DAILY_CRON = "30 0 * * *";

/** Runs `daily` for the daily schedule only; any other schedule is logged and ignored. */
export function runForDailyCron(
  cron: string,
  daily: () => void,
  log: (message: string) => void = console.log,
): boolean {
  if (cron !== DAILY_CRON) {
    log(`scheduled: unknown cron ignored: ${cron}`);
    return false;
  }
  daily();
  return true;
}
