// #1108 (design 57 §19.9.15, code test 11): runs the production Worker bundle
// (what Workers Builds deploys, built by the CI step "Production Worker bundle")
// and checks that a rehearsal can neither publish nor start a GitHub workflow.
// Pinned on what the bundle DOES: the operator's route starts the instance, the
// bundled Workflow class runs it to the end, and every outside call is counted.
//
//   node apps/api/test/bundle/theme-route.mjs <wrangler --outdir>
//
// No network and no credentials: the App key is generated here; GitHub, the R2
// buckets, the DO's storage and the pipeline Worker are fakes.

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const outdir = process.argv[2];
if (!outdir) throw new Error("usage: node theme-route.mjs <wrangler outdir>");
const source = readFileSync(join(outdir, "index.js"), "utf8");
// Not vacuous: the publish job and the dispatch of a theme build ARE in this bundle.
for (const marker of [
  "prod_publish_other_item",
  "enqueue_container",
  "GH_WORKFLOW_FILE",
  "publisher prod-publish apply: ",
])
  assert.ok(source.includes(marker), `the bundle lacks '${marker}': this check tests nothing`);

const dir = mkdtempSync(join(tmpdir(), "theme-route-"));
const stub = `class Base { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkerEntrypoint extends Base {}
export class DurableObject extends Base {}
export class WorkflowEntrypoint extends Base {}
`;
writeFileSync(join(dir, "cf.mjs"), stub);
writeFileSync(join(dir, "index.mjs"), source.replaceAll('"cloudflare:workers"', '"./cf.mjs"'));
const bundle = await import(pathToFileURL(join(dir, "index.mjs")).href);
rmSync(dir, { recursive: true, force: true });

// ------------------------------------------------------------ the outside

let clock = Date.parse("2027-02-01T09:00:00Z");
Date.now = () => clock;
let calls = [];
/** GitHub calls without a time limit. */
const endless = [];
const print = console.log;
const logged = [];
console.log = (...args) => logged.push(args.join(" "));

const sha = (text) => createHash("sha1").update(text).digest("hex");
const objects = new Map();
const blob = (text) => {
  const id = sha(`blob ${Buffer.byteLength(text)}\0${text}`);
  objects.set(id, { content: Buffer.from(text).toString("base64"), encoding: "base64" });
  return id;
};
const tree = (entries) => {
  const list = Object.entries(entries).map(([path, v]) =>
    typeof v === "string"
      ? { path, type: "blob", sha: blob(v) }
      : { path, type: "tree", sha: tree(v) },
  );
  const id = sha(JSON.stringify(list));
  objects.set(id, { tree: list, truncated: false });
  return id;
};
const TREE = tree({
  data: {
    config: {
      "theme_aliases.json": "{}",
      "theme_suppressions.json": '{"schema":"paperpilot-theme-suppressions-v1","suppressions":[]}',
    },
    published: { themes: { "themes-manifest.json": '[{"slug":"beta"}]' } },
  },
});
const T = "a".repeat(40);
const REPO = "/repos/taichiiiiiiii/automatic-paper-search";
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = init.method ?? "GET";
  const path = url.pathname;
  if (url.hostname === "raw.githubusercontent.com") return Response.json([{ slug: "beta" }]);
  calls.push({ to: "github", method, path, body: init.body ?? null });
  if (!(init.signal instanceof AbortSignal)) endless.push(`${method} ${path}`);
  if (method === "POST" && path.endsWith("/access_tokens")) {
    const { permissions } = JSON.parse(init.body);
    return Response.json(
      {
        token: "ghs_fake",
        expires_at: "2099-01-01T00:00:00Z",
        permissions: { ...permissions, metadata: "read" },
        repository_selection: "selected",
        repositories: [{ full_name: REPO.slice("/repos/".length) }],
      },
      { status: 201 },
    );
  }
  if (method === "DELETE" || path.endsWith("/dispatches"))
    return new Response(null, { status: 204 });
  if (path === `${REPO}/git/ref/heads/develop`) return Response.json({ object: { sha: T } });
  if (path === `${REPO}/git/commits/${T}`)
    return Response.json({ tree: { sha: TREE }, parents: [{ sha: "b".repeat(40) }] });
  if (path.startsWith(`${REPO}/compare/`)) return Response.json({ status: "ahead" });
  if (path.endsWith("/runs") || path.endsWith("/runs/7") || path.endsWith("/jobs")) {
    const at = "2020-01-01T00:00:00Z";
    const run = { id: 7, head_sha: T, created_at: at, updated_at: at, status: "completed" };
    return Response.json({ ...run, workflow_runs: [run], jobs: [] });
  }
  const object = objects.get(path.split("/").at(-1));
  return object ? Response.json(object) : Response.json({}, { status: 404 });
};
const bucket = (name) =>
  Object.fromEntries(
    ["get", "head", "put"].map((op) => [
      op,
      async (path) => {
        calls.push({ to: name, method: op, path });
        return null;
      },
    ]),
  );
