/**
 * design 57 §5.3・§5.7 (#799, stage 3 PR6): the GitHub side of the
 * Publisher — App JWT, per-job installation tokens, and a small REST
 * transport. Nothing here is wired to a route, a Workflow or a secret yet
 * (PR8, after the owner creates the App); tests drive it against a fake
 * GitHub (test/publisher/fake-github.ts).
 *
 * §5.7 rules enforced here:
 * - The App has only `contents: write` + `metadata: read`. Every job asks
 *   for a token narrowed to THIS repository and ONE permission:
 *   `contents: write` for a commit job, `contents: read` for the daily
 *   check. A token whose granted permissions or repositories are wider than
 *   asked is revoked at once and never used (fail closed).
 * - The App private key is only ever an argument (a Worker secret in PR8);
 *   it is not logged, stored or put in an error message.
 *
 * Errors carry `retryable` so the Workflow can apply §10's retry policy
 * (1・2・4・8 minutes for 5xx / 429 / secondary rate limits, then requeue).
 */

export const GITHUB_API = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
const USER_AGENT = "paperpilot-publisher";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RepoId {
  owner: string;
  repo: string;
}

/** The permission a job's token may carry (§5.7: one, on contents). */
export type TokenScope = "write" | "read";

export class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** 5xx, 429, or a 403 secondary/primary rate limit: the Workflow may retry later. */
    readonly retryable: boolean,
    /** GitHub's `message` field (never a token or key). */
    readonly githubMessage: string | null = null,
  ) {
    super(message);
    this.name = "GitHubApiError";
  }
}

/** A token whose grant does not match the request (§5.7): revoked, never used. */
export class TokenScopeError extends Error {
  constructor(readonly problems: string[]) {
    super(`installation token grant is wider than requested: ${problems.join("; ")}`);
    this.name = "TokenScopeError";
  }
}

// #808: `.` and `..` alone are dot segments, not names (`/repos/./..` would
// resolve to another API path); the negative look-ahead refuses them.
const OWNER_REPO_RE = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;

export function assertRepoId(r: RepoId): void {
  if (!OWNER_REPO_RE.test(r.owner) || !OWNER_REPO_RE.test(r.repo)) {
    throw new TypeError("bad owner/repo");
  }
}

async function readGitHubMessage(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { message?: unknown };
    return typeof body.message === "string" ? body.message.slice(0, 300) : null;
  } catch {
    return null;
  }
}

/** §10: which failures the Workflow may retry (never 401/404/422 — those are not transient). */
export function isRetryableStatus(
  status: number,
  headers: Headers,
  message: string | null,
): boolean {
  if (status >= 500 || status === 429) return true;
  if (status === 403) {
    if (headers.get("retry-after") !== null) return true;
    if (headers.get("x-ratelimit-remaining") === "0") return true;
    return /rate limit/i.test(message ?? "");
  }
  return false;
}

/**
 * One authenticated REST call. Returns the parsed JSON body (or null for
 * 204). `allow` lists non-2xx statuses the caller handles itself; they come
 * back as `{ status, body }` instead of throwing.
 */
export async function githubRequest(
  fetchImpl: FetchLike,
  auth: string,
  method: string,
  path: string,
  body?: unknown,
  allow: readonly number[] = [],
  signal?: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  if (!path.startsWith("/")) throw new TypeError("path must start with /");
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    authorization: auth,
    "user-agent": USER_AGENT,
    "x-github-api-version": GITHUB_API_VERSION,
  };
  const init: RequestInit = { method, headers };
  if (signal !== undefined) init.signal = signal;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetchImpl(`${GITHUB_API}${path}`, init);
  } catch (err) {
    throw new GitHubApiError(`${method} ${path}: network error (${(err as Error).name})`, 0, true);
  }
  if (res.status === 204) return { status: 204, body: null };
  if (res.ok) return { status: res.status, body: await res.json() };
  if (allow.includes(res.status)) {
    return { status: res.status, body: await res.json().catch(() => null) };
  }
  const message = await readGitHubMessage(res);
  throw new GitHubApiError(
    `${method} ${path}: HTTP ${res.status}${message ? ` (${message})` : ""}`,
    res.status,
    isRetryableStatus(res.status, res.headers, message),
    message,
  );
}

