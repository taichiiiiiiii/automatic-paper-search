/**
 * #1058 (design 57 §19.7.5, stage 4): the prod publish job. A
 * request's verify run (V) passed and left its release in the private shadow
 * bucket; one call takes it to the prod channel:
 *
 *   enqueue_container (prod publish, the request's id)   DO: request + timing
 *   claim_request (this request's item only, #1065)     lease, epoch, cursor, pointer base
 *   App token, `contents: write`                        (nowMs taken HERE, #952 note 4)
 *     ref_observed on develop for unresolved commits    (S6, a crash's forward path)
 *     proveVerifyProvenance                             V's DO-written records + T (#1054)
 *     the theme is not at T                             (new themes only, D-57-41, #1073)
 *     T descends from the prod cursor                   (else nothing is written)
 *     proveProdFreshness                                (D-57-23)
 *     T's served blobs → the changed files only         (mode compared too)
 *     develop's tip is still T                          (#1151: else nothing is written)
 *     commitVersionWith(ProdCommitClient, no re-apply)  register (proofs) → X on [T] →
 *                                                       ledger → objects + manifest to the
 *                                                       PROD bucket → prepare_commit (the
 *                                                       30 minutes again) → the theme is not on
 *                                                       develop's tip (#1073) → develop → ref_updated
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
 * OPEN for the operator only (#1082, design 57 §19.8.11). The default
 * channels are `PROD_PUBLISH_CHANNELS`; `deps.channels` is a test-only
 * injection. The one caller in src is the operator route's `apply: true`
 * (#1073, prod-publish-call.ts), which passes no channels. The DO accepts prod
 * in this job's three channel-checked ops only (`enqueue_container` and
 * `claim_request` of a publish, `ref_observed` under its lease); the develop
 * client throws unless given the prod channel (prod-commit.ts). With prod
 * closed again the job answers `prod_channel_closed` before any DO, R2 or
 * GitHub call. Pinned in prodScope1082.test.ts and prodPublish1058.test.ts,
 * and CI runs the built Worker bundle (apps/api/test/bundle/prod-scope.mjs).
 *
 * Every refusal after the enqueue ends the item `failed` through the DO, which
 * fails the request and raises one `job_failed` alert naming the code
 * (`prod_publish:<code>`); a second call for the same request answers
 * `request_already_failed` without another alert. A "did nothing" outcome
 * is never `ok: true`: only a flip is.
 *
 * #1065 (the #1060 review): the job claims ITS request's item
 * (`claim_request`), never the FIFO head; a develop update whose answer was
 * lost leaves the version `committing` (the job defers; the next claim's
 * `ref_observed` settles it); `driveProdPublish` below re-runs the job after
 * a hand-back or a wait, until it ends or the request's time is over. Nothing
 * in src calls the driver (the operator route runs the job once per call;
 * prodScope1082.test.ts and the CI bundle check pin it).
 */

import { servedThemeSlug } from "@paperpilot/core/served-paths";
import { PROD_PUBLISH_CHANNELS, type PublisherBackend } from "../durable/publisher-object.js";
import { AppConfigError, type PublisherAppConfig, withPublisherJobToken } from "./app-config.js";
import { AllowListError, type GitHubReader } from "./commit-client.js";
import { type FetchLike, GitHubApiError, TokenScopeError } from "./github-app.js";
import { RELEASE_OBJECT_PREFIX } from "./manifest-check.js";
import { PROD_REF, ProdClosedError, ProdCommitClient, ProdRefGuardError } from "./prod-commit.js";
import { ProdFreshnessRefusal, proveProdFreshness } from "./prod-freshness.js";
import { lookForTheme, ThemeTreeRefusal } from "./prod-new-theme.js";
import {
  ProvenanceRefusal,
  type ProvenanceResult,
  parseProvenanceInput,
  proveVerifyProvenance,
} from "./prod-provenance.js";
import { inParallel, readObjectsOnce, together } from "./reads.js";
import {
  type Channel,
  CONTAINER_RUN_REQUEST_PREFIX,
  PROD_REQUEST_STRAND_MS,
  PUBLISHER_LIMITS,
  REQUEST_ID_RE,
} from "./rules.js";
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

/**
 * Commit outcomes after which the item waits (`defer`, not an attempt)
 * rather than failing: a version of this request is, or may be, on develop.
 * `prod_version_in_flight`: the DO knows it (the repair flips it).
 * `ref_update_unknown` (#1065): the develop update's answer was lost; the
 * version stays `committing` and the next claim's `ref_observed` settles it.
 */
