// design 57 §5.6・§5.7・§10 (#958, stage 3 PR8e-2): the daily check as the
// Worker's Cron runs it — the REAL Publisher DO (in-memory storage) keeps the
// anchor tips and the open findings, the fake GitHub answers with a
// contents: read token, and the findings reach the watchdog's problems.
import { generateKeyPairSync } from "node:crypto";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import type { PublisherBackend } from "../../src/durable/publisher-object.js";
import { PUBLISHER_APP_BOT_LOGIN, PUBLISHER_REPO } from "../../src/publisher/app-config.js";
import { runPublisherDailyCheck } from "../../src/publisher/daily-run.js";
import { DAILY_FAIL_ALERT_STREAK } from "../../src/publisher/daily-state.js";
import { createPublisherHandler } from "../../src/routes/publisher.js";
import type { Env } from "../../src/types.js";
import {
  checkPublisherDaily,
  runScheduled,
  type WatchdogKv,
} from "../../src/watchdog/scheduled.js";
import { FakeGitHub } from "./fake-github.js";
import { World } from "./harness.js";

const KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

const ON = {
  PUBLISHER_ENABLED: "1",
  GITHUB_APP_PRIVATE_KEY: KEY,
  GITHUB_APP_ID: "6393265",
  GITHUB_APP_INSTALLATION_ID: "1234567",
};
const BOT = PUBLISHER_APP_BOT_LOGIN;
const SHADOW = "heads/cf/shadow";

let gh: FakeGitHub;
let world: World;
let publisher: PublisherBackend;
let c0: string;
let t: string;
let now: number;

const repoWrites = () =>
  gh.requests.filter((r) => r.method !== "GET" && r.path.startsWith("/repos/"));
const keysOf = (ps: { key: string }[]) => ps.map((p) => p.key).sort();
const run = async (env: Record<string, string | undefined> = ON) => {
  now += 86_400_000;
  return runPublisherDailyCheck(env, { fetch: gh.fetch, nowMs: now, publisher, log: () => {} });
};
const daily = () => world.state().daily.check;
/** A stage-3-shaped App commit `[c0, T]` changing one served theme file (its diff vs T is P only). */
const appOnShadow = (slug: string) =>
  gh.seedCommit(
    [c0, t],
    { [`${SERVED_REPO_PREFIX}themes/${slug}/lineage.json`]: "{}" },
    { login: BOT, base: t },
  );

beforeEach(() => {
  gh = new FakeGitHub({ owner: PUBLISHER_REPO.owner, repo: PUBLISHER_REPO.repo });
  gh.appLogin = BOT;
  c0 = gh.seedCommit([], { "apps/web/app/page.tsx": "page", "data/state/seen_ids.json": "[]" });
  t = gh.seedCommit([c0], { "README.md": "readme" });
  gh.refs.set("heads/develop", t);
  world = new World({ channel: "shadow" });
  publisher = (op, body) =>
    world.pub.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
  now = Date.UTC(2026, 11, 26, 0, 30);
});

