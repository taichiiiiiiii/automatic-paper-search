// design 57 §5.6・§5.7・§10 (#958, stage 3 PR8e-2): the daily check as the
// Worker's Cron runs it — the REAL Publisher DO (in-memory storage) keeps the
// anchor tips and the open findings, the fake GitHub answers with a
// contents: read token, and the findings reach the watchdog's problems.
import { generateKeyPairSync } from "node:crypto";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it } from "vitest";
import type { PublisherBackend } from "../../src/durable/publisher-object.js";
import { PUBLISHER_APP_BOT_LOGIN, PUBLISHER_REPO } from "../../src/publisher/app-config.js";
import { type DailyFinding, evaluateDailyCheck } from "../../src/publisher/daily-check.js";
import { capFindings, runPublisherDailyCheck } from "../../src/publisher/daily-run.js";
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
  world.clock.advance(86_400_000);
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
      reason: "checked the commit by hand: expected",
    });
    expect(ack.body).toMatchObject({ acked: [first[0]!.key], unknown: ["publisher-daily:x"] });
    // S1: closing is visible: one follow-up problem, not silence.
    expect(keysOf(await run())).toEqual(["publisher-daily:findings_acked:-:-"]);
  });

  it("the next day: an App commit on develop (committer = the bot) and a rewritten cf/shadow", async () => {
    const s1 = appOnShadow("a");
    gh.refs.set(SHADOW, s1);
    await run();
    const ack = Object.keys(world.state().daily_findings);
    await world.call("ack_daily_findings", { keys: ack, reason: "test" });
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
  const acksOf = () => world.state().alerts.filter((a: any) => a.kind === "daily_findings_acked");

  it("M1: two App commits with 250 disallowed files each: the run records, the anchor advances, the report is truncated", async () => {
    const files = (tag: string) =>
      Object.fromEntries(
        Array.from({ length: 250 }, (_, i) => [`apps/api/src/${tag}${i}.ts`, "x"]),
      );
    const a = gh.seedCommit([t], files("a"), { login: BOT });
    const b = gh.seedCommit([a], files("b"), { login: BOT });
    gh.refs.set("heads/develop", b);
    await run(); // first run: anchors at b's... develop tip, nothing to walk
    const a2 = gh.seedCommit([b], files("c"), { login: BOT });
    const b2 = gh.seedCommit([a2], files("d"), { login: BOT });
    gh.refs.set("heads/develop", b2);
    const problems = await run();
    expect(daily()!.tips!.develop).toBe(b2);
    expect(daily()!.fail_streak).toBe(0);
    const stored = Object.keys(world.state().daily_findings);
    expect(stored).toContain("publisher-daily:findings_truncated:-:-");
    expect(stored.length).toBeLessThanOrEqual(200);
    expect(keysOf(problems)).toContain("publisher-daily:findings_truncated:-:-");
  });

  it("M1: a 1500-character path is stored with a clipped key and the anchor advances", async () => {
    const long = `apps/api/src/${"p".repeat(1500)}.ts`;
    const long2 = `apps/api/src/${"p".repeat(1500)}.js`;
    await run();
    const d = gh.seedCommit([t], { [long]: "x", [long2]: "y" }, { login: BOT });
    gh.refs.set("heads/develop", d);
    const problems = await run();
    expect(daily()!.tips!.develop).toBe(d);
    const keys = keysOf(problems).filter((k) => k.startsWith("publisher-daily:path_outside_p:"));
    expect(keys).toHaveLength(2); // same prefix, different hash: not merged
    for (const k of keys) {
      const path = k.split(":").slice(3).join(":");
      expect(path).toMatch(/^apps\/api\/src\/p+…[0-9a-f]{8}$/);
      expect(path.length).toBeLessThanOrEqual(1000);
    }
    const f = world.state().daily_findings[keys[0]!]!;
    expect(f.path!.length).toBeLessThanOrEqual(1000);
  });

  it("cap arithmetic: the overflow row is not counted in the dropped number and costs no extra row", async () => {
    await run();
    const mk = (n: number, tag: string) =>
      Array.from({ length: n }, (_, i) => ({
        key: `publisher-daily:walk_incomplete:-:${tag}${i}`,
        kind: "walk_incomplete",
        sha: null,
        path: `${tag}${i}`,
        message: "m",
      }));
    const rec = (findings: unknown[]) =>
      world.call("record_daily_check", {
        expected_tips: daily()!.tips,
        tips: daily()!.tips,
        findings,
      });
    expect((await rec(mk(200, "a"))).status).toBe(200);
    expect(Object.keys(world.state().daily_findings)).toHaveLength(200);
    await rec(mk(5, "b")); // 205 -> drop 6 (5 + 1 for the overflow row) -> 200 rows
    const dropped = "publisher-daily:findings_dropped:-:-";
    let st = world.state().daily_findings;
    expect(Object.keys(st)).toHaveLength(200);
    expect(st[dropped]!.message).toContain("今回 6 件");
    await rec(mk(3, "c")); // overflow row exists: 203 -> drop exactly 3
    st = world.state().daily_findings;
    expect(Object.keys(st)).toHaveLength(200);
    expect(st[dropped]!.message).toContain("今回 3 件");
  });

  it("M1: a malformed finding is skipped and counted, the run is not refused; bad tips still are", async () => {
    await run();
    const ok = {
      key: "publisher-daily:walk_incomplete:-:-",
      kind: "walk_incomplete",
      sha: null,
      path: null,
      message: "m",
    };
    const next = { develop: "a".repeat(40), shadow: null };
    const r = await world.call("record_daily_check", {
      expected_tips: daily()!.tips,
      tips: next,
      findings: [ok, { key: "nope" }, 7, { ...ok, path: "x".repeat(2000) }],
    });
    expect(r.status).toBe(200);
    expect(daily()!.tips).toEqual(next);
    expect(Object.keys(world.state().daily_findings).sort()).toEqual([
      "publisher-daily:findings_invalid:-:-",
      ok.key,
    ]);
    for (const bad of [
      { expected_tips: next, tips: null, findings: [] },
      { expected_tips: "x", tips: next, findings: [] },
      { expected_tips: next, error: "Bad Code!" },
    ]) {
      expect((await world.call("record_daily_check", bad)).status).toBe(400);
    }
  });

  it("S1: ack needs a reason, writes an audit row, leaves one deduped follow-up problem", async () => {
    const x = appOnShadow("x");
    gh.refs.set(SHADOW, x);
    const [f] = await run();
    for (const reason of [undefined, "", "   ", 5]) {
      const r = await world.call("ack_daily_findings", { keys: [f!.key], reason });
      expect(r.status).toBe(400);
    }
    expect(world.state().daily_findings[f!.key]).toBeDefined();
    expect(acksOf()).toHaveLength(0);
    await world.call("ack_daily_findings", { keys: [f!.key], reason: "expected: my test commit" });
    expect(acksOf()).toHaveLength(1);
    expect(acksOf()[0]!.detail).toContain("expected: my test commit");
    expect(acksOf()[0]!.detail).toContain(f!.key);
    const follow = "publisher-daily:findings_acked:-:-";
    expect(keysOf(await run())).toEqual([follow]);
    expect(world.state().daily_findings[follow]!.message).toContain("1 件");
    // Closing the follow-up itself leaves no further follow-up (audit row only).
    await world.call("ack_daily_findings", { keys: [follow], reason: "seen" });
    expect(await run()).toEqual([]);
    expect(acksOf()).toHaveLength(2);
  });

  const stuck = (path = "refs/heads/develop") => ({
    key: `publisher-daily:walk_incomplete:-:${path}`,
    kind: "walk_incomplete",
    sha: null,
    path,
    message: "stuck",
  });
  /** #960 (N1): the reset's key ends with its time; the first open one for develop `d`. */
  const AR = (d: string) =>
    Object.keys(world.state().daily_findings).find((k) =>
      k.startsWith(`publisher-daily:anchor_reset:${d}:`),
    )!;
  const ARS = (d: string) =>
    Object.keys(world.state().daily_findings)
      .filter((k) => k.startsWith(`publisher-daily:anchor_reset:${d}:`))
      .sort();

  it("reset_daily_anchor: tips format + reason, audit row, clears the fail streak", async () => {
    await run();
    const before = daily()!;
    await world.call("record_daily_check", {
      expected_tips: before.tips,
      tips: before.tips,
      findings: [stuck()],
    });
    const good = { develop: "b".repeat(40), shadow: null };
    for (const body of [
      { tips: good },
      { tips: good, reason: " " },
      { tips: { develop: "xyz", shadow: null }, reason: "r" },
      { tips: { develop: good.develop }, reason: "r" },
      { tips: null, reason: "r" },
    ]) {
      expect((await world.call("reset_daily_anchor", body)).status).toBe(400);
    }
    expect(daily()!.tips).toEqual(before.tips);
    const r = await world.call("reset_daily_anchor", {
      tips: good,
      reason: "too_many_commits: skipped by hand",
    });
    expect(r.status).toBe(200);
    expect(daily()!.tips).toEqual(good);
    expect(daily()!.fail_streak).toBe(0);
    const a = world.state().alerts.filter((x: any) => x.kind === "daily_anchor_reset");
    expect(a).toHaveLength(1);
    expect(a[0]!.detail).toContain("too_many_commits: skipped by hand");
    expect(a[0]!.detail).toContain(good.develop);
  });

  it("M2: reset with no stuck walk and no fail streak is 409 reset_not_needed", async () => {
    await run();
    const before = daily()!;
    expect(daily()!.fail_streak).toBe(0);
    const r = await world.call("reset_daily_anchor", {
      tips: { develop: "b".repeat(40), shadow: null },
      reason: "skip",
    });
    expect(r).toMatchObject({ status: 409, body: { error: "reset_not_needed" } });
    expect(daily()!.tips).toEqual(before.tips);
    expect(world.state().alerts.filter((x: any) => x.kind === "daily_anchor_reset")).toHaveLength(
      0,
    );
    // A walk_incomplete for the shadow ref does not license moving develop.
    await world.call("record_daily_check", {
      expected_tips: before.tips,
      tips: before.tips,
      findings: [stuck("refs/heads/cf/shadow")],
    });
    expect(
      (
        await world.call("reset_daily_anchor", {
          tips: { develop: "b".repeat(40), shadow: null },
          reason: "skip",
        })
      ).status,
    ).toBe(409);
  });

  it("M2: a valid reset leaves a visible anchor_reset finding; ack is refused until a run reported it", async () => {
    await run();
    await world.call("record_daily_check", {
      expected_tips: daily()!.tips,
      tips: daily()!.tips,
      findings: [stuck()],
    });
    const good = { develop: "b".repeat(40), shadow: null };
    expect((await world.call("reset_daily_anchor", { tips: good, reason: "stuck" })).status).toBe(
      200,
    );
    expect(Object.keys(world.state().daily_findings)).toContain(AR(good.develop));
    const msg = world.state().daily_findings[AR(good.develop)]!.message;
    expect(msg).toContain("b".repeat(12));
    expect(msg).toContain("確かめていない");
    // (b) not reported yet → refused, finding stays
    const early = await world.call("ack_daily_findings", {
      keys: [AR(good.develop)],
      reason: "ok",
    });
    expect(early).toMatchObject({ status: 409, body: { error: "not_yet_reported" } });
    expect(world.state().daily_findings[AR(good.develop)]).toBeDefined();
    // the next run's result carries it
    expect(keysOf(await run())).toContain(AR(good.develop));
    // (c) after a run it can be closed; the follow-up needs a later run too
    const ok = await world.call("ack_daily_findings", { keys: [AR(good.develop)], reason: "seen" });
    expect(ok.status).toBe(200);
    const follow = "publisher-daily:findings_acked:-:-";
    expect((await world.call("ack_daily_findings", { keys: [follow], reason: "x" })).status).toBe(
      409,
    );
  });

  /** A daily run's result recorded directly (no GitHub): `findings` seen at the current clock. */
  const recordRun = async (
    tips: { develop: string; shadow: string | null },
    findings: unknown[],
  ) => {
    world.clock.advance(86_400_000);
    const r = await world.call("record_daily_check", {
      expected_tips: daily()?.tips ?? null,
      tips,
      findings,
    });
    expect(r.status).toBe(200);
  };

  it("#960 N1: a second reset at the same develop is a new finding, not closable before a run reported it", async () => {
    const B = "b".repeat(40);
    const C = "c".repeat(40);
    await recordRun({ develop: t, shadow: null }, [stuck()]);
    world.clock.advance(1_000);
    expect(
      (await world.call("reset_daily_anchor", { tips: { develop: B, shadow: null }, reason: "r1" }))
        .status,
    ).toBe(200);
    const [first] = ARS(B);
    // A daily run reports it; the cf/shadow walk is stuck in that run.
    await recordRun({ develop: B, shadow: null }, [stuck("refs/heads/cf/shadow")]);
    world.clock.advance(1_000);
    // Same develop tip, only the cf/shadow anchor moves.
    expect(
      (await world.call("reset_daily_anchor", { tips: { develop: B, shadow: C }, reason: "r2" }))
        .status,
    ).toBe(200);
    const keys = ARS(B);
    expect(keys).toHaveLength(2);
    const second = keys.find((k) => k !== first)!;
    const f2 = world.state().daily_findings[second]!;
    expect(f2.first_seen_at).toBe(world.clock.now);
    expect(f2.message).toContain("c".repeat(12));
    // The first was reported by a run: closable. The second was not: 409.
    expect(
      (await world.call("ack_daily_findings", { keys: [second], reason: "x" })).body,
    ).toMatchObject({ error: "not_yet_reported" });
    expect((await world.call("ack_daily_findings", { keys: [first], reason: "x" })).status).toBe(
      200,
    );
    expect(world.state().daily_findings[second]).toBeDefined();
  });

  it("#960 (2): with only develop stuck, a reset that also moves cf/shadow is refused", async () => {
    await recordRun({ develop: t, shadow: null }, [stuck()]);
    const before = daily()!.tips;
    const both = await world.call("reset_daily_anchor", {
      tips: { develop: "b".repeat(40), shadow: "c".repeat(40) },
      reason: "both",
    });
    expect(both).toMatchObject({ status: 409, body: { error: "reset_moves_healthy_ref" } });
    expect(daily()!.tips).toEqual(before);
    // Only cf/shadow stuck: moving develop too is refused, moving cf/shadow alone is not.
    await recordRun({ develop: t, shadow: null }, [stuck("refs/heads/cf/shadow")]);
    expect(
      (
        await world.call("reset_daily_anchor", {
          tips: { develop: "b".repeat(40), shadow: "c".repeat(40) },
          reason: "both",
        })
      ).body,
    ).toMatchObject({ error: "reset_moves_healthy_ref" });
    expect(
      (
        await world.call("reset_daily_anchor", {
          tips: { develop: t, shadow: "c".repeat(40) },
          reason: "shadow",
        })
      ).status,
    ).toBe(200);
  });

  it("#960 (3): a walk_incomplete the latest run no longer reported licenses no reset", async () => {
    await recordRun({ develop: t, shadow: null }, [stuck()]);
    // The next run finished the walk (no walk_incomplete); the old finding stays open (sticky).
    await recordRun({ develop: t, shadow: null }, []);
    expect(world.state().daily_findings[stuck().key]).toBeDefined();
    const r = await world.call("reset_daily_anchor", {
      tips: { develop: "b".repeat(40), shadow: null },
      reason: "late",
    });
    expect(r).toMatchObject({ status: 409, body: { error: "reset_not_needed" } });
  });

  it("L4: reset to shadow:null is refused when the previous shadow is set", async () => {
    await run();
    const tips = { develop: t, shadow: c0 };
    await world.call("record_daily_check", {
      expected_tips: daily()!.tips,
      tips,
      findings: [stuck()],
    });
    const r = await world.call("reset_daily_anchor", {
      tips: { develop: "b".repeat(40), shadow: null },
      reason: "x",
    });
    expect(r).toMatchObject({ status: 400, body: { error: "bad_tips" } });
    expect(daily()!.tips).toEqual(tips);
  });

  it("L1/L2: ref-level findings survive the cap; the truncation message names the range", async () => {
    const mk = (n: number): DailyFinding[] =>
      Array.from({ length: n }, (_, i) => ({
        key: `publisher-daily:path_outside_p:${"a".repeat(40)}:f${i}`,
        kind: "path_outside_p",
        sha: "a".repeat(40),
        path: `f${i}`,
        message: "m",
      }));
    const sr: DailyFinding = {
      key: `publisher-daily:shadow_rewritten:${"d".repeat(40)}:-`,
      kind: "shadow_rewritten",
      sha: "d".repeat(40),
      path: null,
      message: "rewritten",
    };
    const out = capFindings([...mk(250), sr], "develop aaa→bbb");
    expect(out).toHaveLength(200);
    expect(out.map((f) => f.key)).toContain(sr.key);
    expect(out[199]!.message).toContain("develop aaa→bbb");
  });

  it("L3: clipPath does not cut a surrogate pair", () => {
    const path = `${"a".repeat(899)}😀${"b".repeat(200)}`;
    const key = evaluateDailyCheck({
      ledger: [],
      app_commits: [],
      shadow: { previous_tip: null, current_tip: null, contains_previous: null },
      walk_problems: [{ ref: path, reason: "too_many_commits" }],
    })[0]!.path!;
    const head = key.split("…")[0]!;
    expect(head).toBe("a".repeat(899));
  });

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
        body: JSON.stringify({ keys: ["publisher-daily:none:-:-"], reason: "test" }),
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
