/**
 * design 57 §12 PR8f-2 (#1025, D-57-33): the `cf-shadow` Pages preview — what
 * the dispatch-only workflow `.github/workflows/cf-shadow-preview.yml` deploys
 * and how it proves the production Pages project is left as it was.
 *
 * Node-only (run by `preview-cli.ts` through tsx, and by the tests); nothing
 * in the production Worker (`src/index.ts`) or the web build imports it.
 *
 * Mechanism (why production cannot pick any of this up):
 * - The preview bundle is built in a throw-away directory OUTSIDE the repo
 *   (`$RUNNER_TEMP/cf-shadow`): a copy of the built site without the P files
 *   (so a P request can only be answered by the Function), `_routes.json`
 *   from P, `functions/[[path]].ts` re-exporting `entry.ts`, and a Pages
 *   `wrangler.json`. The production deploys keep running from `apps/api`
 *   with `apps/web/out` (prod-off.test.ts, channel-1012.test.ts), so they
 *   never see that directory, its Function or its config.
 * - wrangler picks the config's `env.preview` when `--branch` is not the
 *   project's production branch (`project.production_branch === branch`
 *   decides production in `wrangler pages deploy`), and the bindings travel
 *   only in that deployment's Functions bundle. A Pages config deploy sets
 *   the PREVIEW settings of the project (all previews share them, Cloudflare
 *   docs), never `deployment_configs.production`. The top level of the
 *   config is inert on purpose (no bindings, `PP_THEME_FUNCTION=off`): even
 *   if wrangler ever chose the top level, nothing would be served from R2.
 * - Before every deploy the workflow reads the project (names only), refuses
 *   unless the production branch is `production` and the project has no Git
 *   source, and after the run it compares a fingerprint of everything that
 *   decides production (`productionView`) with the one read before; any
 *   difference fails the run.
 */

import { createHash } from "node:crypto";
import { servedRepoPathForUrl, servedUrlPath } from "@paperpilot/core/served-paths";
import { PAGES_PRODUCTION_BRANCH, PAGES_PROJECT_NAME, PUBLIC_ORIGIN } from "@paperpilot/core/site";

export const SHADOW_PREVIEW = Object.freeze({
  project: PAGES_PROJECT_NAME,
  productionBranch: PAGES_PRODUCTION_BRANCH,
  productionOrigin: PUBLIC_ORIGIN,
  /** The preview branch alias (D-57-10): `https://cf-shadow.<project>.pages.dev`. */
  branch: "cf-shadow",
  origin: `https://cf-shadow.${PAGES_PROJECT_NAME}.pages.dev`,
  /** The production Worker and its named entrypoint (D-57-30, PR #1017). */
  worker: "paperpilot-themes",
  entrypoint: "PublisherPointer",
  /** The shadow bucket the Function reads (the Function only calls `get`). */
  bucket: "paperpilot-pipeline-shadow",
  /** Same as the project's current setting (read 2026-12-27), so nothing else moves. */
  compatibilityDate: "2026-10-04",
});

/** `shadow`: serve the shadow channel. `inert`: same Function, no bindings, pass-through (cleanup). */
export type PreviewMode = "shadow" | "inert";

/**
 * The Pages config written next to the preview bundle. Only `env.preview`
 * carries the bindings; the top level (local and production per the Pages
 * docs) is inert and there is deliberately no `env.production`.
 */
export function previewWranglerConfig(mode: PreviewMode): Record<string, unknown> {
  if (mode !== "shadow" && mode !== "inert") throw new TypeError(`unknown preview mode ${mode}`);
  const preview: Record<string, unknown> =
    mode === "shadow"
      ? {
          vars: { PP_THEME_FUNCTION: "shadow", PP_PREVIEW: "1" },
          r2_buckets: [{ binding: "RELEASES", bucket_name: SHADOW_PREVIEW.bucket }],
          services: [
            {
              binding: "PUBLISHER_POINTER",
              service: SHADOW_PREVIEW.worker,
              entrypoint: SHADOW_PREVIEW.entrypoint,
            },
          ],
        }
      : { vars: { PP_THEME_FUNCTION: "off", PP_PREVIEW: "1" }, r2_buckets: [], services: [] };
  return {
    name: SHADOW_PREVIEW.project,
    pages_build_output_dir: "./out",
    compatibility_date: SHADOW_PREVIEW.compatibilityDate,
    vars: { PP_THEME_FUNCTION: "off" },
    env: { preview },
  };
}

