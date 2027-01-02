import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The practice database on Cloudflare (#1205), the only real D1 that tests may
 * touch. They delete everything in it, so nothing else can be named: the ID is
 * fixed here, the person who runs them types it, and the account is asked
 * whether that ID still carries the practice name.
 */
export const PRACTICE = {
  name: "paperpilot-accounts-practice",
  id: "a33f5acf-16f2-4b7e-b23e-e1e10b71e177",
} as const;

export const ON_PRACTICE = process.env.ACCOUNTS_TEST_DB === "practice";

export function assertPractice(env: Record<string, string | undefined>): void {
  if (env.CI) throw new Error("the practice database is never used in CI");
  if (env.ACCOUNTS_PRACTICE_ID !== PRACTICE.id) {
    throw new Error("set ACCOUNTS_PRACTICE_ID to the ID of the practice database, and no other");
  }
}

export function assertSameDatabase(found: unknown): void {
  const { name, uuid } = (found ?? {}) as { name?: unknown; uuid?: unknown };
  if (name !== PRACTICE.name || uuid !== PRACTICE.id) {
    throw new Error("the account does not have the practice database under this ID and name");
  }
}

const apiRequire = createRequire(
  join(dirname(fileURLToPath(import.meta.url)), "../../../api/package.json"),
);

/** What only the child gets. */
export const childEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...env,
  // Answers wrangler's questions with yes.
  CI: "1",
  WRANGLER_SEND_METRICS: "false",
  // Its log file would keep everything it prints, the login token too.
  WRANGLER_WRITE_LOGS: "false",
});

/** apps/api's wrangler, in a folder that holds only a practice config. */
export function wrangler(cwd: string, ...args: string[]): string {
  const cli = join(dirname(apiRequire.resolve("wrangler/package.json")), "bin/wrangler.js");
  return execFileSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
    env: childEnv(process.env),
  });
}

/** Asks the account, and throws unless the ID still has the practice name. */
export function confirmPractice(cwd: string): void {
  assertPractice(process.env);
  assertSameDatabase(JSON.parse(wrangler(cwd, "d1", "info", PRACTICE.name, "--json")));
}

/** A config that can reach nothing but the practice database. */
export const practiceConfig = () => ({
  name: "accounts-practice",
  compatibility_date: "2026-04-21",
  d1_databases: [
    { binding: "DB", database_name: PRACTICE.name, database_id: PRACTICE.id, remote: true },
  ],
});
