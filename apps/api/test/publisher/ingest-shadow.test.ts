// design 57 §5.6 (#964, stage 3 PR8e-3b): the ingest endpoint end to end —
// the route with the ingest token(s), the REAL Publisher DO (in-memory
// storage), the fake GitHub with a contents: read App token. Nothing is
// queued and nothing is written to GitHub; one row per writer run attempt.
//
// Paths are built from SERVED_REPO_PREFIX (this test reads no repo file, so
// it stays out of the gate's data-only test selection, G8).
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  SERVED_REPO_PREFIX,
  servedFilesDigestText,
} from "@paperpilot/core/served-paths";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fromRows, Publisher, type PublisherBackend } from "../../src/durable/publisher-object.js";
import { PUBLISHER_REPO } from "../../src/publisher/app-config.js";
import {
  INGEST_SHADOW_SCHEMA,
  ingestMatch,
  MAX_INGEST_SHADOWS,
  parseIngestNotice,
} from "../../src/publisher/ingest-shadow.js";
import type { PublisherState } from "../../src/publisher/rules.js";
import { createPublisherJobsHandler, ingestTokenMatches } from "../../src/routes/publisher-jobs.js";
import type { Env } from "../../src/types.js";
import { FakeGitHub } from "./fake-github.js";
import { memoryState } from "./harness.js";

const KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;
const NEW = "ingest-new-0123456789abcdef";
const OLD = "ingest-old-0123456789abcdef";
const OP = "operator-token-0123456789";
const ALPHA = `${SERVED_REPO_PREFIX}themes/alpha/lineage.json`;
const ALPHA_FEED = `${SERVED_REPO_PREFIX}themes/alpha/feed.xml`;
const CONF = `${SERVED_REPO_PREFIX}cvpr-2026/lineage.json`;

let gh: FakeGitHub;
let storage: ReturnType<typeof memoryState>;
let pub: Publisher;
let publisher: PublisherBackend;
let clock: number;
let c0: string;
let T: string;

const state = (): PublisherState => fromRows(new Map(storage.data));
const env = (over: Record<string, unknown> = {}) =>
  ({
    PUBLISHER_ENABLED: "1",
    GITHUB_APP_PRIVATE_KEY: KEY,
    GITHUB_APP_ID: "6393265",
    GITHUB_APP_INSTALLATION_ID: "197390234",
    PUBLISHER_TOKEN: OP,
    PUBLISHER_INGEST_TOKEN: NEW,
    ...over,
  }) as unknown as Env;
const handler = () =>
  createPublisherJobsHandler({ publisher: () => publisher, fetch: gh.fetch, now: () => clock });