describe("runPublisherDailyCheck: anchor tips in the DO, contents: read only", () => {
  it("off (PUBLISHER_ENABLED not 1): no GitHub request, no DO row, no problem", async () => {
    for (const flag of [undefined, "", "0", "true"]) {
      expect(await run({ ...ON, PUBLISHER_ENABLED: flag })).toEqual([]);
    }
    expect(gh.requests).toHaveLength(0);
    expect(daily()).toBeUndefined();
  });

  it("first run: anchors develop at its tip, walks all of cf/shadow, finds an unledgered App commit; read token only", async () => {
    const x = appOnShadow("x");
    gh.refs.set(SHADOW, x);
    const problems = await run();
    expect(keysOf(problems)).toEqual([`publisher-daily:unledgered_app_commit:${x}:-`]);
    expect(problems[0]!.message).toContain("台帳に無い GitHub App の commit");
    expect(daily()!.tips).toEqual({ develop: t, shadow: x });
    expect(daily()!.fail_streak).toBe(0);
    // §5.7: one token, contents: read, this repository only; revoked; nothing written.
    const tokens = gh.requests.filter((r) => r.path.endsWith("/access_tokens"));
    expect(tokens.map((r) => r.body)).toEqual([
      { repositories: [PUBLISHER_REPO.repo], permissions: { contents: "read" } },
    ]);
    expect(gh.requests.filter((r) => r.path === "/installation/token")).toHaveLength(1);
    expect(repoWrites()).toHaveLength(0);
  });

  it("findings are sticky: the next run walks past the commit but the problem stays until acknowledged", async () => {
    const x = appOnShadow("x");
    gh.refs.set(SHADOW, x);
    const first = await run();
    expect(first).toHaveLength(1);
    const seen = world.state().daily_findings[first[0]!.key]!.first_seen_at;
    // Nothing new: the walk is empty, the open finding is still reported.
    const second = await run();
    expect(keysOf(second)).toEqual(keysOf(first));
    expect(daily()!.tips).toEqual({ develop: t, shadow: x });
    expect(world.state().daily_findings[first[0]!.key]!.first_seen_at).toBe(seen);
    const ack = await world.call("ack_daily_findings", {
      keys: [first[0]!.key, "publisher-daily:x"],
    });
    expect(ack.body).toMatchObject({ acked: [first[0]!.key], unknown: ["publisher-daily:x"] });
    expect(await run()).toEqual([]);
  });

  it("the next day: an App commit on develop (committer = the bot) and a rewritten cf/shadow", async () => {
    const s1 = appOnShadow("a");
    gh.refs.set(SHADOW, s1);
    await run();
    const ack = Object.keys(world.state().daily_findings);
    await world.call("ack_daily_findings", { keys: ack });
    // develop gets an App commit; cf/shadow is force-pushed to a line without s1.
    const d = gh.seedCommit([t], { "apps/api/src/evil.ts": "x" }, { login: BOT });
    gh.refs.set("heads/develop", d);
    const s2 = appOnShadow("b");
    gh.refs.set(SHADOW, s2);
    const kinds = (await run()).map((p) => p.key.split(":")[1]).sort();
    expect(kinds).toContain("unledgered_app_commit");
    expect(kinds).toContain("path_outside_p");
    expect(kinds).toContain("shadow_rewritten");
    const keys = Object.keys(world.state().daily_findings);
    expect(keys).toContain(`publisher-daily:path_outside_p:${d}:apps/api/src/evil.ts`);
    expect(daily()!.tips).toEqual({ develop: d, shadow: s2 });
  });

  it(`a run that cannot finish keeps the anchor; reported from ${DAILY_FAIL_ALERT_STREAK} failures in a row`, async () => {
    await run();
    const anchor = daily()!.tips;
    expect(anchor).toEqual({ develop: t, shadow: null });
    const d = gh.seedCommit([t], { "README.md": "2" });
    gh.refs.set("heads/develop", d);
    gh.faults = [{ method: "GET", path: /\/compare\//, status: 502, times: 10 }];
    expect(await run()).toEqual([]);
    expect(daily()).toMatchObject({ tips: anchor, fail_streak: 1, last_error: "github_502" });
    const second = await run();
    expect(keysOf(second)).toEqual(["publisher-daily:check_failed"]);
    expect(second[0]!.message).toContain("2 回続けて");
    expect(daily()!.tips).toEqual(anchor);
    gh.faults = [];
    expect(await run()).toEqual([]);
    expect(daily()).toMatchObject({ tips: { develop: d, shadow: null }, fail_streak: 0 });
  });

  it("missing App settings while on: one problem naming the variables, no GitHub request", async () => {
    const problems = await run({ PUBLISHER_ENABLED: "1", GITHUB_APP_ID: "1" });
    expect(keysOf(problems)).toEqual(["publisher-daily:app_config"]);
    expect(problems[0]!.message).toContain("GITHUB_APP_PRIVATE_KEY");
    expect(problems[0]!.message).not.toContain("BEGIN");
    expect(gh.requests).toHaveLength(0);
  });
});

describe("DO ops of the daily check", () => {
  it("record_daily_check is compare-and-set on the anchor (a racing run cannot move it back)", async () => {
    const tips = { develop: t, shadow: null };
    const a = await world.call("record_daily_check", { expected_tips: null, tips, findings: [] });
    expect(a.status).toBe(200);
    const b = await world.call("record_daily_check", {
      expected_tips: null,
      tips: { develop: c0, shadow: null },
      findings: [],
    });
    expect(b).toMatchObject({ status: 409, body: { error: "daily_tips_moved" } });
    expect(daily()!.tips).toEqual(tips);
    // Once cf/shadow was seen, the anchor never goes back to null.
    await world.call("record_daily_check", {
      expected_tips: tips,
      tips: { develop: t, shadow: c0 },
      findings: [],
    });
    const c = await world.call("record_daily_check", {
      expected_tips: { develop: t, shadow: c0 },
      tips: { develop: t, shadow: null },
      findings: [],
    });
    expect(c).toMatchObject({ status: 400, body: { error: "bad_tips" } });
  });

  it("the route never exposes the internal ops (the Workflow token cannot move the anchor)", async () => {
    const handler = createPublisherHandler({ publisher: () => publisher });
    const env = { PUBLISHER_ENABLED: "1", PUBLISHER_TOKEN: "tok" } as unknown as Env;
    for (const op of ["daily_check_input", "record_daily_check"]) {
      const res = await handler(
        new Request(`https://api.test/api/publisher/${op}`, {
          method: "POST",
          headers: { authorization: "Bearer tok", "content-type": "application/json" },
          body: JSON.stringify({
            expected_tips: null,
            tips: { develop: t, shadow: null },
            findings: [],
          }),
        }),
        env,
        op,
      );
      expect(res.status).toBe(404);
    }
    expect(daily()).toBeUndefined();
    // The operator's acknowledgement is a route op (bearer).
    const ack = await handler(
      new Request("https://api.test/api/publisher/ack_daily_findings", {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json" },
        body: JSON.stringify({ keys: ["publisher-daily:none:-:-"] }),
      }),
      env,
      "ack_daily_findings",
    );
    expect(ack.status).toBe(200);
  });

  it("the state summary shows the anchor and the open finding keys", async () => {
    const x = appOnShadow("x");
    gh.refs.set(SHADOW, x);
    await run();
    const s = (await (await publisher("state", null)).json()) as Record<string, any>;
    expect(s.daily_check.tips).toEqual({ develop: t, shadow: x });
    expect(s.daily_check.open_findings).toEqual([`publisher-daily:unledgered_app_commit:${x}:-`]);
  });
});

describe("watchdog: the daily check's problems reach alert.yml through runScheduled", () => {
  const kv = (): WatchdogKv => {
    const store: Record<string, string> = {};
    return {
      get: async (k) => store[k] ?? null,
      put: async (k, v) => {
        store[k] = v;
      },
    };
  };
  const baseEnv = (over: Partial<Env> = {}): Env =>
    ({
      GH_OWNER: "o",
      GH_REPO: "r",
      GH_WORKFLOW_FILE: "theme-on-demand.yml",
      GH_REF: "develop",
      DISPATCH_MODE: "dry-run",
      CONFIG_KV: { get: async () => "true" },
      ...over,
    }) as Env;
  // GitHub App calls go to the fake; every other watchdog probe gets a 503.
  const fetchAll = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (/^https:\/\/api\.github\.com\/(app\/|installation\/|repos\/taichiiiiiiii\/)/.test(url)) {
      return gh.fetch(url, init);
    }
    return new Response("down", { status: 503 });
  };

  it("on: the open finding is one of the watchdog's problems (deduped key)", async () => {
    const x = appOnShadow("x");
    gh.refs.set(SHADOW, x);
    const r = await runScheduled(baseEnv(ON as Partial<Env>), now, {
      fetch: fetchAll as never,
      kv: kv(),
      publisher,
      log: () => {},
    });
    expect(r.problems.map((p) => p.key)).toContain(`publisher-daily:unledgered_app_commit:${x}:-`);
  });

  it("off: no publisher problem and no App request", async () => {
    const r = await runScheduled(baseEnv(), now, {
      fetch: fetchAll as never,
      kv: kv(),
      publisher,
      log: () => {},
    });
    expect(r.problems.some((p) => p.key.startsWith("publisher-daily:"))).toBe(false);
    expect(gh.requests).toHaveLength(0);
    expect(
      await checkPublisherDaily(
        baseEnv(),
        { fetch: fetchAll as never, publisher },
        new Date(now),
        () => {},
      ),
    ).toEqual([]);
  });
});