// ---------------------------------------------------------------- App JWT

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  let v = n;
  while (v > 0) {
    out.unshift(v & 0xff);
    v >>= 8;
  }
  return [0x80 | out.length, ...out];
}

function derWrap(tag: number, content: Uint8Array): Uint8Array {
  const len = derLength(content.length);
  const out = new Uint8Array(1 + len.length + content.length);
  out[0] = tag;
  out.set(len, 1);
  out.set(content, 1 + len.length);
  return out;
}

/** PKCS#1 `RSAPrivateKey` → PKCS#8 `PrivateKeyInfo` (GitHub hands out PKCS#1 PEMs; WebCrypto imports PKCS#8). */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  // SEQUENCE { OID 1.2.840.113549.1.1.1 (rsaEncryption), NULL }
  const algorithm = Uint8Array.of(
    0x30,
    0x0d,
    0x06,
    0x09,
    0x2a,
    0x86,
    0x48,
    0x86,
    0xf7,
    0x0d,
    0x01,
    0x01,
    0x01,
    0x05,
    0x00,
  );
  const key = derWrap(0x04, pkcs1);
  const body = new Uint8Array(version.length + algorithm.length + key.length);
  body.set(version, 0);
  body.set(algorithm, version.length);
  body.set(key, version.length + algorithm.length);
  return derWrap(0x30, body);
}