/** The site's `_headers` plus a `/*` rule marking every static answer noindex. */
export function previewHeadersFile(original: string): string {
  const base = original.endsWith("\n") ? original : `${original}\n`;
  return `${base}/*\n  X-Robots-Tag: noindex\n`;
}

/** The preview's robots.txt: nothing on the preview is for crawlers. */
export const PREVIEW_ROBOTS_TXT = "User-agent: *\nDisallow: /\n";

/**
 * Files of the built site (paths relative to `out/`, POSIX) left out of the
 * preview: every file of P. A P request on the preview is then answered by
 * the Function from R2 or not at all (never by an old static copy), so the
 * byte check against the R2 manifest cannot pass by accident.
 */
export function droppedFromPreview(relPath: string): boolean {
  return servedRepoPathForUrl(relPath) !== null;
}

/** `functions/[[path]].ts`: the Function is exactly `entry.ts` (`onRequest`). */
export function functionModuleSource(entryAbsPath: string): string {
  if (!entryAbsPath.startsWith("/") || !entryAbsPath.endsWith("/pages-function/entry.ts")) {
    throw new TypeError("entry path must be the absolute path of pages-function/entry.ts");
  }
  return [
    "// Generated by apps/api/src/pages-function/preview-cli.ts (#1025). Not tracked.",
    `export { onRequest } from ${JSON.stringify(entryAbsPath)};`,
    "",
  ].join("\n");
}

// ------------------------------------------------------------ project reads

/** The parts of `GET /accounts/:a/pages/projects/:p` this module reads. */
export interface PagesProjectLike {
  name?: unknown;
  subdomain?: unknown;
  domains?: unknown;
  production_branch?: unknown;
  source?: unknown;
  build_config?: unknown;
  production_script_name?: unknown;
  canonical_deployment?: { id?: unknown } | null;
  deployment_configs?: { production?: unknown; preview?: unknown };
}