/** A namespace with one object of the bundled class; its ops are counted. */
const namespace = (name, object) => ({
  idFromName: (id) => id,
  get: () => ({
    fetch: (url, init) => {
      calls.push({ to: name, method: new URL(url).pathname.slice(1), path: "" });
      return object.fetch(new Request(url, init));
    },
  }),
});
const rows = new Map();
const kvOps = {
  get: async (k) => structuredClone(rows.get(k)),
  put: async (k, v) => void rows.set(k, structuredClone(v)),
  delete: async (k) => rows.delete(k),
  list: async ({ prefix }) => new Map([...rows].filter(([k]) => k.startsWith(prefix))),
};
const quota = new bundle.QuotaCounter(
  {
    storage: {
      ...kvOps,
      transaction: (fn) => fn(kvOps),
      getAlarm: async () => 1,
      setAlarm: async () => {},
    },
  },
  {},
);
const jobs = new Map();
const publisher = new bundle.Publisher(
  {
    storage: {
      list: async () => new Map(jobs),
      getAlarm: async () => null,
      setAlarm: async () => {},
      kv: {
        list: () => jobs.entries(),
        put: (k, v) => jobs.set(k, structuredClone(v)),
        delete: (k) => jobs.delete(k),
      },
      transactionSync: (fn) => fn(),
    },
    blockConcurrencyWhile: (fn) => fn(),
    abort: () => {},
  },
  {},
);

