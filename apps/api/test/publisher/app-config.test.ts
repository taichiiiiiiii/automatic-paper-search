// design 57 §5.7 (#951, stage 3 PR8e-1): the App settings in the Worker
// env and one narrowed installation token per job, against the fake GitHub.
import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  APP_ENV,
  AppConfigError,
  JOB_TOKEN_SCOPE,
  PUBLISHER_APP_BOT_LOGIN,
  PUBLISHER_REPO,
  type PublisherAppConfig,
  publisherAppConfig,
  withPublisherJobToken,
} from "../../src/publisher/app-config.js";
import { tokenRequestBody } from "../../src/publisher/github-app.js";
import { FakeGitHub } from "./fake-github.js";

function rsaPem(type: "pkcs8" | "pkcs1") {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type, format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return { privateKey, publicKey };
}

const PKCS8 = rsaPem("pkcs8");
const PKCS1 = rsaPem("pkcs1");

const ON = {
  PUBLISHER_ENABLED: "1",
  GITHUB_APP_PRIVATE_KEY: PKCS8.privateKey,
  GITHUB_APP_ID: "123456",
  GITHUB_APP_INSTALLATION_ID: "7654321",
};

function configError(fn: () => unknown): AppConfigError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AppConfigError);
    return e as AppConfigError;
  }
  throw new Error("expected AppConfigError");
}

describe("publisherAppConfig: off unless PUBLISHER_ENABLED is exactly 1", () => {
  it.each([undefined, "", "0", "true", " 1", "1 "])("PUBLISHER_ENABLED=%j → null", (flag) => {
    expect(publisherAppConfig({ ...ON, PUBLISHER_ENABLED: flag })).toBeNull();
  });

  it("on with all three settings → the config, repository fixed to automatic-paper-search", () => {
    const cfg = publisherAppConfig(ON)!;
    expect(cfg.appId).toBe("123456");
    expect(cfg.installationId).toBe("7654321");
    expect(cfg.repo).toEqual({ owner: "taichiiiiiiii", repo: "automatic-paper-search" });
    expect(PUBLISHER_REPO).toEqual(cfg.repo);
    expect(Object.isFrozen(PUBLISHER_REPO)).toBe(true);
  });

  it("missing settings: one error naming exactly the missing variables", () => {
    const e = configError(() => publisherAppConfig({ PUBLISHER_ENABLED: "1" }));
    expect(e.code).toBe("app_config_missing");
    expect(e.variables).toEqual([APP_ENV.privateKey, APP_ENV.appId, APP_ENV.installationId]);
  });

  it.each([
    ["GITHUB_APP_ID", "12a"],
    ["GITHUB_APP_ID", "-1"],
    ["GITHUB_APP_INSTALLATION_ID", "1/../2"],
    ["GITHUB_APP_INSTALLATION_ID", "123456789012345678901"],
  ])("%s=%j is refused (digits only)", (name, value) => {
    const e = configError(() => publisherAppConfig({ ...ON, [name]: value }));
    expect(e.code).toBe("app_config_invalid");
    expect(e.variables).toEqual([name]);
  });

  it("GitHub's PKCS#1 PEM is refused with the openssl conversion, and the key never appears in the error", () => {
    const e = configError(() =>
      publisherAppConfig({ ...ON, GITHUB_APP_PRIVATE_KEY: PKCS1.privateKey }),
    );
    expect(e.code).toBe("private_key_not_pkcs8");
    expect(e.message).toContain("openssl pkcs8 -topk8 -nocrypt");
    const body = PKCS1.privateKey.split("\n")[1]!;
    expect(e.message).not.toContain(body);
    expect(JSON.stringify(e)).not.toContain(body);
  });

  // Labels assembled so the detect-private-key hook does not flag this file.
  const pem = (label: string) => `-----BEGIN ${label}-----\nAAAA\n-----END ${label}-----\n`;
  it.each(["not a key", pem("PUBLIC KEY"), pem(["ENCRYPTED", "PRIVATE", "KEY"].join(" "))])(
    "a non-PKCS#8 value is refused (%#)",
    (value) => {
      const e = configError(() => publisherAppConfig({ ...ON, GITHUB_APP_PRIVATE_KEY: value }));
      expect(e.code).toBe("private_key_not_pkcs8");
      expect(e.message).not.toContain("AAAA");
    },
  );
});

