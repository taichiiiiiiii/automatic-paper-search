// Worker environment bindings for apps/api. Supersedes worker/index.ts's
// `Env` interface (adds the KV flags binding, the Durable Object binding,
// and the explicit DISPATCH_MODE var — see docs/design/39 §4.2-7, §4.5).

import type { FlagsKv } from "./lib/kv-flags.js";

export interface Env {
  // GitHub fine-grained PAT, `actions:write`. Empty/unset in dry-run mode.
  GH_DISPATCH_PAT?: string;
  GH_OWNER: string;
  GH_REPO: string;
  GH_WORKFLOW_FILE: string;
  GH_REF: string;
  // §4.5: explicit mode binding — never inferred from PAT presence.
  DISPATCH_MODE?: string;
  // §4.2-6/7: origin allowlist + accept-stop flag, read fresh per request.
  // KVNamespace in production; any object satisfying FlagsKv in tests.
  // GET /api/health reads KV_KEY_NAMESPACE_TAG from this binding (not a
  // `vars` default — see src/config.ts) so a misbound namespace shows up
  // as a wrong/missing tag instead of a reassuring but false one.
  CONFIG_KV: FlagsKv;
  // Durable Object binding for exact quota counting (§5). Optional in the
  // Env type because tests supply a quota backend directly via deps and
  // never touch this field.
  QUOTA?: DurableObjectNamespace;
  // Stage 1 global Pacer (design 56 §1.5, #742). The routes answer 404
  // unless PACER_ENABLED is exactly "1" (default: unset = off).
  PACER?: DurableObjectNamespace;
  PACER_ENABLED?: string;
  // Bearer secret (`wrangler secret put PACER_TOKEN`, owner only). Unset =
  // the routes fail closed with 503 even when enabled.
  PACER_TOKEN?: string;
  // S2 background share while quick is active: 1 of every N slots (default
  // 4, 0 = blocked). Read by the Pacer DO.
  PACER_S2_BACKGROUND_SHARE?: string;
  // Stage 3 Publisher (design 57 §4, #790). The routes answer 404 unless
  // PUBLISHER_ENABLED is exactly "1" (default: unset = off).
  PUBLISHER?: DurableObjectNamespace;
  PUBLISHER_ENABLED?: string;
  // Bearer secret (owner only). Unset = 503 even when enabled.
  PUBLISHER_TOKEN?: string;
  // #964 (PR8e-3b, D-56-16): the GitHub writers' ingest token (Worker
  // secret; the same value as the GitHub secret PAPERPILOT_INGEST_TOKEN).
  // Rotated every 90 days: during a rotation the old value stays in
  // PUBLISHER_INGEST_TOKEN_PREVIOUS until every writer uses the new one.
  // Unset = /api/publisher-jobs/ingest answers 503 even when enabled.
  PUBLISHER_INGEST_TOKEN?: string;
  PUBLISHER_INGEST_TOKEN_PREVIOUS?: string;
  // Stage 3 GitHub App (design 57 §5.7, #951; src/publisher/app-config.ts).
  // Read only when PUBLISHER_ENABLED is "1". The private key is a Worker
  // secret only (PKCS#8 PEM, converted once with
  // `openssl pkcs8 -topk8 -nocrypt`); never a var, a GitHub secret or R2.
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  // #961 (stage 3 PR8e-3a): the private release bucket the Publisher DO reads
  // manifests from and the shadow-build job writes the Publisher's manifests
  // to (stage 3: `paperpilot-pipeline-shadow`, wrangler.jsonc). Unbound =
  // the manifest check fails closed and the job answers 503.
  RELEASES_BUCKET?: unknown;
  // #963 4: the prod channel's own private release bucket
  // (`paperpilot-releases-prod`, wrangler.jsonc only — the pipeline Worker
  // never binds it). Read only for prod-channel versions, which stage 3
  // never has.
  PROD_RELEASES_BUCKET?: unknown;
  // #1108 (design 57 §19.9.3, §19.9.6): the Workflow of the Cloudflare route
  // (src/theme-route/workflow.ts) and the pipeline Worker's internal entrypoint
  // `RoutedRuns` (a service binding, no URL, no token). wrangler.jsonc only.
  THEME_ROUTE_WORKFLOW?: unknown;
  ROUTED_RUNS?: unknown;
}
