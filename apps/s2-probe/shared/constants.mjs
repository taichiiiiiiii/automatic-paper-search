// Shared by the Worker (arm C) and the GitHub arm (arm G) so both send the
// same request shape (url, method, User-Agent, accept, x-api-key); the sending
// host, TLS/HTTP stack and any extra headers added by the runtime may differ. Throwaway: design 56 stage 0 (#724).
import targets from "./targets.json" with { type: "json" };

/** Same string as apps/pipeline/src/collect/runtime/fetch.ts DEFAULT_USER_AGENT. */
export const USER_AGENT =
  "PaperPilot-collector/1.0 (+https://github.com/taichiiiiiiii/automatic-paper-search)";

export const S2_INTERVAL_MS = 1250;
/** arXiv robots.txt Crawl-delay is 15 s; one extra second of margin. */
export const ARXIV_INTERVAL_MS = 16000;
export const OPENALEX_INTERVAL_MS = 1000;

export const S2_FIELDS = "contexts,intents,isInfluential,externalIds,title,year";
export const S2_REFERENCES_LIMIT = 100;
export const S2_REQUEST_COUNT = 96;
/** arXiv HTML pages are expensive for arXiv: a handful only. */
export const ARXIV_REQUEST_COUNT = 6;
export const OPENALEX_REQUEST_COUNT = 36;

export const ARXIV_IDS = targets.arxiv_ids;

export function s2Url(arxivId) {
  return `https://api.semanticscholar.org/graph/v1/paper/arXiv:${arxivId}/references?fields=${S2_FIELDS}&limit=${S2_REFERENCES_LIMIT}`;
}
export function arxivHtmlUrl(arxivId) {
  return `https://arxiv.org/html/${arxivId}`;
}
/** Singleton lookup (0 credits, see openalexGate.ts OPENALEX_CREDIT_COST). */
export function openalexUrl(arxivId) {
  return `https://api.openalex.org/works/https://doi.org/10.48550/arxiv.${arxivId}?select=id,cited_by_count`;
}

/**
 * The request plan of one probe kind. `apiKey` is only ever put into a
 * header, never into the plan's url.
 * @param {"s2"|"arxiv"|"openalex"} kind
 * @param {{s2ApiKey?: string, openalexApiKey?: string}} keys
 */
export function buildPlan(kind, keys = {}) {
  const common = { "User-Agent": USER_AGENT };
  const json = { ...common, accept: "application/json" };
  if (kind === "s2") {
    const headers = { ...json, ...(keys.s2ApiKey ? { "x-api-key": keys.s2ApiKey } : {}) };
    return {
      kind,
      intervalMs: S2_INTERVAL_MS,
      requests: ARXIV_IDS.slice(0, S2_REQUEST_COUNT).map((id) => ({ id, url: s2Url(id), headers })),
    };
  }
  if (kind === "arxiv") {
    return {
      kind,
      intervalMs: ARXIV_INTERVAL_MS,
      requests: ARXIV_IDS.slice(0, ARXIV_REQUEST_COUNT).map((id) => ({
        id,
        url: arxivHtmlUrl(id),
        headers: common,
      })),
    };
  }
  if (kind === "openalex") {
    // Same auth as openalexGate.authorize: `Authorization: Bearer <key>`.
    const headers = {
      ...common,
      ...(keys.openalexApiKey ? { Authorization: `Bearer ${keys.openalexApiKey}` } : {}),
    };
    return {
      kind,
      intervalMs: OPENALEX_INTERVAL_MS,
      requests: ARXIV_IDS.slice(0, OPENALEX_REQUEST_COUNT).map((id) => ({
        id,
        url: openalexUrl(id),
        headers,
      })),
    };
  }
  throw new Error(`unknown kind: ${kind}`);
}

/** Response headers worth recording (no body is ever read). */
export function pickHeaders(headers) {
  const out = {};
  for (const [k, v] of headers.entries()) {
    const key = k.toLowerCase();
    if (key === "retry-after" || key === "cf-ray" || key.startsWith("x-ratelimit")) out[key] = v;
  }
  return out;
}
