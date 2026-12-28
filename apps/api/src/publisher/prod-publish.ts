/**
 * #1058 (design 57 §19.7.5, stage 4, D-57-40): the prod publish job. A
 * request's verify run (V) passed and left its release in the private shadow
 * bucket; one call takes it to the prod channel:
 *
 *   enqueue_container (prod publish, the request's id)   DO: request + timing
 *   claim                                               lease, epoch, cursor, pointer base
 *   App token, `contents: write`                        (nowMs taken HERE, #952 note 4)
 *     ref_observed on develop for unresolved commits    (S6, a crash's forward path)
 *     proveVerifyProvenance                             V's DO-written records + T (#1054)
 *     T descends from the prod cursor                   (else nothing is written)
 *     proveProdFreshness                                (D-57-23)
 *     T's served blobs → the changed files only         (mode compared too)
 *     commitVersionWith(ProdCommitClient, no re-apply)  register (proofs) → X on [T] →
 *                                                       ledger → objects + manifest to the
 *                                                       PROD bucket → prepare_commit (the
 *                                                       30 minutes again) → develop → ref_updated
 *   flip (CAS on the claim's epoch) → done
 *
 * The state machine is the shadow jobs' own: the DO ops, `commitVersionWith`
 * (shadow-commit.ts, shared with the theme-build shadow) and the helpers of
 * shadow-build.ts (`changedFiles`, `servedBlobsAt`, `isAncestorOn`). Only
 * the prod parts are new: the proofs, the prod bucket, the develop client.
 *
 * Trust (D-57-31): A's word is never read; V's verdict and aggregates are
 * the image's code's, and the proof shows, from DO-written records only,
 * that the release is V's for A's content-named candidate (prod-provenance.ts).
 * The DO re-checks the proof at register, prepare_commit (with the request's
 * 30 minutes), flip and the out-of-lease repair.
 *
 * CLOSED. `deps.channels` is a test-only injection: the default is the DO's
 * `STAGE3_CHANNELS` (shadow only), so with production code the job answers
 * `prod_channel_closed` before any DO, R2 or GitHub call. Nothing in src
 * calls this function (no route, queue handler, alarm, repair or rollback),
 * the DO itself refuses every prod op (STAGE3_CHANNELS), and the develop
 * client throws unless given the prod channel (prod-commit.ts). The tests
 * pin all three (prodClosed1054.test.ts, prodPublish1058.test.ts).
 *
 * Every refusal after the enqueue ends the item `failed` through the DO, which
 * fails the request and raises one `job_failed` alert naming the code
 * (`prod_publish:<code>`); a second call for the same request answers
 * `request_already_failed` without another alert. A "did nothing" outcome
 * is never `ok: true`: only a flip is.
 */

import { servedThemeSlug } from "@paperpilot/core/served-paths";
import { type PublisherBackend, STAGE3_CHANNELS } from "../durable/publisher-object.js";
import { AppConfigError, type PublisherAppConfig, withPublisherJobToken } from "./app-config.js";
import { AllowListError } from "./commit-client.js";
import { type FetchLike, GitHubApiError, TokenScopeError } from "./github-app.js";
import { RELEASE_OBJECT_PREFIX } from "./manifest-check.js";
import { ProdClosedError, ProdCommitClient, ProdRefGuardError } from "./prod-commit.js";
import { ProdFreshnessRefusal, proveProdFreshness } from "./prod-freshness.js";
import {
  ProvenanceRefusal,
  type ProvenanceResult,
  parseProvenanceInput,
  proveVerifyProvenance,
} from "./prod-provenance.js";
import { type Channel, CONTAINER_RUN_REQUEST_PREFIX, REQUEST_ID_RE } from "./rules.js";
import {
  changedFiles,
  isAncestorOn,
  type ReleaseBucket,
  type ReleaseFile,
  ShadowBuildRefusal,
  servedBlobsAt,
} from "./shadow-build.js";
import {
  commitVersionWith,
  observeUnresolvedOn,
  type ShadowCommitRequest,
} from "./shadow-commit.js";

const SHA1_RE = /^[0-9a-f]{40}$/;
const VERSION_ID_RE = /^v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;

/**
 * V's records the pipeline DO writes last (the run manifest through
 * `ctx.waitUntil` after the summary): a job that came a little early hands
 * the item back (`retry`, 3 attempts) instead of failing the request.
 */
export const PROVENANCE_RETRY_CODES: ReadonlySet<string> = new Set([
  "manifest_missing",
  "verify_run_manifest_missing",
  "verdict_missing",
]);