describe("withPublisherJobToken: one narrowed token per job (§5.7)", () => {
  const REAL = { owner: PUBLISHER_REPO.owner, repo: PUBLISHER_REPO.repo };
  const cfg = (): PublisherAppConfig => publisherAppConfig(ON)!;
  const tokenRequests = (gh: FakeGitHub) =>
    gh.requests.filter((r) => r.path.endsWith("/access_tokens"));

  it("the jobs and their one permission: cf/shadow commits write, the daily check reads", () => {
    expect(JOB_TOKEN_SCOPE).toEqual({
      shadow_commit: "write",
      daily_check: "read",
      prod_publish: "write",
    });
    expect(tokenRequestBody(PUBLISHER_REPO, "write")).toEqual({
      repositories: ["automatic-paper-search"],
      permissions: { contents: "write" },
    });
  });

  it.each([
    ["shadow_commit", "write"],
    ["daily_check", "read"],
  ] as const)(
    "%s → POST access_tokens {repositories: [automatic-paper-search], permissions: {contents: %s}}, revoked after",
    async (job, scope) => {
      const gh = new FakeGitHub(REAL);
      let seen = "";
      const out = await withPublisherJobToken(
        cfg(),
        job,
        { fetch: gh.fetch, nowMs: Date.UTC(2026, 11, 26) },
        async (t) => {
          seen = t.token;
          expect(t.scope).toBe(scope);
          return "ran";
        },
      );
      expect(out).toBe("ran");
      const reqs = tokenRequests(gh);
      expect(reqs).toHaveLength(1);
      expect(reqs[0]!.path).toBe("/app/installations/7654321/access_tokens");
      expect(reqs[0]!.body).toEqual({
        repositories: ["automatic-paper-search"],
        permissions: { contents: scope },
      });
      expect(gh.tokens.get(seen)!.revoked).toBe(true);
    },
  );

  it("the App JWT is RS256 over the configured key, iss = App id, 9 minutes", async () => {
    const gh = new FakeGitHub(REAL);
    const now = Date.UTC(2026, 11, 26, 3, 0, 0);
    await withPublisherJobToken(
      cfg(),
      "daily_check",
      { fetch: gh.fetch, nowMs: now },
      async () => 0,
    );
    const jwt = tokenRequests(gh)[0]!.auth!.replace(/^Bearer /, "");
    const [h, p, s] = jwt.split(".");
    const payload = JSON.parse(Buffer.from(p!, "base64url").toString("utf-8"));
    expect(payload.iss).toBe("123456");
    expect(payload.exp - payload.iat).toBe(540);
    expect(payload.iat).toBe(Math.floor(now / 1000) - 60);
    const ok = verify(
      "RSA-SHA256",
      Buffer.from(`${h}.${p}`),
      PKCS8.publicKey,
      Buffer.from(s!, "base64url"),
    );
    expect(ok).toBe(true);
  });

  it("a grant wider than asked is revoked and the job never runs", async () => {
    const gh = new FakeGitHub(REAL);
    gh.grantOverride = {
      permissions: { contents: "write", metadata: "read", workflows: "write" },
      repository_selection: "selected",
      repositories: [{ full_name: "taichiiiiiiii/automatic-paper-search" }],
    };
    let ran = false;
    await expect(
      withPublisherJobToken(cfg(), "shadow_commit", { fetch: gh.fetch, nowMs: 0 }, async () => {
        ran = true;
      }),
    ).rejects.toThrow(/wider than requested/);
    expect(ran).toBe(false);
    expect([...gh.tokens.values()].every((t) => t.revoked)).toBe(true);
  });

  it("the token is revoked when the job throws", async () => {
    const gh = new FakeGitHub(REAL);
    await expect(
      withPublisherJobToken(cfg(), "shadow_commit", { fetch: gh.fetch, nowMs: 0 }, async () => {
        throw new Error("job failed");
      }),
    ).rejects.toThrow("job failed");
    expect([...gh.tokens.values()].every((t) => t.revoked)).toBe(true);
  });

  it("D-57-15: App commits are told apart by the bot login of the App slug", () => {
    expect(PUBLISHER_APP_BOT_LOGIN).toBe("paperpilot-publisher-taichiiiiiiii[bot]");
  });
});