const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** Recursively key-sorted copy (stable JSON). */
function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object).sort())
      out[k] = sorted((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

/**
 * A deployment config with every environment variable reduced to its type;
 * a plain-text value only as its sha256, a secret never (the API returns
 * secrets empty, and they are not looked at anyway).
 */
export function redactConfig(config: unknown): unknown {
  if (config === null || typeof config !== "object") return config ?? null;
  const out: Record<string, unknown> = { ...(config as Record<string, unknown>) };
  const vars = out.env_vars;
  if (vars !== null && typeof vars === "object") {
    const red: Record<string, unknown> = {};
    for (const [name, raw] of Object.entries(vars as Record<string, unknown>)) {
      const e = (raw ?? {}) as { type?: unknown; value?: unknown };
      red[name] =
        e.type === "plain_text" && typeof e.value === "string"
          ? { type: e.type, value_sha256: sha256Hex(e.value) }
          : { type: typeof e.type === "string" ? e.type : "unknown" };
    }
    out.env_vars = red;
  }
  return sorted(out);
}

/**
 * Everything of the project that decides what production serves. The
 * preview's config, `latest_deployment`, `uses_functions` and
 * `preview_script_name` are left out on purpose: a preview deploy may move
 * them and they do not change production.
 */
export function productionView(project: PagesProjectLike): Record<string, unknown> {
  const domains = Array.isArray(project.domains) ? [...project.domains].map(String).sort() : null;
  return sorted({
    name: project.name ?? null,
    subdomain: project.subdomain ?? null,
    domains,
    production_branch: project.production_branch ?? null,
    source: project.source ?? null,
    build_config: project.build_config ?? null,
    production_script_name: project.production_script_name ?? null,
    canonical_deployment_id: project.canonical_deployment?.id ?? null,
    production: redactConfig(project.deployment_configs?.production),
  }) as Record<string, unknown>;
}

/** Stable (key-sorted) JSON, for comparing two views. */
export function stableJson(v: unknown): string {
  return JSON.stringify(sorted(v));
}

/**
 * #1025 (live run 2026-12-27): the FIRST deploy from a Pages config file sets
 * the project-level `build_config.destination_dir` from empty to the config's
 * `pages_build_output_dir` (`out`). That one transition is expected (the field
 * is unused: production releases pass the directory explicitly and the project
 * has no Git source). Returns the note to print when `before` -> `after` is
 * exactly that and nothing else differs; null for no difference or any other
 * difference (the caller fails on it).
 */
export const FIRST_CONFIG_DEPLOY_NOTE =
  'build_config.destination_dir: "" -> "out" (the first config-file deploy; unused, production releases pass the directory explicitly)';

export function expectedFirstConfigDeploy(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string | null {
  const a = before.build_config;
  const b = after.build_config;
  const isObj = (x: unknown): x is Record<string, unknown> =>
    x !== null && typeof x === "object" && !Array.isArray(x);
  if (!isObj(a) || !isObj(b)) return null;
  const emptyBefore =
    a.destination_dir === "" || a.destination_dir === null || !("destination_dir" in a);
  if (!emptyBefore || b.destination_dir !== "out") return null;
  if (stableJson({ ...a, destination_dir: "out" }) !== stableJson(b)) return null;
  const rest = (v: Record<string, unknown>) => {
    const { build_config: _ignored, ...others } = v;
    return stableJson(others);
  };
  if (rest(before) !== rest(after)) return null;
  return FIRST_CONFIG_DEPLOY_NOTE;
}

/** sha256 of the stable JSON of {@link productionView}. */
export function productionFingerprint(project: PagesProjectLike): string {
  return sha256Hex(JSON.stringify(productionView(project)));
}

const BINDING_KINDS = [
  "env_vars",
  "kv_namespaces",
  "durable_object_namespaces",
  "d1_databases",
  "r2_buckets",
  "services",
  "queue_producers",
  "analytics_engine_datasets",
  "ai_bindings",
  "hyperdrive_bindings",
  "vectorize_bindings",
] as const;

/** Binding names per kind (never values) of one deployment config, for the job log. */
export function bindingNames(config: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (config === null || typeof config !== "object") return out;
  for (const kind of BINDING_KINDS) {
    const v = (config as Record<string, unknown>)[kind];
    if (v !== null && typeof v === "object") {
      const names = Object.keys(v as object).sort();
      if (names.length > 0) out[kind] = names;
    }
  }
  return out;
}

/** Why the project must not get a preview deploy now (empty = go). */
export function previewDeployProblems(project: PagesProjectLike): string[] {
  const problems: string[] = [];
  if (project.name !== SHADOW_PREVIEW.project) problems.push("project_name_mismatch");
  if (project.production_branch !== SHADOW_PREVIEW.productionBranch) {
    problems.push("production_branch_unexpected");
  }
  // wrangler decides production by `production_branch === branch`.
  if (project.production_branch === SHADOW_PREVIEW.branch)
    problems.push("preview_branch_is_production");
  // A Git-connected project could build previews (and their config) from the repo.
  if (project.source !== undefined && project.source !== null)
    problems.push("project_has_git_source");
  if (project.deployment_configs?.production === undefined)
    problems.push("production_config_missing");
  return problems;
}

// ------------------------------------------------------------- deployments

export interface DeploymentLike {
  id?: unknown;
  environment?: unknown;
  deployment_trigger?: { metadata?: { branch?: unknown } | null } | null;
}

/**
 * The deployments `stop`/`cleanup` delete: preview deployments of the
 * `cf-shadow` branch only. A production deployment, the canonical
 * (production) deployment and any other branch are never selected.
 */
export function shadowPreviewDeployments(
  list: readonly DeploymentLike[],
  canonicalId: unknown,
): string[] {
  return list
    .filter(
      (d) =>
        typeof d.id === "string" &&
        d.id !== canonicalId &&
        d.environment === "preview" &&
        d.deployment_trigger?.metadata?.branch === SHADOW_PREVIEW.branch,
    )
    .map((d) => d.id as string);
}

// ------------------------------------------------------------ verification

/** The URL paths and sha256 the shadow manifest promises (`paperpilot-release-v1`). */
export function manifestUrls(text: string): Array<{ url: string; sha256: string }> {
  const m = JSON.parse(text) as {
    schema?: unknown;
    channel?: unknown;
    files?: Record<string, { sha256?: unknown }>;
  };
  if (m.schema !== "paperpilot-release-v1") throw new Error("not a paperpilot-release-v1 manifest");
  if (m.channel !== "shadow") throw new Error("not a shadow manifest");
  if (typeof m.files !== "object" || m.files === null) throw new Error("manifest has no files");
  const out: Array<{ url: string; sha256: string }> = [];
  for (const [path, entry] of Object.entries(m.files)) {
    const url = servedUrlPath(path);
    const sha = entry?.sha256;
    if (url === null || typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha)) {
      throw new Error(`manifest entry out of P or without sha256: ${path}`);
    }
    out.push({ url: `/${url}`, sha256: sha });
  }
  return out.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
}

/**
 * #1025: the preview's ETag for a P answer is the strong `"<sha256>"`; behind
 * Cloudflare's compression the edge weakens it to `W/"<sha256>"` (live run
 * 2026-12-27). Both are accepted, nothing else (not another hash, not a
 * missing or unquoted value, not a list).
 */
export function etagIsSha256(etag: string | null | undefined, sha256: string): boolean {
  return etag === `"${sha256}"` || etag === `W/"${sha256}"`;
}

/**
 * Theme slugs of two `themes-manifest.json` bodies (arrays of `{slug}`):
 * present only in the shadow manifest / only in production. Throws on a body
 * that is not such an array.
 */
export function themeSlugDiff(
  shadowText: string,
  productionText: string,
): { shadowOnly: string[]; productionOnly: string[] } {
  const slugs = (text: string, label: string): Set<string> => {
    const list = JSON.parse(text) as unknown;
    if (!Array.isArray(list)) throw new Error(`${label} themes-manifest is not an array`);
    const out = new Set<string>();
    for (const t of list) {
      const slug = (t as { slug?: unknown } | null)?.slug;
      if (typeof slug !== "string" || !/^[a-z0-9-]{1,64}$/.test(slug)) {
        throw new Error(`${label} themes-manifest has an entry without a valid slug`);
      }
      out.add(slug);
    }
    return out;
  };
  const sh = slugs(shadowText, "shadow");
  const pr = slugs(productionText, "production");
  return {
    shadowOnly: [...sh].filter((x) => !pr.has(x)).sort(),
    productionOnly: [...pr].filter((x) => !sh.has(x)).sort(),
  };
}

/** Headers that differ per request or per edge, left out of the before/after comparison. */
export const VOLATILE_HEADERS: readonly string[] = Object.freeze([
  "age",
  "alt-svc",
  "cf-cache-status",
  "cf-ray",
  "content-encoding",
  "content-length",
  "date",
  "nel",
  "report-to",
  "server",
  "server-timing",
]);

/** The production URLs whose answers (headers and body) must not change. */
export const PRODUCTION_PROBE_PATHS: readonly string[] = Object.freeze([
  "/",
  "/themes/",
  "/themes/themes-manifest.json",
  "/themes/_quality.json",
  "/lineage-quality-v1.json",
  "/robots.txt",
  "/_paperpilot-deployment.json",
  "/__pp_smoke_missing__/",
]);