/** DO answers after which the item is handed back rather than failed. */
const REGISTER_DEFER_CODES: ReadonlySet<string> = new Set(["prod_version_in_flight"]);

export interface ProdPublishInput {
  /** The request this publish answers (the prod queue item's request id). */
  request_id: string;
  /** The theme the request asked for (the DO compares V's theme with it). */
  request_slug: string;
  /** V's slot, run id and release key (`/status` → `release.key`). */
  slot: string;
  run_id: string;
  manifest_key: string;
}

export class ProdPublishRefusal extends Error {
  constructor(
    readonly code: string,
    readonly detail: string = "",
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "ProdPublishRefusal";
  }
}

/** Exact keys; a request id of a pipeline run's shape (`shadow-run-…`) is refused. */
export function parseProdPublishInput(raw: unknown): ProdPublishInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ProdPublishRefusal("invalid_body");
  const r = raw as Record<string, unknown>;
  if (Object.keys(r).sort().join(",") !== "manifest_key,request_id,request_slug,run_id,slot")
    throw new ProdPublishRefusal("invalid_body");
  if (
    typeof r.request_id !== "string" ||
    !REQUEST_ID_RE.test(r.request_id) ||
    r.request_id.startsWith(CONTAINER_RUN_REQUEST_PREFIX)
  )
    throw new ProdPublishRefusal("bad_request_id");
  const p = parseProvenanceInput({
    slot: r.slot,
    run_id: r.run_id,
    manifest_key: r.manifest_key,
    request_slug: r.request_slug,
  });
  return { request_id: r.request_id, ...p };
}

export interface ProdPublishDeps {
  publisher: PublisherBackend;
  /** The private shadow bucket: V's DO-written records and the objects (read only). */
  bucket: ReleaseBucket;
  /** The prod channel's own private bucket (#963 4): objects + the version's manifest, create-only. */
  prodBucket: ReleaseBucket;
  config: PublisherAppConfig;
  fetch: FetchLike;
  now: () => number;
  /**
   * TEST ONLY. The channels the job may write (default: the DO's
   * STAGE3_CHANNELS = shadow, i.e. closed). Never read from the env, a secret
   * or a request; opening prod changes the default in a reviewed PR.
   */
  channels?: readonly Channel[];
  newVersionId?: () => string;
  log?: (message: string) => void;
  /** Tests: called between the commit steps (a crash or a moved clock in between). */
  between?: ShadowCommitRequest["between"];
}

export type ProdPublishOutcome = (
  | {
      ok: true;
      state: "flipped";
      version_id: string;
      commit_sha: string;
      changed: string[];
      themes: string[];
      verify_run: string;
    }
  | {
      ok: false;
      /** input / closed / enqueue / claim: nothing of this request was run; job: the item's end. */
      stage: "input" | "closed" | "enqueue" | "claim" | "job";
      error: string;
      detail?: string;
      /** The queue item's end (`retry` / `failed` / `deferred`), when one was claimed. */
      item_outcome?: string;
      version_id?: string;
    }
) & { request_id: string | null };

type Unnamed<T> = T extends unknown ? Omit<T, "request_id"> : never;
type JobOutcome = Unnamed<ProdPublishOutcome>;

interface DoAnswer {
  status: number;
  body: Record<string, unknown>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function call(publisher: PublisherBackend, op: string, body: unknown): Promise<DoAnswer> {
  const res = await publisher(op as never, body);
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: isRecord(parsed) ? parsed : {} };
}

const errorOf = (a: DoAnswer) =>
  typeof a.body.error === "string" ? a.body.error : `http_${a.status}`;

function stamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

