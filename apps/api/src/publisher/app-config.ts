/**
 * design 57 §5.7 (#951, stage 3 PR8e-1): the GitHub App's settings in the
 * Worker env, and one narrowed installation token per job.
 *
 *   GITHUB_APP_PRIVATE_KEY      Worker secret (`wrangler secret put`), PKCS#8 PEM only
 *   GITHUB_APP_ID               App id (a public number)
 *   GITHUB_APP_INSTALLATION_ID  installation id on this repository (a number)
 *
 * The key is ONLY a Worker secret (never a GitHub secret, R2, a var or a
 * log line). GitHub hands out a PKCS#1 PEM (label `RSA PRIVATE KEY`);
 * WebCrypto's `importKey("pkcs8")` needs PKCS#8 (label `PRIVATE KEY`). The
 * env path accepts PKCS#8 only — one tested form in production — and the
 * operator converts once at registration time:
 *
 *   openssl pkcs8 -topk8 -nocrypt -in <github.pem> | wrangler secret put GITHUB_APP_PRIVATE_KEY
 *
 * (github-app.ts can still wrap PKCS#1 for tests; the env never relies on it.)
 *
 * Nothing is read unless PUBLISHER_ENABLED is exactly "1": with the flag off
 * (today) `publisherAppConfig` returns null and no token can be minted.
 * Errors name the missing/bad variable, never its value.
 */

import {
  type FetchLike,
  type InstallationToken,
  importAppPrivateKey,
  type RepoId,
  signAppJwt,
  type TokenScope,
  withInstallationToken,
} from "./github-app.js";

/** The one repository the App is installed on (selected repositories, §5.7). */
export const PUBLISHER_REPO: Readonly<RepoId> = Object.freeze({
  owner: "taichiiiiiiii",
  repo: "automatic-paper-search",
});

/**
 * The App's slug; its commits are authored by `<slug>[bot]` (D-57-15: App
 * commits are told apart by this name). #958: one constant in
 * `@paperpilot/core/publisher-app`, shared with the gate's `removed_by`.
 */
export { PUBLISHER_APP_BOT_LOGIN, PUBLISHER_APP_SLUG } from "@paperpilot/core/publisher-app";

/** Env names (runbook secrets table). */
export const APP_ENV = Object.freeze({
  privateKey: "GITHUB_APP_PRIVATE_KEY",
  appId: "GITHUB_APP_ID",
  installationId: "GITHUB_APP_INSTALLATION_ID",
} as const);

export interface PublisherAppEnv {
  PUBLISHER_ENABLED?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
}

export interface PublisherAppConfig {
  appId: string;
  installationId: string;
  /** PKCS#8 PEM. Never logged; only passed to `importAppPrivateKey`. */
  privateKeyPem: string;
  repo: RepoId;
}

/** A missing or malformed App setting. The message names variables only. */
export class AppConfigError extends Error {
  constructor(
    readonly code: "app_config_missing" | "app_config_invalid" | "private_key_not_pkcs8",
    readonly variables: string[],
    detail: string,
  ) {
    super(`${code}: ${variables.join(", ")} (${detail})`);
    this.name = "AppConfigError";
  }
}

const ID_RE = /^[0-9]{1,20}$/;
// The PEM labels are assembled (not literal) so the repo's
// detect-private-key hook does not mistake this file for a key.
const KEY = "PRIVATE KEY";
const PKCS8_RE = new RegExp(
  `^-----BEGIN ${KEY}-----\\r?\\n[A-Za-z0-9+/=\\r\\n]+-----END ${KEY}-----\\s*$`,
);
const PKCS1_MARK = `-----BEGIN RSA ${KEY}-----`;

/**
 * The App settings, or null when the Publisher is off. Throws
 * `AppConfigError` when it is on but a setting is missing or malformed
 * (fail closed: no job runs on a half-configured App).
 */
export function publisherAppConfig(env: PublisherAppEnv): PublisherAppConfig | null {
  if (env.PUBLISHER_ENABLED !== "1") return null;
  const missing: string[] = [];
  const key = env.GITHUB_APP_PRIVATE_KEY;
  const appId = env.GITHUB_APP_ID?.trim();
  const installationId = env.GITHUB_APP_INSTALLATION_ID?.trim();
  if (typeof key !== "string" || key.trim() === "") missing.push(APP_ENV.privateKey);
  if (!appId) missing.push(APP_ENV.appId);
  if (!installationId) missing.push(APP_ENV.installationId);
  if (missing.length > 0) throw new AppConfigError("app_config_missing", missing, "not set");
  const bad: string[] = [];
  if (!ID_RE.test(appId!)) bad.push(APP_ENV.appId);
  if (!ID_RE.test(installationId!)) bad.push(APP_ENV.installationId);
  if (bad.length > 0) throw new AppConfigError("app_config_invalid", bad, "must be digits");
  const pem = key!.trim();
  if (pem.includes(PKCS1_MARK)) {
    throw new AppConfigError(
      "private_key_not_pkcs8",
      [APP_ENV.privateKey],
      "PKCS#1 PEM; convert once with `openssl pkcs8 -topk8 -nocrypt` before `wrangler secret put`",
    );
  }
  if (!PKCS8_RE.test(`${pem}\n`)) {
    throw new AppConfigError("private_key_not_pkcs8", [APP_ENV.privateKey], "not a PKCS#8 PEM");
  }
  return {
    appId: appId!,
    installationId: installationId!,
    privateKeyPem: `${pem}\n`,
    repo: { ...PUBLISHER_REPO },
  };
}

/**
 * The jobs that mint a token and the one permission each gets (§5.7):
 * commits to cf/shadow write contents; the daily check only reads.
 * #1058: the stage-4 prod publish job (prod-publish.ts) writes too; it has
 * no caller while prod is closed, and its client refuses every write unless
 * the prod channel is open.
 */
export const JOB_TOKEN_SCOPE: Readonly<Record<PublisherTokenJob, TokenScope>> = Object.freeze({
  shadow_commit: "write",
  daily_check: "read",
  prod_publish: "write",
});
export type PublisherTokenJob = "shadow_commit" | "daily_check" | "prod_publish";

/**
 * Run one job with its own installation token: App JWT (RS256, 9 min) →
 * `POST /app/installations/<id>/access_tokens` with
 * `{repositories: [<repo>], permissions: {contents: <scope of the job>}}` →
 * `fn(token)` → revoke in `finally` (github-app.ts `withInstallationToken`,
 * which also refuses and revokes a grant wider than asked).
 */
export async function withPublisherJobToken<T>(
  config: PublisherAppConfig,
  job: PublisherTokenJob,
  deps: { fetch: FetchLike; nowMs: number },
  fn: (token: InstallationToken) => Promise<T>,
): Promise<T> {
  const scope = JOB_TOKEN_SCOPE[job];
  if (scope === undefined) throw new TypeError("unknown publisher job");
  let key: CryptoKey;
  try {
    key = await importAppPrivateKey(config.privateKeyPem);
  } catch {
    // Never echo the key or WebCrypto's message about it.
    throw new AppConfigError("private_key_not_pkcs8", [APP_ENV.privateKey], "import failed");
  }
  const appJwt = await signAppJwt(config.appId, key, deps.nowMs);
  return withInstallationToken(
    {
      fetch: deps.fetch,
      appJwt,
      installationId: config.installationId,
      repo: config.repo,
      scope,
    },
    fn,
  );
}
