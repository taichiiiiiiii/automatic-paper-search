// design 57 §5.7 (#799): App JWT, per-job installation tokens narrowed to
// one repository and one permission, and the retry classification (§10).
import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createInstallationToken,
  type GitHubApiError,
  githubRequest,
  importAppPrivateKey,
  revokeInstallationToken,
  signAppJwt,
  TokenScopeError,
  tokenRequestBody,
} from "../../src/publisher/github-app.js";
import { FakeGitHub } from "./fake-github.js";

const NOW = Date.UTC(2026, 11, 20, 3, 0, 0);
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PKCS1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const PKCS8 = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const b64urlJson = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf-8"));

describe("App JWT (§5.7)", () => {
  for (const [label, pem] of [
    ["PKCS#1 (the PEM GitHub hands out)", PKCS1],
    ["PKCS#8", PKCS8],
  ] as const) {
    it(`signs RS256 with a ${label} key, iat 60 s back, exp 9 min later`, async () => {
      const jwt = await signAppJwt("123456", await importAppPrivateKey(pem), NOW);
      const [h, p, s] = jwt.split(".");
      expect(b64urlJson(h!)).toEqual({ alg: "RS256", typ: "JWT" });
      const claims = b64urlJson(p!);
      expect(claims).toEqual({ iat: NOW / 1000 - 60, exp: NOW / 1000 - 60 + 540, iss: "123456" });
      expect(
        verify("RSA-SHA256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s!, "base64url")),
      ).toBe(true);
    });
  }

  it("refuses a non-key and does not echo the input", async () => {
    const secretish = "-----BEGIN NOT A KEY-----\nc2VjcmV0\n-----END NOT A KEY-----";
    const err = await importAppPrivateKey(secretish).catch((e: Error) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(String((err as Error).message)).not.toContain("c2VjcmV0");
    await expect(signAppJwt("abc", await importAppPrivateKey(PKCS8), NOW)).rejects.toThrow(
      /App id/,
    );
  });
});

describe("installation tokens: per job, contents only (§5.7)", () => {
  const repo = { owner: "owner", repo: "repo" };

  it("asks for this repository and exactly one permission", async () => {
    const gh = new FakeGitHub();
    for (const scope of ["write", "read"] as const) {
      const tok = await createInstallationToken({
        fetch: gh.fetch,
        appJwt: "a.b.c",
        installationId: "42",
        repo,
        scope,
      });
      expect(tok.scope).toBe(scope);
      const req = gh.requests.at(-1)!;
      expect(req.method).toBe("POST");
      expect(req.path).toBe("/app/installations/42/access_tokens");
      expect(req.auth).toBe("Bearer a.b.c");
      expect(req.body).toEqual({ repositories: ["repo"], permissions: { contents: scope } });
      expect(req.body).toEqual(tokenRequestBody(repo, scope));
    }
  });

  const overGrants: [string, Record<string, unknown>][] = [
    [
      "an extra permission",
      {
        permissions: { contents: "write", metadata: "read", workflows: "write" },
        repository_selection: "selected",
        repositories: [{ full_name: "owner/repo" }],
      },
    ],
    [
      "write when read was asked",
      {
        permissions: { contents: "write", metadata: "read" },
        repository_selection: "selected",
        repositories: [{ full_name: "owner/repo" }],
      },
    ],
    [
      "all repositories",
      {
        permissions: { contents: "read", metadata: "read" },
        repository_selection: "all",
        repositories: [],
      },
    ],
    [
      "another repository too",
      {
        permissions: { contents: "read", metadata: "read" },
        repository_selection: "selected",
        repositories: [{ full_name: "owner/repo" }, { full_name: "owner/other" }],
      },
    ],
  ];
  for (const [label, grant] of overGrants) {
    it(`refuses and revokes a token with ${label}`, async () => {
      const gh = new FakeGitHub();
      gh.grantOverride = grant;
      const err = await createInstallationToken({
        fetch: gh.fetch,
        appJwt: "a.b.c",
        installationId: "42",
        repo,
        scope: "read",
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TokenScopeError);
      const [token] = [...gh.tokens.keys()];
      expect(gh.tokens.get(token!)!.revoked).toBe(true);
      expect(gh.requests.at(-1)).toMatchObject({ method: "DELETE", path: "/installation/token" });
    });
  }

  it("validates ids and scope before calling GitHub", async () => {
    const gh = new FakeGitHub();
    const base = { fetch: gh.fetch, appJwt: "a.b.c", installationId: "42", repo };
    await expect(
      createInstallationToken({ ...base, installationId: "../x", scope: "read" }),
    ).rejects.toThrow();
    await expect(
      createInstallationToken({ ...base, repo: { owner: "o/x", repo: "r" }, scope: "read" }),
    ).rejects.toThrow();
    await expect(
      createInstallationToken({ ...base, scope: "admin" as unknown as "read" }),
    ).rejects.toThrow();
    expect(gh.requests).toEqual([]);
  });

  it("revoking ends the token", async () => {
    const gh = new FakeGitHub();
    const tok = await createInstallationToken({
      fetch: gh.fetch,
      appJwt: "a.b.c",
      installationId: "1",
      repo,
      scope: "write",
    });
    await revokeInstallationToken(gh.fetch, tok.token);
    expect(gh.tokens.get(tok.token)!.revoked).toBe(true);
  });
});

describe("retry classification (§10)", () => {
  const call = async (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const f = async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      });
    return githubRequest(f, "token x", "GET", "/x").catch((e: unknown) => e as GitHubApiError);
  };

  it("5xx, 429 and rate-limit 403s are retryable; auth/permission/validation errors are not", async () => {
    expect(((await call(502, {})) as GitHubApiError).retryable).toBe(true);
    expect(((await call(429, {})) as GitHubApiError).retryable).toBe(true);
    expect(
      ((await call(403, { message: "You have exceeded a secondary rate limit" })) as GitHubApiError)
        .retryable,
    ).toBe(true);
    expect(((await call(403, {}, { "retry-after": "60" })) as GitHubApiError).retryable).toBe(true);
    expect(
      ((await call(403, { message: "Resource not accessible by integration" })) as GitHubApiError)
        .retryable,
    ).toBe(false);
    expect(((await call(401, {})) as GitHubApiError).retryable).toBe(false);
    expect(((await call(422, {})) as GitHubApiError).retryable).toBe(false);
    const net = (await githubRequest(
      async () => {
        throw new TypeError("fetch failed");
      },
      "token x",
      "GET",
      "/x",
    ).catch((e: unknown) => e)) as GitHubApiError;
    expect(net.retryable).toBe(true);
  });

  it("an error message never carries the authorization header", async () => {
    const err = (await githubRequest(
      async () => new Response(JSON.stringify({ message: "nope" }), { status: 500 }),
      "token ghs_SECRET",
      "GET",
      "/x",
    ).catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain("ghs_SECRET");
  });
});
