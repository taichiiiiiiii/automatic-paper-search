import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPractice, wrangler } from "./practice.js";

/**
 * Before a practice run: one wrangler process reads the login, and refreshes
 * it if it is old. Every later one gets the token from the environment and
 * never touches the stored login. A refresh makes the stored one invalid, so
 * two processes that refresh at once can sign this machine out.
 */
export function shareLogin(
  env: Record<string, string | undefined>,
  ask: () => string = askWrangler,
): void {
  if (env.CLOUDFLARE_API_TOKEN) return;
  let token: unknown;
  try {
    ({ token } = JSON.parse(ask()) as { token?: unknown });
  } catch {
    // Dropped on purpose: a failed child's error carries what it printed, and a
    // parse error quotes it. Either could hold the token.
  }
  if (typeof token !== "string" || token === "") throw new Error("wrangler gave no token");
  env.CLOUDFLARE_API_TOKEN = token;
}

function askWrangler(): string {
  const dir = mkdtempSync(join(tmpdir(), "accounts-login-"));
  try {
    return wrangler(dir, "auth", "token", "--json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** vitest's globalSetup, in the main process; its workers inherit the token. */
export default function setup(): void {
  assertPractice(process.env);
  // The workers run wrangler's code themselves, for the connection.
  process.env.WRANGLER_WRITE_LOGS = "false";
  shareLogin(process.env);
}