const req = (body: unknown, token: string | null = NEW) =>
  new Request("https://api.test/api/publisher-jobs/ingest", {
    method: "POST",
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
const post = async (body: unknown, e = env(), token: string | null = NEW) => {
  const r = await handler()(req(body, token), e, "ingest");
  return { status: r.status, body: (await r.json().catch(() => null)) as Record<string, unknown> };
};

/** The writer's digest of `commit` (what ingestShadowCli.ts computes with git ls-tree). */
function writerDigest(commit: string): { sha: string; n: number } {
  const flat = gh.flat(gh.commits.get(commit)!.tree);
  const byPath: Record<string, string> = {};
  for (const [p, e] of flat) {
    if (isServedRepoPath(p)) byPath[p] = e.sha;
  }
  return {
    sha: createHash("sha256").update(servedFilesDigestText(byPath), "utf8").digest("hex"),
    n: Object.keys(byPath).length,
  };
}

const allMatch = (): Record<string, "match" | "match_masked" | "mismatch" | "missing"> =>
  Object.fromEntries(SERVED_EXACT_PATHS.map((p) => [p, "match" as const]));
function notice(over: Record<string, unknown> = {}, commit = T) {
  const d = writerDigest(commit);
  return {
    schema: INGEST_SHADOW_SCHEMA,
    source: "theme-feeds",
    run_id: "4242",
    run_attempt: 1,
    commit,
    served_blobs_sha256: d.sha,
    served_files: d.n,
    as_of: "2026-12-26T00:00:00Z",
    aggregates: allMatch(),
    error: null,
    ...over,
  };
}

const githubWrites = () =>
  gh.requests.filter(
    (r) => r.method !== "GET" && r.path.startsWith("/repos/") && !r.path.endsWith("/access_tokens"),
  );

beforeEach(() => {
  clock = Date.UTC(2026, 11, 26, 1, 0, 0);
  gh = new FakeGitHub({ owner: PUBLISHER_REPO.owner, repo: PUBLISHER_REPO.repo });
  const base: Record<string, string> = {
    "apps/web/app/page.tsx": "page",
    [ALPHA]: '{"theme":"alpha"}\n',
    [CONF]: '{"conf":1}\n',
  };
  for (const p of SERVED_EXACT_PATHS) base[p] = `{"agg":"${p}"}\n`;
  c0 = gh.seedCommit([], base);
  T = gh.seedCommit([c0], { [ALPHA_FEED]: "<feed/>\n" });
  gh.refs.set("heads/develop", T);
  storage = memoryState();
  pub = new Publisher(storage.state, {}, { now: () => clock, channels: ["shadow"] });
  publisher = (op, body) =>
    pub.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
});

describe("POST /api/publisher-jobs/ingest: auth (D-56-16, its own token, rotation)", () => {
  it("off: the plain 404, no DO, no GitHub", async () => {
    for (const flag of [undefined, "", "0", "true"]) {
      const r = await handler()(req(notice()), env({ PUBLISHER_ENABLED: flag }), "ingest");
      expect(r.status).toBe(404);
    }
    expect(gh.requests).toHaveLength(0);
    expect(storage.data.size).toBe(0);
  });

  it("no ingest token configured: 503; the operator's PUBLISHER_TOKEN is not an ingest token", async () => {
    expect(
      (await post(notice(), env({ PUBLISHER_INGEST_TOKEN: undefined }), OP)).body,
    ).toMatchObject({ error: "ingest_not_configured" });
    // OP against a configured ingest token: refused.
    expect((await post(notice(), env(), OP)).status).toBe(401);
    // An ingest token equal to PUBLISHER_TOKEN is a misconfiguration (least privilege).
    const same = await post(notice(), env({ PUBLISHER_INGEST_TOKEN: OP }), OP);
    expect(same).toMatchObject({
      status: 503,
      body: { error: "ingest_token_reuses_publisher_token" },
    });
    const samePrev = await post(notice(), env({ PUBLISHER_INGEST_TOKEN_PREVIOUS: OP }), NEW);
    expect(samePrev.status).toBe(503);
    expect(gh.requests).toHaveLength(0);
    expect(storage.data.size).toBe(0);
  });

  it("rotation: the new and the old token are both accepted; anything else 401", async () => {
    const e = env({ PUBLISHER_INGEST_TOKEN_PREVIOUS: OLD });
    expect((await post(notice({ run_id: "1" }), e, NEW)).status).toBe(200);
    expect((await post(notice({ run_id: "2" }), e, OLD)).status).toBe(200);
    for (const bad of [null, "", "x", `${NEW}x`, NEW.slice(0, -1), OLD.toUpperCase()]) {
      expect((await post(notice({ run_id: "3" }), e, bad)).status, String(bad)).toBe(401);
    }
    // After the rotation (old removed), the old token is refused.
    expect((await post(notice({ run_id: "4" }), env(), OLD)).status).toBe(401);
    expect(Object.keys(state().ingest_shadows).sort()).toEqual([
      "theme-feeds:1:1",
      "theme-feeds:2:1",
    ]);
  });

  it("the comparison checks every configured token, always (no short cut on the first hit)", async () => {
    // Behavioural check of the helper: both orders and both hits give the same answer.
    expect(await ingestTokenMatches(NEW, [NEW, OLD])).toBe(true);
    expect(await ingestTokenMatches(OLD, [NEW, OLD])).toBe(true);
    expect(await ingestTokenMatches("nope", [NEW, OLD])).toBe(false);
    expect(await ingestTokenMatches(NEW, [])).toBe(false);
  });
});

describe("POST /api/publisher-jobs/ingest: the ingest shadow record and the match rate", () => {
  it("a matching commit: recorded, match=true, no queue item, no GitHub write, a read token revoked", async () => {
    const r = await post(notice());
    expect(r).toMatchObject({
      status: 200,
      body: { ok: true, recorded: true, match: true, tree_match: true, rebuild_match: true },
    });
    const s = state();
    expect(Object.keys(s.queue)).toHaveLength(0);
    expect(Object.keys(s.versions)).toHaveLength(0);
    const row = s.ingest_shadows["theme-feeds:4242:1"]!;
    expect(row).toMatchObject({
      commit: T,
      received_at: clock,
      publisher: { on_develop: true, error: null },
      match: true,
    });
    expect(row.publisher.served_blobs_sha256).toBe(writerDigest(T).sha);
    expect(githubWrites()).toHaveLength(0);
    const grants = gh.requests.filter((x) => x.path.endsWith("/access_tokens"));
    expect(grants.map((g) => g.body)).toEqual([
      { repositories: [PUBLISHER_REPO.repo], permissions: { contents: "read" } },
    ]);
    expect([...gh.tokens.values()].every((t) => t.revoked)).toBe(true);
    // The state summary carries the rate.
    const st = (await (await publisher("state", {})).json()) as Record<string, any>;
    expect(st.ingest_shadow).toMatchObject({
      received: 1,
      measured: 1,
      matched: 1,
      match_rate: 1,
      by_source: { "theme-feeds": { received: 1, match_rate: 1 }, "regen-themes": { received: 0 } },
    });
  });

  it("an aggregate that rebuilt differently: match=false, alerted; the rate counts it", async () => {
    await post(notice({ run_id: "1" }));
    const agg = allMatch();
    agg[SERVED_EXACT_PATHS[1]!] = "mismatch";
    const r = await post(notice({ run_id: "2", aggregates: agg }));
    expect(r.body).toMatchObject({
      recorded: true,
      match: false,
      rebuild_match: false,
      tree_match: true,
    });
    const s = state();
    expect(s.ingest_stats.all).toEqual({ received: 2, measured: 2, matched: 1 });
    expect(s.alerts.map((a) => a.kind)).toContain("ingest_shadow_mismatch");
  });

  it("the writer's digest differs from what the Worker reads (bytes it did not publish): match=false", async () => {
    const r = await post(notice({ served_blobs_sha256: "f".repeat(64) }));
    expect(r.body).toMatchObject({ match: false, tree_match: false, rebuild_match: true });
  });

  it("a commit develop cannot reach (a PR branch): match=false, never measured as a pass", async () => {
    const side = gh.seedCommit([c0], { [ALPHA_FEED]: "<feed>side</feed>\n" });
    const r = await post(notice({}, side));
    expect(r.body).toMatchObject({ recorded: true, match: false });
    expect(state().ingest_shadows["theme-feeds:4242:1"]!.publisher.on_develop).toBe(false);
  });

  it("a GitHub 5xx on the Worker's read: recorded unmeasured (match null), the rate excludes it", async () => {
    gh.faults.push({ method: "GET", path: /\/git\/trees\//, status: 502 });
    const r = await post(notice());
    expect(r.body).toMatchObject({ recorded: true, match: null, publisher_error: "github_502" });
    expect(state().ingest_stats.all).toEqual({ received: 1, measured: 0, matched: 0 });
    const st = (await (await publisher("state", {})).json()) as Record<string, any>;
    expect(st.ingest_shadow.match_rate).toBeNull();
  });

  it("App settings missing: recorded unmeasured with the code only (no key material)", async () => {
    const r = await post(notice(), env({ GITHUB_APP_PRIVATE_KEY: undefined }));
    expect(r.status).toBe(200);
    expect(r.body.match).toBeNull();
    expect(String(r.body.publisher_error)).toMatch(/^[a-z_]+$/);
    expect(JSON.stringify(r.body)).not.toContain("BEGIN");
    expect(gh.requests).toHaveLength(0);
  });

  it("a failed rebuild on the writer: rebuild_match null, match null", async () => {
    const r = await post(notice({ aggregates: null, error: "rebuild_failed" }));
    expect(r.body).toMatchObject({ match: null, rebuild_match: null, tree_match: true });
  });

  it("the same run attempt twice: one row (duplicate); a different notice under the same key: 409", async () => {
    expect((await post(notice())).body).toMatchObject({ recorded: true });
    expect((await post(notice())).body).toMatchObject({ recorded: false, duplicate: true });
    const c = await post(notice({ served_files: 99 }));
    expect(c).toMatchObject({ status: 409, body: { error: "ingest_shadow_conflict" } });
    expect(state().ingest_stats.all!.received).toBe(1);
    // A re-run (attempt 2) is its own row.
    expect((await post(notice({ run_attempt: 2 }))).body).toMatchObject({ recorded: true });
  });

  it("bad bodies are 400 with a code; nothing recorded, no GitHub", async () => {
    const cases: Array<[unknown, string]> = [
      [{ ...notice(), extra: 1 }, "invalid_body"],
      [notice({ schema: "v0" }), "bad_schema"],
      [notice({ source: "conference-watch" }), "bad_source"],
      [notice({ commit: "HEAD" }), "bad_commit"],
      [notice({ run_id: "1e3" }), "bad_run_id"],
      [notice({ run_attempt: 0 }), "bad_run_attempt"],
      [notice({ served_blobs_sha256: "x" }), "bad_served_blobs_sha256"],
      [notice({ aggregates: { [ALPHA]: "match" } }), "bad_aggregates"],
      [notice({ error: "Command failed: /home/x" }), "bad_error"],
      [notice({ error: "rebuild_failed" }), "bad_aggregates"],
      [notice({ as_of: "yesterday" }), "bad_as_of"],
    ];
    for (const [body, error] of cases) {
      expect(await post(body), error).toMatchObject({ status: 400, body: { error } });
    }
    expect(gh.requests).toHaveLength(0);
    expect(storage.data.size).toBe(0);
  });

  it("rows are bounded (oldest dropped), the cumulative counts are not", async () => {
    const s0 = state();
    const dummy = parseIngestNotice(notice());
    // Fill through the DO's internal op directly (the route's GitHub reads are not the point here).
    for (let i = 0; i < MAX_INGEST_SHADOWS + 5; i += 1) {
      clock += 200_000; // under the #966 cap of 20 rows an hour
      const r = await publisher("record_ingest_shadow", {
        notice: { ...dummy, run_id: String(i + 1) },
        publisher: {
          on_develop: true,
          served_blobs_sha256: dummy.served_blobs_sha256,
          served_files: 1,
          error: null,
        },
      });
      expect(r.status).toBe(200);
    }
    const s = state();
    expect(Object.keys(s0.ingest_shadows)).toHaveLength(0);
    expect(Object.keys(s.ingest_shadows)).toHaveLength(MAX_INGEST_SHADOWS);
    expect(s.ingest_shadows["theme-feeds:1:1"]).toBeUndefined();
    expect(s.ingest_shadows[`theme-feeds:${MAX_INGEST_SHADOWS + 5}:1`]).toBeDefined();
    expect(s.ingest_stats.all).toEqual({
      received: MAX_INGEST_SHADOWS + 5,
      measured: MAX_INGEST_SHADOWS + 5,
      matched: MAX_INGEST_SHADOWS + 5,
    });
  });

  it("the operator route cannot write rows: record_ingest_shadow is internal", async () => {
    const { PUBLISHER_OPS, PUBLISHER_INTERNAL_OPS } = await import(
      "../../src/durable/publisher-object.js"
    );
    expect(PUBLISHER_OPS as readonly string[]).not.toContain("record_ingest_shadow");
    expect(PUBLISHER_INTERNAL_OPS as readonly string[]).toContain("record_ingest_shadow");
  });
});

describe("#966: alert flood, rate cap, silent failures", () => {
  const mismatch = (run_id: string) => {
    const agg = allMatch();
    agg[SERVED_EXACT_PATHS[1]!] = "mismatch";
    return notice({ run_id, aggregates: agg });
  };
  const mismatchAlerts = () => state().alerts.filter((a) => a.kind === "ingest_shadow_mismatch");

  it("one alert per (source, reason) until a matching row arrives", async () => {
    for (const id of ["1", "2", "3"]) await post(mismatch(id));
    expect(mismatchAlerts()).toHaveLength(1);
    // A different reason is a new alert.
    await post(notice({ run_id: "4", served_blobs_sha256: "f".repeat(64) }));
    expect(mismatchAlerts()).toHaveLength(2);
    await post(notice({ run_id: "5", served_blobs_sha256: "f".repeat(64) }));
    expect(mismatchAlerts()).toHaveLength(2);
    // Another source is independent.
    await post({ ...mismatch("6"), source: "regen-themes" });
    expect(mismatchAlerts()).toHaveLength(3);
    // A matching row of the source re-arms it.
    await post(notice({ run_id: "7" }));
    await post(mismatch("8"));
    expect(mismatchAlerts()).toHaveLength(4);
  });

  it("rebuild_match === false alerts even when match is null (the Worker's read failed)", async () => {
    gh.faults.push({ method: "GET", path: /\/git\/trees\//, status: 502 });
    const r = await post(mismatch("1"));
    expect(r.body).toMatchObject({ match: null, rebuild_match: false });
    expect(mismatchAlerts()).toHaveLength(1);
  });

  it("a source may post 20 new rows an hour; the 21st is 429, a duplicate is not counted, the next hour is open", async () => {
    for (let i = 1; i <= 20; i += 1) {
      clock += 1000;
      expect((await post(notice({ run_id: String(i) }))).status).toBe(200);
    }
    clock += 1000;
    expect(await post(notice({ run_id: "21" }))).toMatchObject({
      status: 429,
      body: { error: "ingest_shadow_rate_limited" },
    });
    expect(state().ingest_shadows["theme-feeds:21:1"]).toBeUndefined();
    expect((await post(notice({ run_id: "20" }))).body).toMatchObject({ duplicate: true });
    // Another source is not limited.
    expect((await post({ ...notice({ run_id: "22" }), source: "regen-themes" })).status).toBe(200);
    clock += 3_600_000;
    expect((await post(notice({ run_id: "21" }))).status).toBe(200);
  });

  it("unmeasured count and last error per source; one alert after 3 in a row; a measured row resets", async () => {
    const unmeasured = async (id: string) => {
      gh.faults.push({ method: "GET", path: /\/git\/trees\//, status: 502 });
      await post(notice({ run_id: id }));
    };
    const summary = async () =>
      ((await (await publisher("state", {})).json()) as Record<string, any>).ingest_shadow;
    const unmeasuredAlerts = () =>
      state().alerts.filter((a) => a.kind === "ingest_shadow_unmeasured");
    await unmeasured("1");
    await unmeasured("2");
    expect(unmeasuredAlerts()).toHaveLength(0);
    await unmeasured("3");
    expect(unmeasuredAlerts()).toHaveLength(1);
    await unmeasured("4");
    expect(unmeasuredAlerts()).toHaveLength(1);
    let s = await summary();
    expect(s.by_source["theme-feeds"]).toMatchObject({
      received: 4,
      measured: 0,
      unmeasured: 4,
      unmeasured_streak: 4,
      last_error: "github_502",
    });
    expect(s.by_source["regen-themes"]).toMatchObject({ unmeasured: 0, last_error: null });
    expect(s.unmeasured).toBe(4);
    await post(notice({ run_id: "5" }));
    s = await summary();
    expect(s.by_source["theme-feeds"]).toMatchObject({ unmeasured: 4, unmeasured_streak: 0 });
    // A new streak alerts again.
    await unmeasured("6");
    await unmeasured("7");
    await unmeasured("8");
    expect(unmeasuredAlerts()).toHaveLength(2);
  });
});

describe("#966 (low): pre-check before GitHub, rate_limited stats + alert, mismatch commits, match_masked", () => {
  const rateAlerts = () => state().alerts.filter((a) => a.kind === "ingest_shadow_rate_limited");
  const summary = async () =>
    ((await (await publisher("state", {})).json()) as Record<string, any>).ingest_shadow;
  const fill = async () => {
    for (let i = 1; i <= 20; i += 1) {
      clock += 1000;
      await post(notice({ run_id: String(i) }));
    }
  };

  it("a duplicate and an over-cap source are answered without any GitHub read", async () => {
    await fill();
    let before = gh.requests.length;
    expect((await post(notice({ run_id: "20" }))).body).toMatchObject({ duplicate: true });
    expect(gh.requests.length).toBe(before);
    // A conflicting notice under a stored key is still 409, still without GitHub.
    expect((await post(notice({ run_id: "20", served_files: 99 }))).status).toBe(409);
    clock += 1000;
    before = gh.requests.length;
    expect((await post(notice({ run_id: "21" }))).status).toBe(429);
    expect(gh.requests.length).toBe(before);
    // A new row of an open source still reads GitHub.
    expect((await post({ ...notice({ run_id: "22" }), source: "regen-themes" })).status).toBe(200);
    expect(gh.requests.length).toBeGreaterThan(before);
  });

  it("429s are counted per source; one alert per window, a new one the next hour", async () => {
    await fill();
    for (const id of ["21", "22", "23"]) {
      clock += 1000;
      await post(notice({ run_id: id }));
    }
    expect(rateAlerts()).toHaveLength(1);
    let s = await summary();
    expect(s.by_source["theme-feeds"]).toMatchObject({ rate_limited: 3, received: 20 });
    expect(s.by_source["regen-themes"]).toMatchObject({ rate_limited: 0 });
    expect(s.rate_limited).toBe(3);
    clock += 3_600_000;
    await fill2();
    s = await summary();
    expect(s.by_source["theme-feeds"].rate_limited).toBe(4);
    expect(rateAlerts()).toHaveLength(2);
  });

  async function fill2() {
    // 20 fresh rows in the new hour, then the 21st is refused (a new window's alert).
    for (let i = 101; i <= 120; i += 1) {
      clock += 1000;
      await post(notice({ run_id: String(i) }));
    }
    clock += 1000;
    expect((await post(notice({ run_id: "121" }))).status).toBe(429);
  }

  it("by_source shows the first and the latest mismatching commit while open, none after a match", async () => {
    const bad = (commit: string, run_id: string) => {
      const agg = allMatch();
      agg[SERVED_EXACT_PATHS[1]!] = "mismatch";
      return notice({ run_id, aggregates: agg }, commit);
    };
    await post(bad(c0, "1"));
    await post(bad(T, "2"));
    let s = await summary();
    expect(s.by_source["theme-feeds"]).toMatchObject({
      open_mismatch: ["aggregates_mismatch"],
      first_mismatch_commit: c0,
      latest_mismatch_commit: T,
    });
    expect(s.by_source["regen-themes"]).toMatchObject({
      first_mismatch_commit: null,
      latest_mismatch_commit: null,
    });
    await post(notice({ run_id: "3" }));
    s = await summary();
    expect(s.by_source["theme-feeds"]).toMatchObject({
      open_mismatch: [],
      first_mismatch_commit: null,
      latest_mismatch_commit: null,
    });
  });

  it("match_masked is a rebuild match but counted apart; mismatch next to it is not", async () => {
    const quality = SERVED_EXACT_PATHS.find((p) => p.endsWith("_quality.json"))!;
    const masked = { ...allMatch(), [quality]: "match_masked" as const };
    expect((await post(notice({ run_id: "1", aggregates: masked }))).body).toMatchObject({
      match: true,
      rebuild_match: true,
    });
    await post(notice({ run_id: "2" }));
    const s = await summary();
    expect(s.by_source["theme-feeds"]).toMatchObject({ matched: 2, matched_masked: 1 });
    expect(s.matched_masked).toBe(1);
    const wrong = { ...masked, [SERVED_EXACT_PATHS[0]!]: "mismatch" as const };
    expect((await post(notice({ run_id: "3", aggregates: wrong }))).body).toMatchObject({
      match: false,
    });
    expect(
      parseIngestNotice(notice({ run_id: "4", aggregates: masked })).aggregates?.[quality],
    ).toBe("match_masked");
  });
});

describe("ingestMatch (pure)", () => {
  const n = parseIngestNotice({
    schema: INGEST_SHADOW_SCHEMA,
    source: "regen-themes",
    run_id: "1",
    run_attempt: 1,
    commit: "a".repeat(40),
    served_blobs_sha256: "b".repeat(64),
    served_files: 3,
    as_of: null,
    aggregates: allMatch(),
    error: null,
  });
  const side = (over: Record<string, unknown> = {}) => ({
    on_develop: true,
    served_blobs_sha256: "b".repeat(64),
    served_files: 3,
    error: null,
    ...over,
  });
  it("match only when on develop, the digests agree and every aggregate matched", () => {
    expect(ingestMatch(n, side())).toEqual({ tree_match: true, rebuild_match: true, match: true });
    expect(ingestMatch(n, side({ on_develop: false })).match).toBe(false);
    expect(ingestMatch(n, side({ served_blobs_sha256: "c".repeat(64) })).match).toBe(false);
    expect(
      ingestMatch(n, side({ on_develop: null, served_blobs_sha256: null, error: "github_502" })),
    ).toEqual({ tree_match: null, rebuild_match: true, match: null });
    const missing = {
      ...n,
      aggregates: { ...allMatch(), [SERVED_EXACT_PATHS[0]!]: "missing" as const },
    };
    expect(ingestMatch(missing, side()).match).toBe(false);
  });
});

describe("#971 lows: stale precheck, read-only precheck, alert text, match_masked keys", () => {
  const skipped = {
    on_develop: null,
    served_blobs_sha256: null,
    served_files: null,
    error: "precheck_skipped",
  };
  const record = (n: unknown, side: unknown) =>
    publisher("record_ingest_shadow", { notice: n, publisher: side });
  const quality = () => SERVED_EXACT_PATHS.find((p) => p.endsWith("themes/_quality.json"))!;

  it("1: a precheck_skipped row with no stored row under the cap is 409 ingest_precheck_stale: nothing stored or counted", async () => {
    const before = JSON.stringify([...storage.data]);
    const r = await record(notice({ run_id: "77" }), skipped);
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ ok: false, error: "ingest_precheck_stale" });
    expect(JSON.stringify([...storage.data])).toBe(before);
    const s = state();
    expect(Object.keys(s.ingest_shadows ?? {})).toHaveLength(0);
    expect(s.ingest_stats?.all?.received ?? 0).toBe(0);
  });

  it("1: a real duplicate with a precheck_skipped side is still `duplicate`", async () => {
    expect((await post(notice({ run_id: "1" }))).status).toBe(200);
    const dup = await record(notice({ run_id: "1" }), skipped);
    expect(dup.status).toBe(200);
    expect(await dup.json()).toMatchObject({ recorded: false, duplicate: true });
  });

  it("2: precheck_ingest_shadow never persists", async () => {
    const spy = vi.spyOn(pub as unknown as { persist: () => Promise<void> }, "persist");
    const r = await publisher("precheck_ingest_shadow", { notice: notice({ run_id: "9" }) });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ skip: null });
    expect(spy).not.toHaveBeenCalled();
  });

  it("3: the mismatch alert lists the aggregates that mismatch, not a match_masked one", async () => {
    const agg = allMatch();
    agg[quality()] = "match_masked";
    agg[SERVED_EXACT_PATHS.find((p) => !p.endsWith("_quality.json"))!] = "mismatch";
    await post(notice({ run_id: "1", aggregates: agg }));
    const a = state().alerts.filter((x) => x.kind === "ingest_shadow_mismatch");
    expect(a).toHaveLength(1);
    expect(a[0]!.detail).not.toContain("match_masked");
    expect(JSON.stringify(a[0])).toContain("=mismatch");
  });

  it("4: match_masked is accepted for themes/_quality.json only; any other key is 400 bad_aggregates", async () => {
    expect(() =>
      parseIngestNotice(notice({ aggregates: { ...allMatch(), [quality()]: "match_masked" } })),
    ).not.toThrow();
    const other = SERVED_EXACT_PATHS.find((p) => !p.endsWith("_quality.json"))!;
    const bad = notice({ run_id: "5", aggregates: { ...allMatch(), [other]: "match_masked" } });
    expect(() => parseIngestNotice(bad)).toThrow(/bad_aggregates/);
    const r = await post(bad);
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: "bad_aggregates" });
  });
});
