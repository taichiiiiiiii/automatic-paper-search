// Stage 2 outbound-intercept egress policy (design 56 §1.4 / §6.1, #758 PR3).
//
// The table of hosts the pipeline Container may reach, and what the
// intercept Worker does for each. The Container is started with
// `enableInternet: false`; every allow-listed host gets its own
// `interceptOutboundHttps(host, Egress({ props: { registeredHost: host } }))`
// (and the same for HTTP, which the handler always refuses), and a final
// `*` intercept that denies everything else. See handler.ts for the checks.
//
// Hosts were taken from the pipeline sources (grep of `https://` in
// apps/pipeline/src, 2026-12-20):
//   api.semanticscholar.org  S2 (s2Citations, discoverSeeds, s2CitationCounts,
//                            s2AbstractFallback, fetchRelated, collect)
//   api.openalex.org         OpenAlex (openalexFetch, collect openalexGate)
//   arxiv.org                arXiv HTML (arxivHtmlSource, robots Crawl-delay 15 s)
//   export.arxiv.org         arXiv API (collect arxiv source, arxivOral)
//   api.crossref.org         Crossref references (crossrefReferences, keyless)
//   sparql.dblp.org          DBLP SPARQL (dblpVenues POST, linkExternalIds
//                            GET; /sparql only, keyless; #841)
//   huggingface.co           HF Papers API (feed/hfPapers, keyless). The q8
//                            ONNX embedding model is baked into the image
//                            (#762), so the model CDN hosts are NOT listed.
//   api.groq.com             Groq LLM (lineage/llm/groq.ts, POST)
//   api.github.com           GitHub REST (collect githubApi signals)
//   codeload.github.com      #884: this repository's source tarball of T
//                            (`/<repo>/tar.gz/<sha>`, GET, keyless) for the
//                            Container gate; registered ONLY for a run
//                            started with `gate` (`optIn: "gate"`)
//   <Pacer Worker origin>    stage 1 global Pacer (POST /api/pacer/{reserve,
//                            commit,cancel}; no query, no `consume`, #823)
//
// Keys live only in Worker secrets. The Container's env holds at most the
// placeholder EGRESS_KEY_PLACEHOLDER, so the existing "key present → send the
// key header" code paths keep choosing the keyed path (S2), while the real
// value is added here.

import type { PacerResource } from "../lib/pacer.js";

/** Worker secret names the intercept reads. Never the Container's env. */
export const EGRESS_SECRET_NAMES = [
  "EGRESS_S2_API_KEY",
  "EGRESS_OPENALEX_API_KEY",
  "EGRESS_GROQ_API_KEY",
  "EGRESS_GITHUB_TOKEN",
  "PACER_TOKEN",
] as const;
export type EgressSecretName = (typeof EGRESS_SECRET_NAMES)[number];
export type EgressSecrets = Partial<Record<EgressSecretName, string>>;

/** Value the Container's env carries instead of a real key (e.g.
 * `PAPERPILOT_S2_API_KEY=injected-by-egress`). Whatever the Container sends
 * in a key header is discarded; this constant only documents the contract. */
export const EGRESS_KEY_PLACEHOLDER = "injected-by-egress";

/** Header the Container's Pacer client puts on a paced request (S2 keyed,
 * arXiv) with the reservation id it got from /api/pacer/reserve. The
 * intercept claims the reservation (commit) before forwarding and never
 * forwards this header upstream. */
export const EGRESS_PACER_RESERVATION_HEADER = "x-paperpilot-pacer-reservation";

export type EgressMethod = "GET" | "HEAD" | "POST";

export interface EgressKeyRule {
  /** Header the key travels in upstream. */
  header: "x-api-key" | "authorization";
  /** `Bearer <key>` for authorization; raw value for x-api-key. */
  scheme: "bearer" | "raw";
  secret: EgressSecretName;
  /**
   * `always`: every request gets the key (OpenAlex: Cloudflare's egress has
   * a keyless budget of 0, stage 0 finding; Groq and the Pacer cannot work
   * without one).
   * `on-request`: only when the Container's request carries `header` (any
   * value, normally the placeholder). Keeps today's split for S2: keyed
   * calls are paced at 1 req/s, the keyless fetchRelated calls stay keyless
   * (design 56 §1.5 "Pacer の外に残る S2 の呼び出し").
   */
  mode: "always" | "on-request";
}

export interface EgressPacerRule {
  resource: PacerResource;
  /** `keyed`: only requests that get a key (S2's 1 req/s is per key);
   * `always`: every request (arXiv's Crawl-delay is per host). */
  when: "always" | "keyed";
}

export interface EgressHostRule {
  host: string;
  source: string;
  methods: readonly EgressMethod[];
  key?: EgressKeyRule;
  pacer?: EgressPacerRule;
  /** When set, the path must start with one of these. */
  pathPrefixes?: readonly string[];
  /** When set, the path must equal one of these (after URL parsing, which
   * resolves dot segments; no prefix match, no trailing slash). */
  exactPaths?: readonly string[];
  /** The stage 1 Pacer origin (#823, design 56 §5.6): no query string, the
   * body must be a UTF-8 JSON object, and no key (at any depth) may contain
   * `consume` (case-insensitive). `consume: true` is the egress intercept's
   * own single-use claim, which it sends to the Durable Object directly;
   * the Container never needs it. */
  pacerControl?: true;
  /** Query parameters that look like credentials by name but are not, on
   * one exact path (#758 must-fix: a credential-looking parameter is
   * otherwise refused with 400, never silently dropped). */
  queryParamExemptions?: readonly EgressQueryParamExemption[];
  /** #884: the host is intercepted only for a run that asks for it (a start
   * with `gate`); every other run gets the catch-all deny for it. */
  optIn?: "gate";
  /** #884 (#886 review): the normalised path must match this whole (on top
   * of `pathPrefixes`): one exact shape, so no encoded slash/dot or extra
   * segment rides along after an allowed prefix. */
  pathPattern?: RegExp;
  /** #886 re-review: no query string at all (403 `query_not_allowed`). */
  noQuery?: true;
}

