/**
 * #1161 (design 54 §3.12): reference lists of highly cited papers, fetched
 * from Semantic Scholar at night and kept in the private R2 bucket, so a new
 * theme's build can read them instead of waiting out S2's 429s.
 *
 * One object per paper (`s2RefFill.ts` writes them, the pipeline Worker
 * serves them to a run's Container). A stored answer stands in for the live
 * one only when it is provably the answer the live code would have got for
 * the same S2 response: the same request (fields, page sizes), the same paper
 * and the same id answering. Anything else — absent, old, damaged, another
 * paper — is a miss and the build asks S2 as before.
 *
 * Abstracts are never stored (#560); `S2CitationSource.referenceList`, whose
 * callers read abstracts, therefore never uses the store.
 */
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  graphIdOf,
  lookupIdsOf,
  type RawRef,
  S2_REFERENCES_REQUEST,
  S2_REFERENCES_TTL_DAYS,
} from "./s2Citations.js";

export const S2_STORE_SCHEMA = "s2-ref-store-v1";
/** `on` = the build reads the store (default off; only inside a pipeline
 * Container, where {@link S2_STORE_URL} resolves). */
export const S2_STORE_ENV = "PAPERPILOT_S2_STORE";
/** The run-result host of the Container (apps/api `PIPELINE_RESULT_HOST`,
 * `S2_STORE_READ_PATH`; pinned equal by a test). */
export const S2_STORE_URL = "http://run-result.paperpilot.internal/v1/s2-ref/";
export const S2_STORE_SHA_HEADER = "x-paperpilot-sha256";
/** Caps of one object: compressed (also the Worker's) and unpacked. */
export const S2_STORE_MAX_BYTES = 1024 * 1024;
export const S2_STORE_MAX_JSON_BYTES = 16 * 1024 * 1024;
const READ_TIMEOUT_MS = 2_000;
/** Failed reads in a row before the run stops asking the store. */
const MAX_FAILURES_IN_A_ROW = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

type PaperLike = Record<string, unknown>;

/** How S2 answered one paper (what `fetchCiting` went through). */
export interface S2FetchTrace {
  /** Lookup ids S2 answered 404 / 400 for, in the order asked. */
  missing: string[];
  /** The title whose exact match gave the paper; null = an id answered. */
  title: string | null;
  /** A later page was refused: the list may be cut. */
  partial: boolean;
}

export interface S2StoreRecord {
  schema: typeof S2_STORE_SCHEMA;
  /** OpenAlex work id, `W…` (also the object's name). */
  paper: string;
  /** {@link S2_REFERENCES_REQUEST} at fetch time. */
  request: string;
  fetched_at: string;
  /** The id that answered; null = S2 has no list for the paper. */
  s2: string | null;
  missing: string[];
  title: string | null;
  /** References in the list, and how many had an abstract (removed). */
  n: number;
  abstracts_removed: number;
  refs: RawRef[];
}

export interface StoredAnswer {
  s2: string;
  refs: RawRef[];
  fetchedAt: string;
}

/** What {@link S2CitationSource} asks before S2. Never throws. */
export interface S2RefStore {
  answer(citing: PaperLike): Promise<StoredAnswer | null>;
}

/** `W…` of an `openalex:W…` graph id, else null (not in the store). */
export function storeKeyOf(citing: PaperLike): string | null {
  return /^openalex:(W[1-9][0-9]{0,14})$/.exec(graphIdOf(citing) ?? "")?.[1] ?? null;
}

/** The record of one fetched list (null = S2 has none), or null when it must
 * not be stored (a possibly cut list). */
export function buildStoreRecord(
  paper: string,
  got: { s2: string; refs: readonly RawRef[] } | null,
  trace: S2FetchTrace,
  fetchedAt: string,
): S2StoreRecord | null {
  if (trace.partial) return null;
  let removed = 0;
  const refs = (got?.refs ?? []).map((r): RawRef => {
    const cited = r.citedPaper;
    if (!cited || typeof cited !== "object" || !("abstract" in cited)) return r;
    const { abstract, ...rest } = cited as Record<string, unknown>;
    if (abstract) removed += 1;
    return { ...r, citedPaper: rest as RawRef["citedPaper"] };
  });
  return {
    schema: S2_STORE_SCHEMA,
    paper,
    request: S2_REFERENCES_REQUEST,
    fetched_at: fetchedAt,
    s2: got?.s2 ?? null,
    missing: [...trace.missing],
    title: trace.title,
    n: refs.length,
    abstracts_removed: removed,
    refs,
  };
}

export function encodeStoreRecord(r: S2StoreRecord): Buffer {
  return gzipSync(Buffer.from(JSON.stringify(r), "utf8"));
}

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