const COMMIT_DEFER_CODES: ReadonlySet<string> = new Set([
  "prod_version_in_flight",
  "ref_update_unknown",
]);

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
   * TEST ONLY. The channels the job may write (default:
   * PROD_PUBLISH_CHANNELS). Never read from the env, a secret or a request;
   * closing prod again reverts the default in a PR.
   */
  channels?: readonly Channel[];
  newVersionId?: () => string;
  /** #1108: a visitor's request (rules.ts RequestRow.hand_over); never the operator route's. */
  handsOver?: true;
  /**
   * #1151: the develop commit the request's Containers were started on, as its
   * row has it. V's T has to be this one. The operator's route has no row.
   */
  builtOn?: string;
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
      /**
       * The queue item's end, when one was claimed: `retry` / `deferred` (send
       * the same request again), `failed`, or `published` (not by this run: the
       * request was published while it ran).
       */
      item_outcome?: string;
      version_id?: string;
      /**
       * #1067 (the #1068 review): the DO answered enqueue / claim with a 5xx,
       * so whether it recorded the call is not known: a later run asks again.
       */
      transient?: true;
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
export function codeOf(err: unknown): { code: string; retryable: boolean; detail: string } {
  if (
    err instanceof ProdPublishRefusal ||
    err instanceof ProvenanceRefusal ||
    err instanceof ThemeTreeRefusal ||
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

interface InFlight {
  version_id: string;
  state: "committing" | "committed";
  commit: string | null;
}

function parseInFlight(raw: unknown): InFlight | null {
  if (!isRecord(raw) || typeof raw.version_id !== "string") return null;
  if (raw.state !== "committing" && raw.state !== "committed") return null;
  const commit = typeof raw.commit === "string" && SHA1_RE.test(raw.commit) ? raw.commit : null;
  return { version_id: raw.version_id, state: raw.state, commit };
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
  const channels = deps.channels ?? PROD_PUBLISH_CHANNELS;
  if (!channels.includes("prod")) {
    // Closed again: no DO, R2 or GitHub call. Nothing to tell: no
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
    ...(deps.handsOver ? { hand_over: true } : {}),
  });
  const transient = (a: DoAnswer) => (a.status >= 500 ? { transient: true as const } : {});
  if (enq.status !== 200)
    return named({ ok: false, stage: "enqueue", error: errorOf(enq), ...transient(enq) });
  // §4.2: a request id is used once. Both answers write nothing and raise no
  // second alert (the first end already told).
  if (enq.body.merged === true && enq.body.status === "failed")
    return named({ ok: false, stage: "enqueue", error: "request_already_failed" });
  if (enq.body.merged === true && enq.body.status === "published")
    return named({ ok: false, stage: "enqueue", error: "already_published" });
  // #1065: this request's item only (the FIFO head may be another job's).
  const claimed = await call(publisher, "claim_request", {
    channel: "prod",
    kind: "publish",
    request_id: input.request_id,
  });
  if (claimed.status !== 200)
    return named({ ok: false, stage: "claim", error: errorOf(claimed), ...transient(claimed) });
  if (!isRecord(claimed.body.item)) {
    // `busy`: another job holds the lease (a second start of this request lands here);
    // `target_not_ready` / `rollback_first` / `target_missing`: nothing to run now.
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
    // Unreachable with `claim_request` (#1065); kept as a fence: give it back untouched.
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
      inFlight: parseInFlight(claimed.body.in_flight),
    }),
  );
}

/** The driver's outcome for a run that threw (a DO / R2 call lost mid-run). */
const JOB_THREW = "job_threw";

/** #1065: claim answers after which a later run of the same request can still go on. */
const DRIVER_CLAIM_WAITS: ReadonlySet<string> = new Set([
  "busy",
  "target_not_ready",
  "rollback_first",
  "target_missing",
  "claimed_other_item",
]);

/** #1065: whether another run of the same request can make progress after `o`. */
export function prodPublishRerunnable(o: ProdPublishOutcome): boolean {
  if (o.ok) return false;
  if (o.transient === true) return true;
  if (o.stage === "claim") return DRIVER_CLAIM_WAITS.has(o.error);
  // The item went back (`retry`), waits (`deferred`), or the DO's answer to
  // the end was lost (the lease runs out and the tick hands the item back).
  // `failed` ended the request with its one alert, `published` without: nothing to re-run.
  if (o.stage === "job") return o.item_outcome !== "failed" && o.item_outcome !== "published";
  // input / closed / enqueue (incl. already_published, request_already_failed).
  return false;
}