const isoSecond = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function defaultVersionId(now: () => number): () => string {
  return () => {
    const r = new Uint8Array(3);
    crypto.getRandomValues(r);
    return `v-${stamp(now())}-${[...r].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  };
}

/** A short, secret-free code of a thrown error. */
function codeOf(err: unknown): { code: string; retryable: boolean; detail: string } {
  if (
    err instanceof ProdPublishRefusal ||
    err instanceof ProvenanceRefusal ||
    err instanceof ShadowBuildRefusal
  )
    return { code: err.code, retryable: false, detail: err.detail };
  if (err instanceof ProdFreshnessRefusal)
    return { code: err.code, retryable: false, detail: err.detail ?? "" };
  if (err instanceof GitHubApiError)
    return { code: `github_${err.status}`, retryable: err.retryable, detail: "" };
  if (err instanceof TokenScopeError) return { code: "token_scope", retryable: false, detail: "" };
  if (err instanceof AppConfigError) return { code: err.code, retryable: false, detail: "" };
  if (err instanceof ProdClosedError)
    return { code: "prod_channel_closed", retryable: false, detail: "" };
  if (err instanceof ProdRefGuardError) return { code: "ref_guard", retryable: false, detail: "" };
  if (err instanceof AllowListError) return { code: "allow_list", retryable: false, detail: "" };
  return { code: "unexpected", retryable: false, detail: "" };
}

interface ClaimedItem {
  item_id: string;
  kind: string;
  channel?: string;
  request_id: string | null;
  payload: Record<string, unknown>;
  container?: boolean;
}

/**
 * One prod publish for one request. See the module comment for the steps;
 * design 57 §19.7.5 has the state / crash table.
 */
export async function runProdPublish(
  deps: ProdPublishDeps,
  rawInput: unknown,
): Promise<ProdPublishOutcome> {
  const log = deps.log ?? (() => {});
  let input: ProdPublishInput;
  try {
    input = parseProdPublishInput(rawInput);
  } catch (err) {
    return { ok: false, stage: "input", error: codeOf(err).code, request_id: null };
  }
  const named = (o: JobOutcome): ProdPublishOutcome => ({ ...o, request_id: input.request_id });
  const channels = deps.channels ?? STAGE3_CHANNELS;
  if (!channels.includes("prod")) {
    // Closed (today's state): no DO, R2 or GitHub call. Nothing to tell: no
    // request was recorded and nothing changed.
    log(`publisher prod-publish: ${input.request_id} refused, the prod channel is closed`);
    return named({ ok: false, stage: "closed", error: "prod_channel_closed" });
  }
  const { publisher } = deps;
  // #986 1: a Container job's item is marked by the op itself. The payload
  // holds the request's theme; `event_time` is when the job recorded the
  // request (the gate's event time is V's, inside the proof).
  const enq = await call(publisher, "enqueue_container", {
    kind: "publish",
    channel: "prod",
    request_id: input.request_id,
    payload: { slug: input.request_slug, event_time: isoSecond(deps.now()) },
  });
  if (enq.status !== 200) return named({ ok: false, stage: "enqueue", error: errorOf(enq) });
  // §4.2: a request id is used once. Both answers write nothing and raise no
  // second alert (the first end already told).
  if (enq.body.merged === true && enq.body.status === "failed")
    return named({ ok: false, stage: "enqueue", error: "request_already_failed" });
  if (enq.body.merged === true && enq.body.status === "published")
    return named({ ok: false, stage: "enqueue", error: "already_published" });
  const claimed = await call(publisher, "claim", {});
  if (claimed.status !== 200) return named({ ok: false, stage: "claim", error: errorOf(claimed) });
  if (!isRecord(claimed.body.item)) {
    // `busy`: another job holds the lease (a second start of this request lands here).
    return named({
      ok: false,
      stage: "claim",
      error: typeof claimed.body.reason === "string" ? claimed.body.reason : "no_item",
    });
  }
  const item = claimed.body.item as unknown as ClaimedItem;
  const lease = claimed.body.lease_id as string;
  if (
    item.channel !== "prod" ||
    item.kind !== "publish" ||
    item.container !== true ||
    item.request_id !== input.request_id
  ) {
    // FIFO handed out another item: give it back untouched (its own job runs it).
    const d = await call(publisher, "defer", {
      lease_id: lease,
      reason: "prod_publish_other_item",
    });
    return named({
      ok: false,
      stage: "claim",
      error: "claimed_other_item",
      detail: item.item_id,
      item_outcome: `defer_${d.status}`,
    });
  }
  return named(
    await runClaimed(deps, channels, input, {
      item,
      lease,
      epoch: claimed.body.epoch as number,
      pointerVersionId:
        typeof claimed.body.pointer_version_id === "string"
          ? claimed.body.pointer_version_id
          : null,
      pointerBase:
        typeof claimed.body.pointer_base_tip === "string" ? claimed.body.pointer_base_tip : null,
      cursor: typeof claimed.body.cursor === "string" ? claimed.body.cursor : null,
      holds: Array.isArray(claimed.body.holds)
        ? (claimed.body.holds as Array<{ slug?: unknown }>).map((h) => String(h.slug))
        : [],
      unresolved: Array.isArray(claimed.body.unresolved_commits)
        ? (claimed.body.unresolved_commits as string[])
        : [],
    }),
  );
}

async function runClaimed(
  deps: ProdPublishDeps,
  channels: readonly Channel[],
  input: ProdPublishInput,
  job: {
    item: ClaimedItem;
    lease: string;
    epoch: number;
    pointerVersionId: string | null;
    pointerBase: string | null;
    cursor: string | null;
    holds: string[];
    unresolved: string[];
  },
): Promise<JobOutcome> {
  const { publisher } = deps;
  const log = deps.log ?? (() => {});
  const slug = input.request_slug;
  /** The item's end. `failed` fails the request with one `job_failed` alert naming the code. */
  const end = async (
    outcome: "retry" | "failed",
    error: string,
    detail = "",
  ): Promise<JobOutcome> => {
    const d = await call(publisher, "done", {
      lease_id: job.lease,
      outcome,
      ...(outcome === "failed"
        ? { failure: { slug, gate: `prod_publish:${error}`, ...(detail ? { detail } : {}) } }
        : {}),
    });
    log(`publisher prod-publish: ${job.item.item_id} ${outcome} (${error})`);
    return {
      ok: false,
      stage: "job",
      error,
      ...(detail ? { detail } : {}),
      item_outcome: d.status === 200 ? outcome : `${outcome}_${errorOf(d)}`,
    };
  };
  const defer = async (error: string, detail = ""): Promise<JobOutcome> => {
    const d = await call(publisher, "defer", { lease_id: job.lease, reason: error });
    return {
      ok: false,
      stage: "job",
      error,
      ...(detail ? { detail } : {}),
      item_outcome: d.status === 200 ? "deferred" : `deferred_${errorOf(d)}`,
    };
  };
  if (job.item.payload.slug !== slug) return end("failed", "request_slug_mismatch");
  // A rollback hold: prepare_commit would refuse; no GitHub objects meanwhile.
  if (job.holds.includes("*")) return defer("rollback_hold");
  const newVersionId = deps.newVersionId ?? defaultVersionId(deps.now);
  try {
    return await withPublisherJobToken(
      deps.config,
      "prod_publish",
      { fetch: deps.fetch, nowMs: deps.now() },
      async (token): Promise<JobOutcome> => {
        const client = new ProdCommitClient(deps.fetch, token, deps.config.repo, channels);
        // S6: a commit of an earlier attempt whose ref outcome is unknown is
        // looked up on develop first (on it: committed, and the repair flips it).
        if (job.unresolved.length > 0)
          await observeUnresolvedOn(publisher, client, job.lease, job.unresolved, "prod");
        let proved: ProvenanceResult;
        try {
          proved = await proveVerifyProvenance(
            { bucket: deps.bucket, github: client, now: deps.now },
            {
              slot: input.slot,
              run_id: input.run_id,
              manifest_key: input.manifest_key,
              request_slug: slug,
            },
          );
        } catch (err) {
          if (err instanceof ProvenanceRefusal && PROVENANCE_RETRY_CODES.has(err.code))
            return end("retry", err.code, err.detail);
          throw err;
        }
        const T = proved.base_tip;
        // D-57-20 on prod: the cursor never moves back (nothing written yet).
        if (job.cursor !== null && !(await isAncestorOn(client, job.cursor, T)))
          throw new ProdPublishRefusal("cursor_regress", job.cursor);
        const freshness = await proveProdFreshness(client, {
          pointerBase: job.pointerBase,
          tip: T,
        });
        const files: Record<string, ReleaseFile> = {};
        for (const [path, f] of Object.entries(proved.release.files)) {
          if (f.content_type === null)
            throw new ProdPublishRefusal(
              "manifest_invalid",
              `content_type of ${path.slice(0, 200)}`,
            );
          files[path] = { ...f, content_type: f.content_type };
        }
        // Mode and blob id against T (shadow-build's rule; the objects are re-hashed).
        const changes = await changedFiles(deps.bucket, { files }, await servedBlobsAt(client, T));
        const themes = [
          ...new Set(changes.map((c) => servedThemeSlug(c.path)).filter((s) => s !== null)),
        ].sort() as string[];
        if (themes.length !== 1 || themes[0] !== slug)
          throw new ProdPublishRefusal("verify_theme_mismatch", themes.join(","));
        if (job.holds.includes(slug)) throw new ProdPublishRefusal("theme_held", slug);
        const out = await commitVersionWith(
          publisher,
          client,
          {
            lease_id: job.lease,
            kind: "publish",
            base_tip: T,
            label: slug,
            changes,
            themes,
            gate: proved.gate,
            cursor_from: job.cursor,
            // D-57-32: V's aggregates are counted verified only WITH the proof below.
            aggregates_unverified: proved.aggregates_unverified,
            proofs: { prod_freshness: freshness, verify_provenance: proved.provenance },
            newVersionId,
            ...(deps.between ? { between: deps.between } : {}),
            writeManifest: (vid, dataCommit) =>
              writeProdManifest(deps, proved, {
                versionId: vid,
                dataCommit,
                epoch: job.epoch,
                parent: job.pointerVersionId,
                queueItemId: job.item.item_id,
                requestId: input.request_id,
              }),
          },
          { reapplyMax: 0 },
        );
        if (!out.ok) {
          if (REGISTER_DEFER_CODES.has(out.reason)) return defer(out.reason, out.version_id ?? "");
          return end(out.retryable ? "retry" : "failed", out.reason);
        }
        const f = await call(publisher, "flip", {
          lease_id: job.lease,
          version_id: out.version_id,
          expected_epoch: job.epoch,
        });
        if (f.status !== 200) {
          // X is on develop and committed: the item goes back; the next attempt
          // meets `prod_version_in_flight` and the repair alarm flips or supersedes X.
          return end("retry", `flip_${errorOf(f)}`);
        }
        const d = await call(publisher, "done", { lease_id: job.lease, outcome: "done" });
        if (d.status !== 200)
          return {
            ok: false,
            stage: "job",
            error: `done_${errorOf(d)}`,
            version_id: out.version_id,
          };
        return {
          ok: true,
          state: "flipped",
          version_id: out.version_id,
          commit_sha: out.commit_sha,
          changed: changes.map((c) => c.path),
          themes,
          verify_run: proved.provenance.verify.run,
        };
      },
    );
  } catch (err) {
    const c = codeOf(err);
    return end(c.retryable ? "retry" : "failed", c.code, c.detail);
  }
}

/**
 * §5.1 step 9 on prod: every object of V's release copied from the shadow
 * bucket into the prod bucket (re-hashed; create-only, content-addressed, so
 * a copy left by a crashed attempt is reused as it is), then the version's
 * manifest — V's, with the prod version's fields, `int8_kernel` = A's class
 * from the proof, and without V's `verify` marker (the proof lives on the
 * DO's row; a manifest with the marker is never registered) — written
 * create-only and read back byte for byte.
 */
async function writeProdManifest(
  deps: Pick<ProdPublishDeps, "bucket" | "prodBucket" | "now">,
  proved: ProvenanceResult,
  v: {
    versionId: string;
    dataCommit: string;
    epoch: number;
    parent: string | null;
    queueItemId: string;
    requestId: string;
  },
): Promise<string> {
  if (!VERSION_ID_RE.test(v.versionId) || !SHA1_RE.test(v.dataCommit))
    throw new TypeError("bad version id or commit");
  const bySha = new Map<string, { size: number; content_type: string }>();
  for (const f of Object.values(proved.release.files))
    bySha.set(f.sha256, {
      size: f.size,
      content_type: f.content_type ?? "application/octet-stream",
    });
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (const [sha, f] of [...bySha].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const key = `${RELEASE_OBJECT_PREFIX}${sha}`;
    if ((await deps.prodBucket.head(key)) !== null) continue;
    const o = await deps.bucket.get(key);
    if (o === null) throw new ShadowBuildRefusal("object_missing", sha);
    const bytes = new Uint8Array(await o.arrayBuffer());
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      throw new ShadowBuildRefusal("object_not_utf8", sha);
    }
    const again = new TextEncoder().encode(text);
    if (again.byteLength !== f.size || (await sha256Hex(again)) !== sha)
      throw new ShadowBuildRefusal("object_mismatch", sha);
    await deps.prodBucket.put(key, text, {
      httpMetadata: { contentType: f.content_type },
      onlyIf: new Headers({ "if-none-match": "*" }),
    });
  }
  const created = deps.now();
  const { verify: _marker, ...base } = proved.release.manifest;
  const manifest = {
    ...base,
    channel: "prod",
    version_id: v.versionId,
    parent_version_id: v.parent,
    queue_item_id: v.queueItemId,
    request_id: v.requestId,
    data_commit: v.dataCommit,
    publisher_commit: v.dataCommit,
    build_epoch: v.epoch,
    created_at: new Date(created).toISOString(),
    int8_kernel: proved.provenance.int8_kernel,
  };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  const key = `releases/prod/${stamp(created)}-${v.versionId}.json`;
  const written = await deps.prodBucket.put(key, text, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { version_id: v.versionId, data_commit: v.dataCommit },
    onlyIf: new Headers({ "if-none-match": "*" }),
  });
  if (written === null) throw new Error("manifest key already exists");
  const back = await deps.prodBucket.get(key);
  if (back === null || (await back.text()) !== text) throw new Error("manifest read-back differs");
  return key;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
