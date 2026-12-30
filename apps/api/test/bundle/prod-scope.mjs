// #1073: runs the production Worker bundle (what Workers Builds deploys on a
// develop merge, built by the CI step "Production Worker bundle") and checks
// that prod is open in it for the operator's publish job only (#1082, before:
// prod-closed.mjs). The pin is on what the bundle DOES, through its own entry
// (`default.fetch`) and its own `Publisher` class, with every outside call
// counted: `apply: true` with the operator's token reaches the job (which ends
// here on V's missing records), nothing else does, and the DO refuses prod in
// every other op.
//
//   node apps/api/test/bundle/prod-scope.mjs <wrangler --outdir>
//
// No network and no credentials: the App key is generated here, `fetch`, the
// R2 buckets and the DO's storage are fakes.

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const outdir = process.argv[2];
if (!outdir) throw new Error("usage: node prod-scope.mjs <wrangler outdir>");
const source = readFileSync(join(outdir, "index.js"), "utf8");
// Not vacuous: the job and its develop client really are in this bundle.
for (const marker of ["prod_publish_other_item", "the prod commit client", "prod_channel_closed"])
  assert.ok(source.includes(marker), `the bundle lacks '${marker}': this check tests nothing`);

const dir = mkdtempSync(join(tmpdir(), "prod-scope-"));
const stub =
  "export class WorkerEntrypoint {}\nexport class DurableObject {}\nexport class WorkflowEntrypoint {}\n";
writeFileSync(join(dir, "workers.mjs"), stub);
writeFileSync(
  join(dir, "index.mjs"),
  source.replace(/from\s*"cloudflare:workers"/g, 'from "./workers.mjs"'),
);
const bundle = await import(pathToFileURL(join(dir, "index.mjs")).href);
rmSync(dir, { recursive: true, force: true });

// ------------------------------------------------------------ counted fakes

let calls = [];
const REPO = "taichiiiiiiii/automatic-paper-search";
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = init.method ?? "GET";
  calls.push({ to: "github", method, path: url.pathname, body: init.body ?? null });
  if (method === "POST" && url.pathname.endsWith("/access_tokens")) {
    const { permissions } = JSON.parse(init.body);
    return Response.json(
      {
        token: "ghs_fake",
        expires_at: "2099-01-01T00:00:00Z",
        permissions: { ...permissions, metadata: "read" },
        repository_selection: "selected",
        repositories: [{ full_name: REPO }],
      },
      { status: 201 },
    );
  }
  if (method === "DELETE") return new Response(null, { status: 204 });
  return Response.json({ message: "Not Found" }, { status: 404 });
};
const bucket = (name) =>
  Object.fromEntries(
    ["get", "head", "put"].map((op) => [
      op,
      async (key) => {
        calls.push({ to: name, method: op, path: key });
        return null;
      },
    ]),
  );