export interface ProdPublishDriverOptions {
  /**
   * Stop re-running after this long (default: the request's 30 minutes plus
   * one lease, `PROD_REQUEST_STRAND_MS` — the tick ends the request then).
   */
  maxMs?: number;
  /** At most this many runs (default 60). */
  maxRuns?: number;
  /** The wait between runs (default: the DO's defer wait, 60 s). */
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export type ProdPublishDriveOutcome = ProdPublishOutcome & {
  /** Runs of the job this drive made (≥ 1). */
  runs: number;
  /** `ended`: the last run ended the request (or was refused before it began); `gave_up`: time / runs over. */
  driver: "ended" | "gave_up";
  /**
   * #1067 (the #1066 review): where the REQUEST stands after the drive, so an
   * end is never read the wrong way round. `ok` stays "this drive's last run
   * flipped"; a request the repair (or an earlier drive) published answers
   * `ok: false, error: already_published` with `request: "published"` —
   * not a failure, and not a success of this run either.
   *  - `published`: flipped by the last run, or already published;
   *  - `failed`: ended with its one alert (a refusal, or failed before);
   *  - `open`: recorded and not ended (the driver gave up, or a hand-back);
   *  - `not_recorded`: refused before the DO recorded it (input, closed, enqueue);
   *  - `unknown`: no enqueue was ever answered (5xx, a lost answer): it may be
   *    recorded or not. The same request asked again is merged, never doubled.
   */
  request: ProdRequestStanding;
};

export type ProdRequestStanding = "published" | "failed" | "open" | "not_recorded" | "unknown";

/** `flip` succeeded and only the item's `done` did not: the request IS published. */
const flippedNotDone = (o: Extract<ProdPublishOutcome, { ok: false }>) =>
  o.stage === "job" && o.version_id !== undefined && o.error.startsWith("done_");

/**
 * #1067: the request's standing after one run's outcome (see
 * `ProdPublishDriveOutcome.request`). `recorded`: this drive saw the DO accept
 * the request's enqueue, in this run or an earlier one.
 */
export function prodRequestStanding(o: ProdPublishOutcome, recorded = false): ProdRequestStanding {
  if (o.ok) return "published";
  if (o.error === "already_published" || flippedNotDone(o) || o.item_outcome === "published")
    return "published";
  if (o.error === "request_already_failed" || o.item_outcome === "failed") return "failed";
  if (recorded) return "open";
  if (o.error === JOB_THREW || (o.stage === "enqueue" && o.transient === true)) return "unknown";
  if (o.stage === "input" || o.stage === "closed" || o.stage === "enqueue") return "not_recorded";
  return "open";
}

/**
 * #1065 (the #1060 review): the forward path after a hand-back or a wait.
 * The job alone ends a deferred (`prod_version_in_flight`,
 * `ref_update_unknown`, a rollback hold) or handed-back (`retry`) item with
 * nothing that runs it again, so the request could only end by the tick's
 * 45-minute expiry. This re-runs the SAME request (same input) while
 * `prodPublishRerunnable` says a later run can still go on, waiting
 * `waitMs` between runs, until a run ends it or the time is over.
 *
 * It adds no state and no alert of its own: every end is the DO's (one
 * `job_failed` for a refusal, one `code_drift_timeout` after 30 minutes of
 * waits, one `prod_request_expired` / `prod_commit_unresolved` from the tick
 * when the driver gives up), and a re-run of an ended request answers
 * `already_published` / `request_already_failed` without another. The
 * result is the LAST run's outcome: `ok: true` only when that run flipped.
 *
 * UNREACHABLE today: nothing in src calls it (pinned in
 * prodScope1082.test.ts; the CI bundle check refuses its log text in the
 * production Worker): the operator route runs the job once per call.
 */
export async function driveProdPublish(
  deps: ProdPublishDeps,
  rawInput: unknown,
  opts: ProdPublishDriverOptions = {},
): Promise<ProdPublishDriveOutcome> {
  const log = deps.log ?? (() => {});
  const maxMs = opts.maxMs ?? PROD_REQUEST_STRAND_MS;
  const maxRuns = opts.maxRuns ?? 60;
  const waitMs = opts.waitMs ?? PUBLISHER_LIMITS.deferRetryMs;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = deps.now();
  let runs = 0;
  // #1067 (the #1068 review): once an enqueue was accepted, a later run's
  // enqueue failure never means "not recorded".
  let recorded = false;
  const watched: ProdPublishDeps = {
    ...deps,
    publisher: async (op, body) => {
      const res = await deps.publisher(op, body);
      if ((op as string) === "enqueue_container" && res.status === 200) recorded = true;
      return res;
    },
  };
  for (;;) {
    let out: ProdPublishOutcome;
    try {
      out = await runProdPublish(watched, rawInput);
    } catch {
      // A DO / R2 call threw mid-run (the item's lease runs out; the tick
      // hands it back): a later run continues from the DO's records.
      out = { ok: false, stage: "job", error: JOB_THREW, request_id: null };
    }
    runs += 1;
    const request = prodRequestStanding(out, recorded);
    if (!prodPublishRerunnable(out)) return { ...out, runs, driver: "ended", request };
    if (runs >= maxRuns || deps.now() + waitMs - started > maxMs) {
      log(`publisher prod-publish-driver: ${out.request_id ?? "-"} gave up after ${runs} runs`);
      return { ...out, runs, driver: "gave_up", request };
    }
    await sleep(waitMs);
  }
}

/**
 * #1073: everything the job checks between the proof and the first write,
 * shared with the dry run (prod-publish-call.ts), so "would publish" is what
 * `apply` finds. Reads only (GitHub, the shadow bucket).
 */
export async function prodPublishChecks(
  deps: Pick<ProdPublishDeps, "bucket">,
  client: GitHubReader,
  slug: string,
  proved: ProvenanceResult,
  at: { cursor: string | null; pointerBase: string | null; holds: readonly string[] },
) {
  const T = proved.base_tip;
  const [published, , freshness] = await together(
    // D-57-41: new themes only, read from GitHub at T (the #1075 review: nor another name of one).
    async () => {
      const { problem, themes } = await lookForTheme(client, T, slug);
      if (problem !== null) throw new ProdPublishRefusal(problem.code, problem.detail);
      return themes;
    },
    // D-57-20 on prod: the cursor never moves back (nothing written yet).
    async () => {
      if (at.cursor !== null && !(await isAncestorOn(client, at.cursor, T)))
        throw new ProdPublishRefusal("cursor_regress", at.cursor);
    },
    () => proveProdFreshness(client, { pointerBase: at.pointerBase, tip: T }),
  );
  const files: Record<string, ReleaseFile> = {};
  for (const [path, f] of Object.entries(proved.release.files)) {
    if (f.content_type === null)
      throw new ProdPublishRefusal("manifest_invalid", `content_type of ${path.slice(0, 200)}`);
    files[path] = { ...f, content_type: f.content_type };
  }
  // Mode and blob id against T (shadow-build's rule; the objects are re-hashed).
  const changes = await changedFiles(deps.bucket, { files }, await servedBlobsAt(client, T));
  const themes = [
    ...new Set(changes.map((c) => servedThemeSlug(c.path)).filter((s) => s !== null)),
  ].sort() as string[];
  if (themes.length !== 1 || themes[0] !== slug)
    throw new ProdPublishRefusal("verify_theme_mismatch", themes.join(","));
  if (at.holds.includes(slug)) throw new ProdPublishRefusal("theme_held", slug);
  return { freshness, files, changes, themes, published };
}

/**
 * #1073 (D-57-41): right before the develop update, whether develop's tip
 * NOW has the theme (GitHub may have published it since T). A look that
 * fails sends no update either; the next run checks everything again.
 */
async function newThemeAtDevelop(
  client: GitHubReader,
  slug: string,
): Promise<{ reason: string; retryable: boolean } | null> {
  try {
    const tip = await client.branchTip(PROD_REF.slice("refs/heads/".length));
    if (tip === null) return { reason: "develop_unreadable", retryable: false };
    const { problem } = await lookForTheme(client, tip, slug);
    return problem === null ? null : { reason: problem.code, retryable: false };
  } catch (err) {
    const c = codeOf(err);
    return { reason: c.code, retryable: c.retryable };
  }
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
    /** #1065: this request's version whose commit is, or may be, on develop (claim_request). */
    inFlight: InFlight | null;
  },
): Promise<JobOutcome> {
  const { publisher } = deps;
  const log = deps.log ?? (() => {});
  const slug = input.request_slug;
  /**
   * Where the DO's answer leaves the item. `failed`: the last attempt / the 30
   * minutes of waits ended the request (#1067). `published`: a version of the
   * request was published meanwhile and the item is closed (the #1072 review L1).
   */
  const endOf = (d: DoAnswer, asked: string): string => {
    if (d.status !== 200) return `${asked}_${errorOf(d)}`;
    if (d.body.state === "failed") return "failed";
    return d.body.state === "done" ? "published" : asked;
  };
  /** The item's end. `failed`, or a `retry` that was the last attempt, fails the
   * request with one `job_failed` alert naming the code. */
  const end = async (
    outcome: "retry" | "failed",
    error: string,
    detail = "",
  ): Promise<JobOutcome> => {
    const d = await call(publisher, "done", {
      lease_id: job.lease,
      outcome,
      failure: { slug, gate: `prod_publish:${error}`, ...(detail ? { detail } : {}) },
    });
    log(`publisher prod-publish: ${job.item.item_id} ${outcome} (${error})`);
    return {
      ok: false,
      stage: "job",
      error,
      ...(detail ? { detail } : {}),
      item_outcome: endOf(d, outcome),
    };
  };
  /** `why`: the code of what really went wrong (the #1072 review L2), beside the wait's own name. */
  const defer = async (error: string, detail = "", why = ""): Promise<JobOutcome> => {
    const because = why ? ` (${why})` : "";
    const reason = `${error}${because}`;
    const d = await call(publisher, "defer", { lease_id: job.lease, reason });
    const told = `${detail}${because}`.trim();
    return {
      ok: false,
      stage: "job",
      error,
      ...(told ? { detail: told } : {}),
      item_outcome: endOf(d, "deferred"),
    };
  };
  if (job.item.payload.slug !== slug) return end("failed", "request_slug_mismatch");
  // A rollback hold: prepare_commit would refuse; no GitHub objects meanwhile.
  if (job.holds.includes("*")) return defer("rollback_hold");
  const newVersionId = deps.newVersionId ?? defaultVersionId(deps.now);
  /**
   * #1067 (the #1068 review): the version of this request whose commit is, or
   * may be, on develop — an earlier attempt's until this run's look settled it
   * as not there, then this attempt's own from its develop update on. While it
   * is set, an error (the token mint included, before any look) waits
   * (`defer`) and never uses up an attempt or fails the request.
   */
  let mayBeOnDevelop: string | null = job.inFlight?.version_id ?? null;
  try {
    return await withPublisherJobToken(
      deps.config,
      "prod_publish",
      { fetch: deps.fetch, nowMs: deps.now() },
      async (token): Promise<JobOutcome> => {
        const client = readObjectsOnce(
          new ProdCommitClient(deps.fetch, token, deps.config.repo, channels),
        );
        // S6: a commit of an earlier attempt whose ref outcome is unknown is
        // looked up on develop first (on it: committed, and the repair flips it).
        let seen: DoAnswer | null = null;
        try {
          seen =
            job.unresolved.length > 0
              ? await observeUnresolvedOn(publisher, client, job.lease, job.unresolved, "prod")
              : null;
        } catch (err) {
          // #1067 (the #1066 review): the look failed (a GitHub 5xx, a lost DO
          // answer) while a version of this request may be on develop: wait,
          // never retry into the attempt limit (which fails the request).
          if (job.inFlight !== null)
            return defer("prod_version_in_flight", job.inFlight.version_id, codeOf(err).code);
          throw err;
        }
        // #1065 (the #1060 review): an earlier attempt of THIS request moved
        // (or may have moved) develop: wait for the repair (committed) or the
        // next look (committing) — before the proof, whose 30 minutes may be
        // over although X is public (a re-run at minute 31 of a job that moved
        // develop at minute 28 and crashed). #1067 (the #1066 review): this
        // attempt builds anew ONLY when this look settled the commit as not on
        // develop (`ref_observed` answered `abandoned`). Every other answer —
        // on develop, too young to give up (`committing_young`), no answer, a
        // refused or failed `ref_observed` — waits.
        if (job.inFlight !== null) {
          const answered = seen !== null && seen.status === 200 ? seen.body.commits : undefined;
          const commits: Record<string, unknown> = isRecord(answered) ? answered : {};
          const found = job.inFlight.commit === null ? undefined : commits[job.inFlight.commit];
          if (job.inFlight.state === "committed" || found !== "abandoned")
            return defer("prod_version_in_flight", job.inFlight.version_id);
          mayBeOnDevelop = null;
        }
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
        if (deps.builtOn !== undefined && deps.builtOn !== T)
          throw new ProdPublishRefusal("verify_other_tip", T);
        const { freshness, files, changes, themes } = await prodPublishChecks(
          deps,
          client,
          slug,
          proved,
          job,
        );
        // #1151: develop has moved on, so the update below could only be refused.
        // Said before anything is written, in the words of the look before the update.
        if (freshness.develop_tip !== T) {
          const there = await newThemeAtDevelop(client, slug);
          if (there !== null) return end(there.retryable ? "retry" : "failed", there.reason);
          throw new ProdPublishRefusal("not_fast_forward", `behind_by ${freshness.behind_by}`);
        }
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
            between: async (step, vid) => {
              // `manifest_written`: prepare_commit goes out next. When its answer is
              // lost the version is `committing` (#1108): only a later look settles
              // it, so the request must not end here. `prepared`: the develop update.
              if (step === "manifest_written" || step === "prepared") mayBeOnDevelop = vid;
              await deps.between?.(step, vid);
            },
            // #1073: after `between` set `mayBeOnDevelop`. A refusal abandons the version
            // (`out.abandoned`), so it ends the attempt instead of waiting for a look.
            beforeRefUpdate: () => newThemeAtDevelop(client, slug),
            writeManifest: (vid, dataCommit) =>
              writeProdManifest(deps, proved, files, {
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
          if (COMMIT_DEFER_CODES.has(out.reason)) return defer(out.reason, out.version_id ?? "");
          // Given up (develop refused the update): settled. Not given up: develop
          // moved and only `ref_updated` was refused, so the next look settles it.
          if (mayBeOnDevelop !== null && !out.abandoned.includes(mayBeOnDevelop))
            return defer("prod_version_in_flight", mayBeOnDevelop, out.reason);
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
        // The flip published it: a lost `done` answer is not a failure of the
        // request (the tick closes the item as published once the lease is out).
        const d = await call(publisher, "done", { lease_id: job.lease, outcome: "done" }).catch(
          (): DoAnswer => ({ status: 503, body: { error: "no_answer" } }),
        );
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
    if (mayBeOnDevelop !== null) {
      log(`publisher prod-publish: ${job.item.item_id} waits, ${mayBeOnDevelop} (${c.code})`);
      return defer("prod_version_in_flight", mayBeOnDevelop, c.code);
    }
    return end(c.retryable ? "retry" : "failed", c.code, c.detail);
  }
}

/** #1151: objects up to this size are copied side by side. */
const COPY_TOGETHER_BYTES = 1_000_000;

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
  files: Readonly<Record<string, ReleaseFile>>,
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
  // The job's checked copy (a null content type was refused before register).
  for (const f of Object.values(files))
    bySha.set(f.sha256, { size: f.size, content_type: f.content_type });
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const order = [...bySha].sort(([a], [b]) => (a < b ? -1 : 1));
  const there = await inParallel(
    order,
    async ([sha]) => (await deps.prodBucket.head(`${RELEASE_OBJECT_PREFIX}${sha}`)) !== null,
  );
  const missing = order.filter((_, i) => !there[i]);
  const copy = async ([sha, f]: (typeof order)[number]) => {
    const o = await deps.bucket.get(`${RELEASE_OBJECT_PREFIX}${sha}`);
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
    await deps.prodBucket.put(`${RELEASE_OBJECT_PREFIX}${sha}`, text, {
      httpMetadata: { contentType: f.content_type },
      onlyIf: new Headers({ "if-none-match": "*" }),
    });
  };
  // All of them are there before the manifest that names them. A large one (a
  // conference's papers, up to some 10 MB) is held three times while it is copied:
  // one at a time, the Worker has 128 MB.
  await inParallel(
    missing.filter(([, f]) => f.size <= COPY_TOGETHER_BYTES),
    copy,
  );
  await inParallel(
    missing.filter(([, f]) => f.size > COPY_TOGETHER_BYTES),
    copy,
    1,
  );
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
    // #1065 (the #1060 review): which verify run (and which A) this version
    // came from, kept with the version itself — the DO row holding the proof
    // is pruned after 30 days. Not a marker (`verify` stays removed: a
    // manifest with it is never registered); read by no rule.
    publisher_provenance: {
      schema: proved.provenance.schema,
      verify: { ...proved.provenance.verify },
      source: { ...proved.provenance.source },
      base_tip: proved.provenance.base_tip,
      files_sha256: proved.provenance.files_sha256,
      verdict_at: proved.provenance.verdict_at,
    },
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
