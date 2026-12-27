/**
 * design 57 §12 PR8f-2 (#1025, D-57-33): the commands of the `cf-shadow`
 * Pages preview workflow (`.github/workflows/cf-shadow-preview.yml`) and of
 * the runbook's verification (docs/migration/p5-runbook.md「段階 3 の影の
 * preview」). Run with tsx from the repo root:
 *
 *   tsx apps/api/src/pages-function/preview-cli.ts <command> ...
 *
 *   bundle <built site dir> <work dir> <shadow|inert>
 *       Write <work dir>/{out,functions,wrangler.json}. Never writes into the
 *       built site dir.
 *   project-snapshot <file> [--require-deployable] [--expect-preview shadow|none]
 *       (env CF_API_TOKEN, CF_ACCOUNT_ID) Read the Pages project, write the
 *       production fingerprint and print it with binding NAMES only.
 *   project-compare <before> <after>
 *       Exit 1 unless the production fingerprint is unchanged, or differs only
 *       by build_config.destination_dir "" -> "out" (printed as expected).
 *   site-snapshot <origin> <file>     /   site-compare <before> <after>
 *       Status, non-volatile headers and body sha256 of the production probes.
 *   smoke <preview origin>
 *       After a shadow deploy: P comes from R2 (ETag = sha256 of the decoded body, strong or W/ weak,
 *       `x-pp-manifest-key`), and the preview is noindex.
 *   delete-shadow-deployments         (env CF_API_TOKEN, CF_ACCOUNT_ID)
 *       Delete every preview deployment of the `cf-shadow` branch.
 *   theme-diff <preview origin> <production origin> [--allow-shadow-only]
 *       Print theme slugs only in the shadow manifest / only in production
 *       (from the preview's own themes-manifest.json, after the deploy); exit 1
 *       on shadow-only slugs unless allowed.
 *   verify <preview origin> <manifest file>
 *       Every file of the R2 manifest: the preview's bytes have its sha256.
 *
 * Secrets are read from the environment only and never printed.
 */

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bindingNames,
  droppedFromPreview,
  etagIsSha256,
  expectedFirstConfigDeploy,
  functionModuleSource,
  manifestUrls,
  type PagesProjectLike,
  PREVIEW_ROBOTS_TXT,
  PRODUCTION_PROBE_PATHS,
  type PreviewMode,
  previewDeployProblems,
  previewHeadersFile,
  previewWranglerConfig,
  productionFingerprint,
  productionView,
  SHADOW_PREVIEW,
  shadowPreviewDeployments,
  themeSlugDiff,
  VOLATILE_HEADERS,
} from "./preview.js";
import { buildRoutesJson } from "./routes.js";

const ENTRY = fileURLToPath(new URL("./entry.ts", import.meta.url));
const sha256Hex = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

function fail(message: string): never {
  const line = message.replace(/[\r\n]+/g, " ");
  console.error(`::error::${line}`);
  process.exit(1);
  throw new Error(line);
}

// ------------------------------------------------------------------ bundle

/** Build the preview directory; returns the number of P files left out. */
export function buildPreviewDir(siteDir: string, workDir: string, mode: PreviewMode): number {
  const site = resolve(siteDir);
  const work = resolve(workDir);
  if (work === site || work.startsWith(`${site}${sep}`) || site.startsWith(`${work}${sep}`)) {
    throw new Error("the work dir must not overlap the built site");
  }
  if (existsSync(work)) throw new Error("the work dir must not exist yet");
  if (!existsSync(join(site, "index.html"))) throw new Error("not a built site (no index.html)");
  const out = join(work, "out");
  let dropped = 0;
  cpSync(site, out, {
    recursive: true,
    filter: (src) => {
      const rel = relative(site, src).split(sep).join("/");
      if (rel !== "" && droppedFromPreview(rel)) {
        dropped += 1;
        return false;
      }
      return true;
    },
  });
  if (dropped === 0) throw new Error("no P file found in the built site (wrong directory?)");
  for (const f of ["_routes.json", "_worker.js"]) {
    if (existsSync(join(out, f))) throw new Error(`the built site already has ${f}`);
  }
  writeFileSync(join(out, "_routes.json"), `${JSON.stringify(buildRoutesJson("shadow"))}\n`);
  const headersPath = join(out, "_headers");
  if (!existsSync(headersPath)) throw new Error("the built site has no _headers");
  writeFileSync(headersPath, previewHeadersFile(readFileSync(headersPath, "utf-8")));
  writeFileSync(join(out, "robots.txt"), PREVIEW_ROBOTS_TXT);
  mkdirSync(join(work, "functions"), { recursive: true });
  writeFileSync(join(work, "functions", "[[path]].ts"), functionModuleSource(ENTRY));
  writeFileSync(
    join(work, "wrangler.json"),
    `${JSON.stringify(previewWranglerConfig(mode), null, 2)}\n`,
  );
  return dropped;
}