const rows = new Map();
const storage = {
  list: async () => new Map(rows),
  getAlarm: async () => null,
  setAlarm: async () => {},
  kv: {
    list: () => rows.entries(),
    put: (k, v) => rows.set(k, structuredClone(v)),
    delete: (k) => rows.delete(k),
  },
  transactionSync: (fn) => fn(),
};
const buckets = { RELEASES_BUCKET: bucket("shadow-r2"), PROD_RELEASES_BUCKET: bucket("prod-r2") };
const publisher = new bundle.Publisher(
  { storage, blockConcurrencyWhile: (fn) => fn(), abort: () => {} },
  // No setting widens the scope: the lists are code constants.
  { ...buckets, STAGE3_CHANNELS: "shadow,prod", PROD_OPEN: "1", channels: ["shadow", "prod"] },
);
const env = {
  ...buckets,
  PUBLISHER_ENABLED: "1",
  PUBLISHER_TOKEN: "operator",
  PUBLISHER_INGEST_TOKEN: "ingest",
  GITHUB_APP_ID: "1",
  GITHUB_APP_INSTALLATION_ID: "2",
  GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey,
  PUBLISHER: {
    idFromName: (name) => name,
    get: () => ({
      fetch: (url, init) => {
        calls.push({ to: "do", method: new URL(url).pathname.slice(1), path: "" });
        return publisher.fetch(new Request(url, init));
      },
    }),
  },
};
const VERSION = "v-20261228T000000Z-000001";
const body = {
  request_id: "req-1",
  request_slug: "alpha",
  slot: "shadow-0",
  run_id: "v-run-1",
  manifest_key: `releases/shadow/20261228T000000Z-${VERSION}.json`,
};
let logged = [];
const print = console.log;
console.log = (...args) => logged.push(args.join(" "));
async function post(payload, { over = {}, token = "operator", headers = {}, query = "" } = {}) {
  calls = [];
  logged = [];
  const res = await bundle.default.fetch(
    new Request(`https://worker.test/api/publisher-jobs/prod-publish${query}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      body: JSON.stringify(payload),
    }),
    { ...env, ...over },
    { waitUntil: () => {}, passThroughOnException: () => {} },
  );
  const text = await res.text();
  return { status: res.status, json: text.startsWith("{") ? JSON.parse(text) : null };
}

// ------------------------------------------------------------ the route

for (const token of ["operator", "wrong"]) {
  for (const payload of [body, { ...body, apply: true }]) {
    const off = await post(payload, { over: { PUBLISHER_ENABLED: undefined }, token });
    assert.equal(off.status, 404);
    assert.deepEqual(calls, []);
  }
}
for (const token of ["ingest", "wrong"]) {
  assert.equal((await post({ ...body, apply: true }, { token })).status, 401);
  assert.deepEqual(calls, []);
}

// The body cannot name channels either.
for (const extra of [{ channels: ["shadow", "prod"] }, { channel: "prod" }, { apply: "true" }]) {
  assert.equal((await post({ ...body, apply: true, ...extra })).status, 400);
  assert.deepEqual(calls, []);
}

// The dry run is alive (it reached the shadow bucket and found no release) and only reads.
const dry = await post(body);
assert.equal(dry.status, 409);
assert.equal(dry.json.ok, false);
assert.equal(dry.json.stage, "dry_run");
assert.equal(dry.json.error, "manifest_missing");
assert.ok(calls.some((c) => c.to === "shadow-r2" && c.method === "get"));
// It stopped before its one DO read, so it called the DO not at all and left no row.
assert.deepEqual(
  calls.filter((c) => c.to === "do"),
  [],
);
assert.deepEqual([...rows.keys()], []);
assert.deepEqual(logged, []);
assert.deepEqual(
  calls.filter((c) => c.to.endsWith("r2") && c.method === "put"),
  [],
);
assert.deepEqual(
  calls.filter((c) => c.to === "prod-r2" || c.path.startsWith("/repos/")),
  [],
);
const mints = calls.filter((c) => c.path.endsWith("/access_tokens"));
assert.equal(mints.length, 1);
assert.deepEqual(JSON.parse(mints[0].body).permissions, { contents: "read" });

// `apply` runs the job: the DO records and leases this one request, V's records
// are missing, the item goes back. No repository or prod bucket write.
const applied = await post({ ...body, apply: true });
assert.equal(applied.status, 409);
assert.equal(applied.json.stage, "job");
assert.equal(applied.json.error, "manifest_missing");
assert.equal(applied.json.item_outcome, "retry");
assert.deepEqual(
  calls.filter((c) => c.to === "do").map((c) => c.method),
  ["enqueue_container", "claim_request", "done"],
);
assert.deepEqual(
  calls.filter((c) => c.path.startsWith("/repos/") || c.to === "prod-r2" || c.method === "put"),
  [],
);
const writeMints = calls.filter((c) => c.path.endsWith("/access_tokens"));
assert.equal(writeMints.length, 1);
assert.deepEqual(JSON.parse(writeMints[0].body).permissions, { contents: "write" });
// The audit lines of `apply` reach the Worker's log, with ids and codes only.
assert.deepEqual(
  logged.filter((l) => l.startsWith("publisher prod-publish apply: ")),
  [
    "publisher prod-publish apply: req-1 theme=alpha run=v-run-1 start",
    "publisher prod-publish apply: req-1 theme=alpha run=v-run-1 not published stage=job error=manifest_missing item=retry",
  ],
);

// ------------------------------------------------------------ the DO itself

async function op(name, payload) {
  const res = await publisher.fetch(
    new Request(`https://publisher.internal/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
  return res.status;
}
// The rows now hold the one prod request `apply` made. Nothing below adds to
// it, takes it or changes it.
const tables = /^(queue|version|pointer|cursor|ledger|hold|request|rollback):/;
const kept = () => JSON.stringify([...rows].filter(([k]) => tables.test(k)));
const before = kept();
assert.equal([...rows.keys()].filter((k) => k.startsWith("queue:")).length, 1);
assert.equal(
  await op("prod_publish_inspect", { request_id: "req-1", verify_run: "v", source_run: "a" }),
  200,
);
const publish = {
  channel: "prod",
  kind: "publish",
  request_id: "req-2",
  payload: { slug: "beta", event_time: new Date().toISOString() },
};
assert.equal(await op("enqueue", publish), 400);
for (const kind of ["ingest", "rebuild", "rollback", "handback"]) {
  assert.equal(await op("enqueue", { channel: "prod", kind }), 400);
  assert.equal(await op("enqueue_container", { channel: "prod", kind }), 400);
}
assert.equal(await op("claim", { channel: "prod" }), 400);
assert.equal(
  await op("claim_request", { channel: "prod", kind: "rollback", rollback_id: "r-1" }),
  400,
);
assert.equal(await op("rollback", { channel: "prod", to_version_id: VERSION }), 400);
assert.equal(await op("clear_rollback_hold", { channel: "prod", rollback_id: "r-1" }), 400);
assert.equal(await op("prod_rollback_inspect", { to_version_id: VERSION }), 409);
assert.equal(await op("pointer_read", { channel: "prod" }), 400);
await publisher.alarm();
assert.equal(kept(), before);
print("prod-scope: the bundled Worker opens prod for the operator's publish job only");