function pemBody(pem: string, label: string): Uint8Array | null {
  const re = new RegExp(`-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+)-----END ${label}-----`);
  const m = re.exec(pem);
  if (!m) return null;
  const bin = atob(m[1]!.replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** The App private key (PKCS#1 or PKCS#8 PEM) as a WebCrypto RS256 signing key. */
export async function importAppPrivateKey(pem: string): Promise<CryptoKey> {
  const pkcs8 =
    pemBody(pem, "PRIVATE KEY") ??
    (() => {
      const pkcs1 = pemBody(pem, "RSA PRIVATE KEY");
      return pkcs1 === null ? null : pkcs1ToPkcs8(pkcs1);
    })();
  if (pkcs8 === null) throw new TypeError("App private key is not a PEM RSA key");
  return crypto.subtle.importKey(
    "pkcs8",
    new Uint8Array(pkcs8),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/**
 * The App JWT GitHub requires for `/app/...` calls: RS256, `iss` = App id,
 * `iat` 60 s in the past (clock drift), `exp` 9 minutes later (GitHub's cap
 * is 10).
 */
export async function signAppJwt(appId: string, key: CryptoKey, nowMs: number): Promise<string> {
  if (!/^[0-9]{1,20}$/.test(appId)) throw new TypeError("bad App id");
  const iat = Math.floor(nowMs / 1000) - 60;
  const enc = new TextEncoder();
  const header = base64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = base64url(enc.encode(JSON.stringify({ iat, exp: iat + 9 * 60, iss: appId })));
  const signingInput = `${header}.${payload}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(signingInput));
  return `${signingInput}.${base64url(new Uint8Array(sig))}`;
}

// ------------------------------------------------------ installation token

export interface InstallationToken {
  token: string;
  expires_at: string;
  scope: TokenScope;
}

/** The exact request body of §5.7: this repository, one permission. */
export function tokenRequestBody(repo: RepoId, scope: TokenScope) {
  return { repositories: [repo.repo], permissions: { contents: scope } };
}

/**
 * Problems with a token grant compared with what was asked. GitHub always
 * adds `metadata: read`; anything else (another permission, a wider
 * contents level, another repository, "all" repositories) is a problem.
 */
export function tokenGrantProblems(body: unknown, repo: RepoId, scope: TokenScope): string[] {
  const problems: string[] = [];
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof b.token !== "string" || b.token.length === 0) problems.push("no token");
  if (typeof b.expires_at !== "string") problems.push("no expires_at");
  const perms = (
    typeof b.permissions === "object" && b.permissions !== null ? b.permissions : {}
  ) as Record<string, unknown>;
  if (perms.contents !== scope)
    problems.push(`contents=${String(perms.contents)} (asked ${scope})`);
  for (const [name, level] of Object.entries(perms)) {
    if (name === "contents") continue;
    if (name === "metadata" && level === "read") continue;
    problems.push(`extra permission ${name}=${String(level)}`);
  }
  if (b.repository_selection !== "selected") {
    problems.push(`repository_selection=${String(b.repository_selection)}`);
  }
  const repos = Array.isArray(b.repositories) ? b.repositories : null;
  const names = repos?.map((r) => (r as { full_name?: unknown }).full_name) ?? [];
  if (repos === null || repos.length !== 1 || names[0] !== `${repo.owner}/${repo.repo}`) {
    problems.push(`repositories=${JSON.stringify(names)}`);
  }
  return problems;
}

/**
 * §5.7: one token per job, narrowed to this repository and one permission
 * (`write` for a commit job, `read` for the daily check). A wider grant is
 * revoked (`DELETE /installation/token`) and refused.
 */
export async function createInstallationToken(opts: {
  fetch: FetchLike;
  appJwt: string;
  installationId: string;
  repo: RepoId;
  scope: TokenScope;
}): Promise<InstallationToken> {
  assertRepoId(opts.repo);
  if (!/^[0-9]{1,20}$/.test(opts.installationId)) throw new TypeError("bad installation id");
  if (opts.scope !== "write" && opts.scope !== "read") throw new TypeError("bad scope");
  const { body } = await githubRequest(
    opts.fetch,
    `Bearer ${opts.appJwt}`,
    "POST",
    `/app/installations/${opts.installationId}/access_tokens`,
    tokenRequestBody(opts.repo, opts.scope),
  );
  const problems = tokenGrantProblems(body, opts.repo, opts.scope);
  const token = (body as { token?: unknown } | null)?.token;
  if (problems.length > 0) {
    if (typeof token === "string" && token.length > 0) {
      // Best effort: the token must not outlive this refusal.
      await revokeInstallationToken(opts.fetch, token);
    }
    throw new TokenScopeError(problems);
  }
  return {
    token: token as string,
    expires_at: (body as { expires_at: string }).expires_at,
    scope: opts.scope,
  };
}

/**
 * #805: run one job with its own token and revoke it in `finally`, whatever
 * the job does (return, throw). A revoke failure is ignored (the token
 * expires within the hour); the job's own result or error wins.
 */
export async function withInstallationToken<T>(
  opts: Parameters<typeof createInstallationToken>[0],
  fn: (token: InstallationToken) => Promise<T>,
): Promise<T> {
  const token = await createInstallationToken(opts);
  try {
    return await fn(token);
  } finally {
    await revokeInstallationToken(opts.fetch, token.token);
  }
}

/** #808: a revoke never holds a job longer than this (the token expires in 1 h anyway). */
export const REVOKE_TIMEOUT_MS = 5_000;

/**
 * End a job's token early (after `done`). Best effort: it never throws and
 * never waits longer than `timeoutMs` (#808: `AbortSignal.timeout`), and a
 * failure is logged (without the token) so a revoke that keeps failing is
 * visible; the token then expires within the hour.
 */
export async function revokeInstallationToken(
  fetchImpl: FetchLike,
  token: string,
  opts: { timeoutMs?: number; log?: (message: string) => void } = {},
): Promise<void> {
  const log = opts.log ?? ((m: string) => console.warn(m));
  try {
    await githubRequest(
      fetchImpl,
      `token ${token}`,
      "DELETE",
      "/installation/token",
      undefined,
      [],
      AbortSignal.timeout(opts.timeoutMs ?? REVOKE_TIMEOUT_MS),
    );
  } catch (err) {
    const status = err instanceof GitHubApiError ? ` status=${err.status}` : "";
    log(
      `publisher: installation token revoke failed${status} (${(err as Error).message.slice(0, 200)}); it expires within 1 h`,
    );
  }
}
