/**
 * #791: CLI of pages-rollback.yml's `cancel_pending` job. Cancels the waiting
 * pages-release caller runs chosen by rollbackCancel.ts and prints the
 * annotation the Worker watchdog reads.
 *
 * Env only (no argv): GITHUB_TOKEN (the job's `actions: write` token),
 * GITHUB_REPOSITORY, optional GITHUB_STEP_SUMMARY, optional
 * ROLLBACK_CANCEL_DRY_RUN=1 (decide and print, cancel nothing).
 * Exit 0 = done (including "nothing to cancel"); 1 = the API could not be
 * read or a cancel was refused. The job runs with continue-on-error, so the
 * rollback itself never waits on or fails because of this step.
 */
import { appendFileSync } from "node:fs";
import { isMain } from "../../shared/cli/isMain.js";
import {
  cancelNotice,
  cancelPendingReleases,
  type GhGet,
  planCancels,
  RollbackCancelError,
} from "./rollbackCancel.js";

/** Outside text (API reasons) is flattened to one short line before printing. */
function oneLine(s: string): string {
  return s
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(/::/g, ": :")
    .slice(0, 300);
}

export async function main(env: NodeJS.ProcessEnv, fetchImpl: GhGet): Promise<number> {
  const token = env.GITHUB_TOKEN ?? "";
  const repo = env.GITHUB_REPOSITORY ?? "";
  if (token.trim() === "" || repo === "") {
    console.error("::error::rollback-cancel: GITHUB_TOKEN and GITHUB_REPOSITORY are required");
    return 1;
  }
  const dryRun = env.ROLLBACK_CANCEL_DRY_RUN === "1";
  const opts = { fetchImpl, token, repo, now: new Date() };
  try {
    const result = dryRun
      ? { decisions: await planCancels(opts), cancelled: [] as number[], failed: [] }
      : await cancelPendingReleases(opts);
    for (const d of result.decisions) {
      console.log(
        `rollback-cancel: ${d.file} run ${d.id ?? "?"}: ${d.cancel ? (dryRun ? "would cancel" : "cancel") : "keep"} (${oneLine(d.reason)})`,
      );
    }
    const notice = cancelNotice(result.cancelled);
    if (notice) console.log(notice);
    for (const f of result.failed) {
      console.log(`::warning::rollback-cancel: cancel of run ${f.id} answered ${f.status}`);
    }
    if (env.GITHUB_STEP_SUMMARY) {
      const lines = ["### ロールバックの前の待ちの取り消し（#791）", ""];
      if (result.cancelled.length === 0) {
        lines.push(dryRun ? "- 試しの実行（取り消していない）。" : "- 取り消した run は無い。");
      } else {
        lines.push(
          `- ロールバックのために取り消した run: ${result.cancelled.join(", ")}`,
          "- promote の commit は develop に残り、次の配備に入る。watchdog はこの取り消しを失敗として知らせない。",
        );
      }
      if (result.failed.length > 0) {
        lines.push(
          `- 取り消せなかった run: ${result.failed.map((f) => f.id).join(", ")}（ロールバックはその後に動く）`,
        );
      }
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
    }
    return result.failed.length > 0 ? 1 : 0;
  } catch (error) {
    const msg = error instanceof RollbackCancelError ? error.message : "unexpected error";
    console.log(
      `::warning::rollback-cancel: nothing cancelled (${oneLine(msg)}); the rollback runs as before`,
    );
    return 1;
  }
}

if (isMain(import.meta.url)) {
  main(process.env, (url, init) => fetch(url, init)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 1;
    },
  );
}