export interface EgressQueryParamExemption {
  /** Exact path (no prefix match). */
  path: string;
  /** Exact parameter name (case-sensitive). */
  param: string;
}

export const STATIC_EGRESS_RULES: readonly EgressHostRule[] = [
  {
    host: "api.semanticscholar.org",
    source: "s2",
    methods: ["GET", "POST"],
    key: { header: "x-api-key", scheme: "raw", secret: "EGRESS_S2_API_KEY", mode: "on-request" },
    pacer: { resource: "s2", when: "keyed" },
    // `token` is S2's continuation token of the bulk search, not a
    // credential (catalog/resolveAbstractReplacementsCli.ts pages with it);
    // refusing or dropping it would repeat page 1 forever.
    queryParamExemptions: [{ path: "/graph/v1/paper/search/bulk", param: "token" }],
  },
  {
    host: "api.openalex.org",
    source: "openalex",
    methods: ["GET"],
    key: {
      header: "authorization",
      scheme: "bearer",
      secret: "EGRESS_OPENALEX_API_KEY",
      mode: "always",
    },
  },
  {
    host: "arxiv.org",
    source: "arxiv-html",
    methods: ["GET", "HEAD"],
    pacer: { resource: "arxiv", when: "always" },
  },
  { host: "export.arxiv.org", source: "arxiv-api", methods: ["GET"] },
  { host: "api.crossref.org", source: "crossref", methods: ["GET"] },
  // #841: only the SPARQL endpoint. dblpVenues (the theme CLI's
  // PAPERPILOT_DBLP_VENUES) POSTs a form-encoded query, linkExternalIds GETs
  // one; read-only either way. Moving dblpVenues to GET would change its
  // offline-replay snapshots (#758), so POST stays allowed.
  { host: "sparql.dblp.org", source: "dblp", methods: ["GET", "POST"], exactPaths: ["/sparql"] },
  { host: "huggingface.co", source: "hf-papers", methods: ["GET"], pathPrefixes: ["/api/papers/"] },
  {
    host: "api.groq.com",
    source: "groq",
    methods: ["POST"],
    key: {
      header: "authorization",
      scheme: "bearer",
      secret: "EGRESS_GROQ_API_KEY",
      mode: "always",
    },
    pathPrefixes: ["/openai/v1/"],
  },
  {
    host: "api.github.com",
    source: "github",
    methods: ["GET"],
    key: {
      header: "authorization",
      scheme: "bearer",
      secret: "EGRESS_GITHUB_TOKEN",
      mode: "on-request",
    },
  },
  {
    // #884: T's tree for the Container gate (apps/pipeline containerGate.ts
    // tarballUrl). Public repository, read-only, no key; registered only
    // for a run started with `gate`.
    host: "codeload.github.com",
    source: "gate-tree",
    methods: ["GET"],
    pathPrefixes: ["/taichiiiiiiii/automatic-paper-search/tar.gz/"],
    pathPattern: /^\/taichiiiiiiii\/automatic-paper-search\/tar\.gz\/[0-9a-f]{40}$/,
    noQuery: true,
    optIn: "gate",
  },
];

/** The Pacer Worker origin (`https://<worker>.workers.dev`, no path).
 * Returns null for anything that is not a bare https origin on 443. */
export function parsePacerOrigin(raw: string | undefined): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  return url.hostname;
}

/** Builds the host → rule map; the Pacer origin is added when configured.
 * A Pacer origin that collides with a static host is refused (it would
 * change that host's key rule). */
export function buildEgressPolicy(pacerOrigin?: string): ReadonlyMap<string, EgressHostRule> {
  const map = new Map<string, EgressHostRule>();
  for (const rule of STATIC_EGRESS_RULES) map.set(rule.host, rule);
  const pacerHost = parsePacerOrigin(pacerOrigin);
  if (pacerHost !== null) {
    if (map.has(pacerHost))
      throw new Error("egress: the Pacer origin collides with an allow-listed host");
    map.set(pacerHost, {
      host: pacerHost,
      source: "pacer",
      methods: ["POST"],
      key: { header: "authorization", scheme: "bearer", secret: "PACER_TOKEN", mode: "always" },
      // Exactly the ops the pipeline Pacer client calls (pacerClient.ts
      // `call(resource, "reserve" | "commit" | "cancel", …)`). Keep cancel:
      // without it an unused reservation stays until it expires.
      exactPaths: ["/api/pacer/reserve", "/api/pacer/commit", "/api/pacer/cancel"],
      pacerControl: true,
    });
  }
  return map;
}

/** Hosts to register with `interceptOutboundHttps` / `interceptOutboundHttp`
 * (each with `props.registeredHost`), before the catch-all deny. #884: an
 * `optIn` host only when the run asks for it. */
export function egressInterceptHosts(
  policy: ReadonlyMap<string, EgressHostRule>,
  opts: { gate?: boolean } = {},
): string[] {
  return [...policy.values()]
    .filter((r) => r.optIn === undefined || (r.optIn === "gate" && opts.gate === true))
    .map((r) => r.host)
    .sort();
}