// ------------------------------------------------------------- Cloudflare

function cfEnv(): { token: string; account: string } {
  const token = process.env.CF_API_TOKEN ?? "";
  const account = process.env.CF_ACCOUNT_ID ?? "";
  if (token === "" || account === "") fail("CF_API_TOKEN and CF_ACCOUNT_ID are required");
  if (!/^[0-9a-f]{32}$/.test(account)) fail("CF_ACCOUNT_ID is not an account id");
  return { token, account };
}

async function cf(path: string, init: { method?: string } = {}): Promise<unknown> {
  const { token, account } = cfEnv();
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects/${SHADOW_PREVIEW.project}${path}`;
  const res = await fetch(url, {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => null)) as {
    success?: boolean;
    result?: unknown;
    errors?: Array<{ code?: unknown; message?: unknown }>;
  } | null;
  if (!res.ok || body?.success !== true) {
    const errs = (body?.errors ?? []).map((e) => `${String(e.code)} ${String(e.message)}`);
    throw new Error(
      `Cloudflare API ${init.method ?? "GET"} ${path || "/"}: HTTP ${res.status} ${errs.join("; ")}`,
    );
  }
  return body?.result;
}

interface ProjectSnapshot {
  fingerprint: string;
  view: Record<string, unknown>;
  preview_bindings: Record<string, string[]>;
  production_bindings: Record<string, string[]>;
}

async function projectSnapshot(file: string, flags: string[]): Promise<void> {
  const project = (await cf("")) as PagesProjectLike;
  const snap: ProjectSnapshot = {
    fingerprint: productionFingerprint(project),
    view: productionView(project),
    preview_bindings: bindingNames(project.deployment_configs?.preview),
    production_bindings: bindingNames(project.deployment_configs?.production),
  };
  writeFileSync(file, `${JSON.stringify(snap, null, 2)}\n`, { mode: 0o600 });
  console.log(`production fingerprint: ${snap.fingerprint}`);
  console.log(`production branch: ${String(project.production_branch)}`);
  console.log(`production binding names: ${JSON.stringify(snap.production_bindings)}`);
  console.log(`preview binding names: ${JSON.stringify(snap.preview_bindings)}`);
  if (flags.includes("--require-deployable")) {
    const problems = previewDeployProblems(project);
    if (problems.length > 0) fail(`refusing the preview deploy: ${problems.join(", ")}`);
  }
  const expect = flags[flags.indexOf("--expect-preview") + 1];
  if (flags.includes("--expect-preview")) {
    const names = snap.preview_bindings;
    const hasShadow =
      (names.r2_buckets ?? []).includes("RELEASES") &&
      (names.services ?? []).includes("PUBLISHER_POINTER");
    const hasAny =
      (names.r2_buckets ?? []).includes("RELEASES") ||
      (names.services ?? []).includes("PUBLISHER_POINTER");
    if (expect === "shadow" && !hasShadow)
      fail("the preview settings do not carry the shadow bindings");
    if (expect === "none" && hasAny) fail("the preview settings still carry a shadow binding");
    if (expect !== "shadow" && expect !== "none") fail("--expect-preview takes shadow or none");
  }
}

export function projectCompare(beforeFile: string, afterFile: string): void {
  const a = JSON.parse(readFileSync(beforeFile, "utf-8")) as ProjectSnapshot;
  const b = JSON.parse(readFileSync(afterFile, "utf-8")) as ProjectSnapshot;
  if (a.fingerprint === b.fingerprint) {
    console.log(`production settings unchanged: ${a.fingerprint}`);
    return;
  }
  // The one expected difference (#1025): the first config-file deploy fills
  // build_config.destination_dir. Anything else, alone or with it, fails.
  const note = expectedFirstConfigDeploy(a.view, b.view);
  if (note !== null) {
    console.log(`production settings: one expected change only — ${note}`);
    console.log(`production fingerprint: ${a.fingerprint} -> ${b.fingerprint}`);
    return;
  }
  const keys = [...new Set([...Object.keys(a.view), ...Object.keys(b.view)])].filter(
    (k) => JSON.stringify(a.view[k]) !== JSON.stringify(b.view[k]),
  );
  fail(`PRODUCTION Pages settings changed (${keys.join(", ")}): read the runbook rollback`);
}

async function deleteShadowDeployments(): Promise<void> {
  const project = (await cf("")) as PagesProjectLike;
  const canonical = project.canonical_deployment?.id;
  const ids: string[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const list = (await cf(`/deployments?env=preview&per_page=25&page=${page}`)) as unknown[];
    ids.push(...shadowPreviewDeployments(list as never, canonical));
    if (list.length < 25) break;
  }
  for (const id of ids) {
    if (!/^[0-9a-f-]{36}$/.test(id)) fail("unexpected deployment id shape");
    await cf(`/deployments/${id}?force=true`, { method: "DELETE" });
    console.log(`deleted cf-shadow deployment ${id}`);
  }
  console.log(`deleted ${ids.length} cf-shadow deployment(s)`);
}

// -------------------------------------------------------------- site reads

interface ProbeAnswer {
  status: number;
  headers: Record<string, string>;
  body_sha256: string;
}

async function probe(
  origin: string,
  path: string,
  init: RequestInit = {},
): Promise<{ a: ProbeAnswer; body: Uint8Array }> {
  const res = await fetch(`${origin}${path}`, {
    redirect: "manual",
    ...init,
    signal: AbortSignal.timeout(30_000),
  });
  const body = new Uint8Array(await res.arrayBuffer());
  const pairs: Array<[string, string]> = [];
  res.headers.forEach((v, k) => {
    pairs.push([k, v]);
  });
  const headers: Record<string, string> = {};
  for (const [k, v] of pairs.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))) {
    if (!VOLATILE_HEADERS.includes(k)) headers[k] = v;
  }
  return { a: { status: res.status, headers, body_sha256: sha256Hex(body) }, body };
}

async function siteSnapshot(origin: string, file: string): Promise<void> {
  const paths = [...PRODUCTION_PROBE_PATHS];
  const m = await probe(origin, "/themes/themes-manifest.json");
  const list = JSON.parse(new TextDecoder().decode(m.body)) as Array<{ slug?: unknown }>;
  const slug = list.find((t) => typeof t.slug === "string")?.slug;
  if (typeof slug === "string" && /^[a-z0-9-]{1,64}$/.test(slug)) {
    paths.push(`/themes/${slug}/lineage.json`, `/themes/?theme=${slug}`);
  }
  const out: Record<string, ProbeAnswer> = {};
  for (const p of paths) out[p] = (await probe(origin, p)).a;
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`${origin}: ${paths.length} answers recorded`);
}

function siteCompare(beforeFile: string, afterFile: string): void {
  const a = JSON.parse(readFileSync(beforeFile, "utf-8")) as Record<string, ProbeAnswer>;
  const b = JSON.parse(readFileSync(afterFile, "utf-8")) as Record<string, ProbeAnswer>;
  const differing = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]),
  );
  if (differing.length > 0) {
    for (const k of differing) console.log(`differs: ${k}`);
    fail(`production answers changed on ${differing.length} URL(s)`);
  }
  console.log(`production answers unchanged on ${Object.keys(a).length} URL(s)`);
}

// --------------------------------------------------------- preview checks

const NOINDEX_RE = /(^|,)\s*noindex\s*(,|$)/i;

export async function smoke(origin: string): Promise<void> {
  const deadline = Date.now() + 180_000;
  let last = "";
  for (;;) {
    const { a, body } = await probe(origin, "/themes/themes-manifest.json").catch((e: unknown) => ({
      a: { status: 0, headers: {}, body_sha256: "" } as ProbeAnswer,
      body: new TextEncoder().encode(String(e)),
    }));
    const key = a.headers["x-pp-manifest-key"] ?? "";
    const etag = a.headers.etag ?? "";
    last = `status ${a.status}, manifest key ${key === "" ? "none" : "set"}`;
    if (a.status === 200 && /^releases\/shadow\//.test(key)) {
      if (!etagIsSha256(etag, sha256Hex(body)))
        fail("the R2 answer's ETag is not the sha256 of its (decoded) bytes");
      if (!NOINDEX_RE.test(a.headers["x-robots-tag"] ?? "")) fail("P answer is not noindex");
      console.log(`P is served from R2: ${key}`);
      break;
    }
    if (Date.now() > deadline) fail(`the preview did not serve P from R2 in 180 s (${last})`);
    await new Promise((r) => setTimeout(r, 10_000));
  }
  for (const path of ["/", "/themes/"]) {
    const { a } = await probe(origin, path);
    if (a.status !== 200) fail(`${path} answered ${a.status} on the preview`);
    if (!NOINDEX_RE.test(a.headers["x-robots-tag"] ?? "")) fail(`${path} is not noindex`);
  }
  const robots = await probe(origin, "/robots.txt");
  if (robots.a.body_sha256 !== sha256Hex(PREVIEW_ROBOTS_TXT))
    fail("robots.txt is not the preview's");
  console.log("preview noindex: /, /themes/, P and robots.txt");
}

/**
 * Theme slugs only in the shadow manifest / only in production. The workflow
 * cannot read the shadow manifest before the deploy (the pointer is behind a
 * service binding and the token has no R2 read), so this runs right after the
 * deploy, from the preview's own `themes-manifest.json` (the answer must come
 * from R2: `x-pp-manifest-key`). Shadow-only slugs fail unless allowed.
 */
export async function themeDiff(
  previewOrigin: string,
  productionOrigin: string,
  allowShadowOnly: boolean,
): Promise<void> {
  const path = "/themes/themes-manifest.json";
  const sh = await probe(previewOrigin, path);
  if (sh.a.status !== 200 || !/^releases\/shadow\//.test(sh.a.headers["x-pp-manifest-key"] ?? ""))
    fail(`the preview's themes-manifest.json did not come from R2 (HTTP ${sh.a.status})`);
  const pr = await probe(productionOrigin, path);
  if (pr.a.status !== 200) fail(`production themes-manifest.json answered ${pr.a.status}`);
  let diff: ReturnType<typeof themeSlugDiff>;
  try {
    diff = themeSlugDiff(new TextDecoder().decode(sh.body), new TextDecoder().decode(pr.body));
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
  console.log(
    `theme slugs only in the shadow manifest (${diff.shadowOnly.length}): ${diff.shadowOnly.join(" ") || "-"}`,
  );
  console.log(
    `theme slugs only in production (${diff.productionOnly.length}): ${diff.productionOnly.join(" ") || "-"}`,
  );
  if (diff.shadowOnly.length > 0) {
    if (!allowShadowOnly)
      fail(
        `${diff.shadowOnly.length} theme slug(s) exist only in the shadow manifest: stop the preview, or dispatch again with allow_shadow_only_themes`,
      );
    console.log("shadow-only theme slugs allowed by the dispatch input");
  }
}

export async function verify(origin: string, manifestFile: string): Promise<void> {
  const text = readFileSync(manifestFile, "utf-8");
  const files = manifestUrls(text);
  const problems: string[] = [];
  const keys = new Set<string>();
  for (const f of files) {
    const { a, body } = await probe(origin, f.url);
    const got = sha256Hex(body);
    if (a.status !== 200) problems.push(`${f.url}: HTTP ${a.status}`);
    else if (got !== f.sha256) problems.push(`${f.url}: sha256 ${got} != manifest ${f.sha256}`);
    else if (!etagIsSha256(a.headers.etag, f.sha256))
      problems.push(`${f.url}: ETag ${a.headers.etag}`);
    if (!NOINDEX_RE.test(a.headers["x-robots-tag"] ?? "")) problems.push(`${f.url}: not noindex`);
    const key = a.headers["x-pp-manifest-key"] ?? "";
    if (!/^releases\/shadow\//.test(key)) problems.push(`${f.url}: no R2 manifest key`);
    keys.add(key || "(none)");
  }
  console.log(`checked ${files.length} file(s); manifest keys seen: ${[...keys].join(" ")}`);
  if (keys.size !== 1)
    problems.push("the answers came from more than one manifest (pointer moved?)");
  if (problems.length > 0) {
    for (const p of problems.slice(0, 50)) console.log(`  ${p}`);
    fail(`${problems.length} problem(s) against the R2 manifest`);
  }
  console.log(`all ${files.length} file(s) match the R2 manifest sha256 byte for byte`);
}

// -------------------------------------------------------------------- main

async function main(argv: string[]): Promise<void> {
  const [cmd, a, b, c, ...rest] = argv;
  switch (cmd) {
    case "bundle": {
      if (!a || !b || (c !== "shadow" && c !== "inert"))
        fail("bundle <site> <work> <shadow|inert>");
      const dropped = buildPreviewDir(a, b, c);
      console.log(`preview bundle (${c}) written; ${dropped} P file(s) left to the Function`);
      return;
    }
    case "project-snapshot":
      if (!a) fail("project-snapshot <file> [flags]");
      return projectSnapshot(
        a,
        [b, c, ...rest].filter((x): x is string => x !== undefined),
      );
    case "project-compare":
      if (!a || !b) fail("project-compare <before> <after>");
      return projectCompare(a, b);
    case "site-snapshot":
      if (!a || !b) fail("site-snapshot <origin> <file>");
      return siteSnapshot(a, b);
    case "site-compare":
      if (!a || !b) fail("site-compare <before> <after>");
      return siteCompare(a, b);
    case "smoke":
      return smoke(a ?? SHADOW_PREVIEW.origin);
    case "delete-shadow-deployments":
      return deleteShadowDeployments();
    case "theme-diff":
      if (!a || !b) fail("theme-diff <preview origin> <production origin> [--allow-shadow-only]");
      return themeDiff(a, b, c === "--allow-shadow-only");
    case "verify":
      if (!a || !b) fail("verify <preview origin> <manifest file>");
      return verify(a, b);
    default:
      fail(`unknown command ${String(cmd)}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e: unknown) =>
    fail(e instanceof Error ? e.message : String(e)),
  );
}