/** Reads and checks one object; null = damaged or not this paper's record. */
export function decodeStoreRecord(bytes: Uint8Array, paper: string): S2StoreRecord | null {
  let v: Record<string, unknown>;
  try {
    const text = gunzipSync(bytes, { maxOutputLength: S2_STORE_MAX_JSON_BYTES }).toString("utf8");
    v = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  if (v.schema !== S2_STORE_SCHEMA || v.paper !== paper) return null;
  if (typeof v.request !== "string" || typeof v.fetched_at !== "string") return null;
  if (v.s2 !== null && (typeof v.s2 !== "string" || v.s2 === "")) return null;
  if (v.title !== null && typeof v.title !== "string") return null;
  if (!isStrings(v.missing) || !Array.isArray(v.refs) || v.refs.length !== v.n) return null;
  if (!v.refs.every((r) => r !== null && typeof r === "object" && !Array.isArray(r))) return null;
  return v as unknown as S2StoreRecord;
}

/** Same age rule as the run cache (`S2_REFERENCES_TTL_DAYS`); a date in the
 * future is refused (1 h of clock difference allowed). */
export function storeRecordFresh(r: Pick<S2StoreRecord, "fetched_at">, nowMs: number): boolean {
  const age = nowMs - Date.parse(r.fetched_at);
  return age >= -3_600_000 && age < S2_REFERENCES_TTL_DAYS * DAY_MS;
}

/**
 * The requests S2 would have been sent for `citing`, or null when the record
 * does not prove the live answer. The live code asks the paper's ids in order
 * and takes the first S2 knows, then an exact title match; so every id before
 * the answering one must be recorded as unknown to S2.
 */
export function matchStoreRecord(r: S2StoreRecord, citing: PaperLike): { requests: number } | null {
  if (r.s2 === null || r.request !== S2_REFERENCES_REQUEST) return null;
  const pages = Math.max(1, Math.ceil(r.n / 1000));
  const missing = new Set(r.missing);
  let asked = 0;
  for (const id of lookupIdsOf(citing)) {
    if (missing.has(id)) {
      asked += 1;
      continue;
    }
    return r.title === null && id === r.s2 ? { requests: asked + pages } : null;
  }
  const title = typeof citing.title === "string" ? citing.title.trim() : "";
  return r.title !== null && title === r.title ? { requests: asked + 1 + pages } : null;
}

export interface S2StoreStats {
  hits: number;
  /** Absent, too old, or not provably the live answer. */
  misses: number;
  /** Unreachable or damaged. */
  failed: number;
  /** S2 requests the hits stood in for (without their retries). */
  savedRequests: number;
  ms: number;
}

/** The store over HTTP: one bounded GET per paper, no retry. */
export class HttpS2RefStore implements S2RefStore {
  readonly stats: S2StoreStats = { hits: 0, misses: 0, failed: 0, savedRequests: 0, ms: 0 };
  private readonly used: string[] = [];
  private failuresInARow = 0;

  constructor(
    private readonly deps: {
      fetchImpl?: typeof fetch;
      now?: () => Date;
      url?: string;
      timeoutMs?: number;
      logger?: { warn: (msg: string) => void };
    } = {},
  ) {}

  async answer(citing: PaperLike): Promise<StoredAnswer | null> {
    const key = storeKeyOf(citing);
    if (key === null || this.failuresInARow >= MAX_FAILURES_IN_A_ROW) {
      this.stats.misses += 1;
      return null;
    }
    const t0 = performance.now();
    let record: S2StoreRecord | null;
    try {
      record = await this.read(key);
      this.failuresInARow = 0;
    } catch (exc) {
      this.stats.failed += 1;
      this.failuresInARow += 1;
      if (this.failuresInARow === MAX_FAILURES_IN_A_ROW) {
        const why = exc instanceof Error ? exc.message : String(exc);
        this.deps.logger?.warn(`s2 store: not used for the rest of this run (${why})`);
      }
      return null;
    } finally {
      this.stats.ms += performance.now() - t0;
    }
    const nowMs = (this.deps.now?.() ?? new Date()).getTime();
    const match =
      record !== null && storeRecordFresh(record, nowMs) ? matchStoreRecord(record, citing) : null;
    if (record === null || record.s2 === null || match === null) {
      this.stats.misses += 1;
      return null;
    }
    this.stats.hits += 1;
    this.stats.savedRequests += match.requests;
    this.used.push(`${key}@${record.fetched_at}`);
    return { s2: record.s2, refs: record.refs, fetchedAt: record.fetched_at };
  }

  /** null = not in the store. @throws when unreachable or damaged. */
  private async read(key: string): Promise<S2StoreRecord | null> {
    const res = await (this.deps.fetchImpl ?? fetch)(`${this.deps.url ?? S2_STORE_URL}${key}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(this.deps.timeoutMs ?? READ_TIMEOUT_MS),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      if (res.status === 404) return null;
      throw new Error(`status ${res.status}`);
    }
    const bytes = await readBounded(res, S2_STORE_MAX_BYTES);
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== res.headers.get(S2_STORE_SHA_HEADER)) throw new Error("sha256 mismatch");
    const record = decodeStoreRecord(bytes, key);
    if (record === null) throw new Error("damaged record");
    return record;
  }

  /** Two log lines: the counts, and which answers came from the store with
   * the time each was fetched from S2. */
  lines(): string[] {
    const s = this.stats;
    const counts =
      `s2 store: hits=${s.hits} misses=${s.misses} failed=${s.failed} ` +
      `saved_requests=${s.savedRequests} ms=${Math.round(s.ms)}`;
    return this.used.length === 0 ? [counts] : [counts, `s2 store used: ${this.used.join(" ")}`];
  }
}

async function readBounded(res: Response, max: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  for (;;) {
    const next = await reader?.read();
    if (next === undefined || next.done) return Buffer.concat(chunks);
    total += next.value.byteLength;
    if (total > max) {
      await reader?.cancel();
      throw new Error("object too large");
    }
    chunks.push(next.value);
  }
}

/** The store for this run, or null (off: the default). */
export function s2RefStoreEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env[S2_STORE_ENV] ?? "").trim().toLowerCase() === "on";
}