/** The pipeline Worker: both runs end well at the first look after the start. */
let pair = "none";
const runView = (slot, run_id, end) => ({
  slot,
  run_id,
  holds: pair === "none" ? "none" : "this",
  starting: "none",
  busy: pair === "running",
  run: pair === "none" ? null : { startedAt: clock, endedAt: clock, outcome: "exited" },
  summary: null,
  verifyWait: null,
  candidate: null,
  release: null,
  ...(pair === "none" ? {} : end),
});
const service = {
  start: async (r) => {
    calls.push({ to: "pipeline", method: "start", path: r.request_id });
    assert.deepEqual(Object.keys(r).sort(), ["request_id", "theme", "tip", "tree"]);
    pair = "running";
    return { ok: true };
  },
  status: async ({ request_id }) => ({
    ok: true,
    image_commit: T,
    known: pair !== "none",
    stopped: false,
    pairs_today: 0,
    pairs_per_day: 10,
    a: runView("shadow-0", `a-${request_id}`, { candidate: { state: "written" } }),
    v: runView("shadow-1", `v-${request_id}`, {
      release: {
        state: "written",
        version_id: "v-20270201T090000Z-000001",
        key: "releases/shadow/20270201T090000Z-v-20270201T090000Z-000001.json",
      },
    }),
  }),
  stop: async ({ request_id }) => {
    calls.push({ to: "pipeline", method: "stop", path: request_id });
    pair = "none";
    return { ok: true };
  },
};
const created = [];
// "Show first" (#1158) is on: a rehearsal still touches nothing of it.
const settings = { theme_fresh: '{"v":1,"mode":"on"}' };
const env = {
  GH_OWNER: "taichiiiiiiii",
  GH_REPO: "automatic-paper-search",
  GH_WORKFLOW_FILE: "theme-on-demand.yml",
  GH_REF: "develop",
  GH_DISPATCH_PAT: "pat",
  DISPATCH_MODE: "live",
  CONFIG_KV: { get: async (key) => settings[key] ?? null, put: async () => {} },
  PUBLISHER_ENABLED: "1",
  PUBLISHER_TOKEN: "operator",
  GITHUB_APP_ID: "1",
  GITHUB_APP_INSTALLATION_ID: "2",
  GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey,
  RELEASES_BUCKET: bucket("shadow-r2"),
  PROD_RELEASES_BUCKET: bucket("prod-r2"),
  QUOTA: namespace("ledger", quota),
  PUBLISHER: namespace("publisher", publisher),
  ROUTED_RUNS: service,
  THEME_ROUTE_WORKFLOW: {
    create: async (o) => void created.push(structuredClone(o)),
    get: async () => {
      throw new Error("instance.not_found");
    },
  },
};
async function start(body) {
  const res = await bundle.default.fetch(
    new Request("https://worker.test/api/theme-route/rehearsal/start", {
      method: "POST",
      headers: { authorization: "Bearer operator", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} },
  );
  return { status: res.status, json: await res.json() };
}
/** Runs the bundled class; `saved` are results of steps that already ended. */
function run(payload, saved = {}) {
  const step = {
    do: async (name, _config, work) =>
      name in saved ? saved[name] : structuredClone(await work()),
    sleep: async (_name, ms) => {
      clock += ms;
    },
  };
  return new bundle.ThemeRouteWorkflow({}, env).run({ payload }, step);
}
/** Everything a rehearsal did outside: reads, its own pair and its own row. */
function onlyRehearsed() {
  for (const c of calls) {
    if (c.to === "github") {
      if (c.method === "GET") continue;
      if (c.path.endsWith("/access_tokens"))
        assert.deepEqual(JSON.parse(c.body).permissions, { contents: "read" });
      else assert.deepEqual([c.method, c.path], ["DELETE", "/installation/token"]);
    } else if (c.to === "publisher") assert.equal(c.method, "prod_publish_inspect");
    else if (c.to === "ledger") assert.match(c.method, /^rehearsal\//);
    else if (c.to === "shadow-r2") assert.notEqual(c.method, "put");
    else assert.equal(c.to, "pipeline");
  }
  assert.equal(jobs.size, 0, "the Publisher has a new row");
  // The publish job says so before it does anything (prod-publish-call.ts `audit`).
  assert.deepEqual(
    logged.filter((l) => l.includes("prod-publish apply")),
    [],
  );
}

// ------------------------------------------------------------ the checks

// The body can not ask for a publish.
for (const publish of [true, false])
  assert.equal((await start({ theme: "Alpha Net", publish })).status, 400);
assert.deepEqual(calls, []);

// Every check passes: it stops after the check, as `would_publish`.
const first = await start({ theme: "Alpha Net" });
assert.equal(first.status, 202);
const { params } = created[0];
assert.equal(params.publish, false);
assert.deepEqual(
  await run(params, { "check-1": { lost: false, value: { error: "dry_run", tip: T } } }),
  { outcome: "would_publish", reason: null, detail: null },
);
assert.deepEqual(
  calls.filter((c) => c.to === "pipeline").map((c) => c.method),
  ["start", "stop"],
);
onlyRehearsed();

// The real check (V's records are missing here): a hand-over in words only.
calls = [];
assert.equal((await start({ theme: "Alpha Net" })).status, 202);
assert.deepEqual(await run(created[1].params), {
  outcome: "would_hand_over",
  reason: "check_failed",
  detail: "manifest_missing",
});
assert.ok(calls.some((c) => c.to === "shadow-r2" && c.method === "get"));
onlyRehearsed();

// A rehearsal's instance that somebody creates by hand with `publish: true`
// does not run, and neither does a visitor's id without it.
calls = [];
await assert.rejects(run({ ...params, publish: true }), /not a request of this route/);
await assert.rejects(
  run({ ...params, request_id: params.request_id.replace(/^rehearsal/, "theme") }),
);
assert.deepEqual(calls, []);

// The patrol's cron: closes a silent rehearsal, starts alert.yml and nothing else.
assert.equal((await start({ theme: "Gamma Net" })).status, 202);
await env.QUOTA.get().fetch("https://quota.internal/route/breaker_open", {
  method: "POST",
  body: '{"reason":"drill"}',
});
calls = [];
clock += 11 * 60_000;
const waits = [];
await bundle.default.scheduled({ cron: "*/5 * * * *", scheduledTime: clock }, env, {
  waitUntil: (p) => waits.push(p),
});
await Promise.all(waits);
assert.deepEqual(
  calls.filter((c) => c.to === "github").map((c) => `${c.method} ${c.path}`),
  [`POST ${REPO}/actions/workflows/alert.yml/dispatches`],
);
assert.deepEqual(
  calls.filter((c) => c.to === "ledger").map((c) => c.method),
  ["route/state", "route/breaker_alerted", "rehearsal/takeover", "rehearsal/end"],
);
assert.ok(![...rows.values()].some((r) => r.phase === "accepted"));

// The operator's check of the PAT: it reads, and starts tests.yml on develop only
// when told to, once, and nothing else whatever the body says.
async function patCheck(body) {
  calls = [];
  const res = await bundle.default.fetch(
    new Request("https://worker.test/api/theme-route/pat_check", {
      method: "POST",
      headers: { authorization: "Bearer operator", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} },
  );
  assert.ok(calls.every((c) => c.to === "github"));
  return {
    status: res.status,
    json: await res.json(),
    writes: calls.filter((c) => c.method !== "GET"),
  };
}
for (const body of [{ start_tests: true, workflow: "pages.yml" }, { start_tests: "yes" }]) {
  assert.equal((await patCheck(body)).status, 400);
  assert.deepEqual(calls, []);
}
const looked = await patCheck({});
assert.deepEqual([looked.status, looked.json.tests, looked.writes], [200, "not_asked", []]);
const asked = await patCheck({ start_tests: true });
assert.deepEqual([asked.status, asked.json.tests], [200, "started"]);
assert.deepEqual(asked.writes, [
  {
    to: "github",
    method: "POST",
    path: `${REPO}/actions/workflows/tests.yml/dispatches`,
    body: JSON.stringify({ ref: "develop", inputs: {} }),
  },
]);
// Rehearsals, the patrol and the check: no GitHub call that could hang for good.
assert.deepEqual(endless, []);

// A visitor's request, by the values of `theme_route` that mean GitHub: today's
// one dispatch, no op of the route ledger, no Workflow, no Publisher.
async function visit(themeRoute) {
  Object.assign(settings, {
    origin_allowlist: '["https://site.test"]',
    accepting: "true",
    theme_route: themeRoute,
  });
  rows.clear();
  calls = [];
  const before = created.length;
  const res = await bundle.default.fetch(
    new Request("https://worker.test/api/themes", {
      method: "POST",
      headers: {
        origin: "https://site.test",
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.5",
      },
      body: JSON.stringify({ theme: "Delta Net" }),
    }),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} },
  );
  const answer = await res.json();
  assert.equal(res.status, 200);
  assert.equal(answer.status, "queued");
  return { id: answer.request_id, made: created.slice(before) };
}
for (const value of [
  null,
  '{"v":1,"mode":"github"}',
  "cloudflare",
  '{"v":2,"mode":"cloudflare"}',
]) {
  const { id, made } = await visit(value);
  assert.deepEqual(made, []);
  assert.deepEqual(
    calls.filter((c) => c.to === "github"),
    [
      {
        to: "github",
        method: "POST",
        path: `${REPO}/actions/workflows/theme-on-demand.yml/dispatches`,
        body: JSON.stringify({
          ref: "develop",
          inputs: { theme: "Delta Net", request_id: id },
        }),
      },
    ],
  );
  assert.deepEqual([...new Set(calls.map((c) => c.to))].sort(), ["github", "ledger"]);
  assert.ok(!calls.some((c) => c.to === "ledger" && c.method.startsWith("route/")));
}
// Not vacuous: the same request with the route open is a row and an instance.
const open = await visit('{"v":1,"mode":"cloudflare"}');
assert.deepEqual(open.made, [
  {
    id: open.id,
    params: {
      request_id: open.id,
      theme: "Delta Net",
      slug: "delta-net",
      epoch: 1,
      publish: true,
    },
  },
]);
assert.ok(calls.some((c) => c.to === "ledger" && c.method === "route/take"));
assert.ok(!calls.some((c) => c.to === "github"));

// #1158: a reader's question about a theme the site lacks reads one record: no
// Durable Object, no GitHub, and nothing at all for a slug out of shape.
for (const [query, reads] of [
  ["fresh?slug=delta-net", 1],
  ["fresh/file?slug=delta-net&name=lineage", 1],
  ["fresh?slug=Delta", 0],
  ["fresh/file?slug=delta-net&name=gate", 0],
]) {
  calls = [];
  const res = await bundle.default.fetch(
    new Request(`https://worker.test/api/themes/${query}`),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} },
  );
  assert.deepEqual([res.status, await res.text()], [200, '{"ok":true,"fresh":null}']);
  assert.deepEqual(
    calls.map((c) => [c.to, c.method]),
    Array.from({ length: reads }, () => ["prod-r2", "get"]),
  );
}

// A schedule this version does not know: one log line, nothing else.
calls = [];
await bundle.default.scheduled({ cron: "0 0 * * *", scheduledTime: clock }, env, {
  waitUntil: () => assert.fail("an unknown cron started something"),
});
assert.deepEqual(calls, []);
assert.equal(logged.at(-1), "scheduled: unknown cron ignored: 0 0 * * *");
print("theme-route: the PAT check only reads, and with its flag starts tests.yml alone");
print("theme-route: a rehearsal neither publishes nor starts a build; without the key a visitor's");
print("request reaches neither the route ledger nor the Workflow");
