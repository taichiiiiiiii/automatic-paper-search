/**
 * #1073 (design 57 §19.8.4, D-57-41): one operator call of the prod publish
 * job, `POST /api/publisher-jobs/prod-publish`.
 *
 *   {request_id, request_slug, slot, run_id, manifest_key}   the dry run (default)
 *   the same + `apply: true`                                 one run of the job
 *
 * The dry run answers what `apply` would find: the proof (V's DO-written
 * records), the new-theme rule, the cursor, T's freshness, the changed files.
 * It reads the shadow bucket, GitHub (a `contents: read` token) and the DO
 * (one read-only op) and writes nothing, so it works on a closed channel
 * too. Its answer is always `ok: false, stage: "dry_run"`; `error` is
 * `dry_run` when nothing stands in the way, else the refusal's code.
 *
 * `apply` runs the job ONCE (never the 45-minute driver). A `retry` or a
 * `deferred` answer means: send the same body again; the DO holds the state
 * (§19.7.5, §19.7.7). The channels are the job's own constant
 * (PROD_PUBLISH_CHANNELS, open since #1082); the route passes none. Closed
 * again, the job itself refuses before any DO, R2 or GitHub call.
 */

import { PROD_PUBLISH_CHANNELS, type PublisherBackend } from "../durable/publisher-object.js";
import { withPublisherJobToken } from "./app-config.js";
import { GitHubReader } from "./commit-client.js";
import { proveVerifyProvenance } from "./prod-provenance.js";
import {
  codeOf,
  type ProdPublishDeps,
  type ProdPublishInput,
  type ProdPublishOutcome,
  ProdPublishRefusal,
  parseProdPublishInput,
  prodPublishChecks,
  runProdPublish,
} from "./prod-publish.js";
import { readObjectsOnce } from "./reads.js";
import { VERIFY_REQUEST_MAX_MS } from "./rules.js";
import type { ReleaseBucket } from "./shadow-build.js";

/** `prodBucket` null: the binding is missing (only `apply` on an open channel needs it). */
export type ProdPublishCallDeps = Omit<ProdPublishDeps, "prodBucket" | "handsOver" | "builtOn"> & {
  prodBucket: ReleaseBucket | null;
  /**
   * The audit lines of `apply` (the #1075 review): one when it starts, one with
   * its end. Default: the Worker's log. Ids, codes and commits only.
   */
  audit?: (line: string) => void;
};

/** Run ids, commits, times and served paths only: no R2 key, no token, no setting. */
export interface ProdPublishPlan {
  theme: string;
  /** T, the develop commit V gated. */
  base_tip: string;
  verify_run: string;
  source_run: string;
  verdict_at: string;
  /** After this the request can no longer be published (30 minutes from A's start). */
  expires_at: string;
  theme_size: { nodes: number; edges: number };
  /** Files of V's release (the unchanged ones included). */
  files: number;
  /** The four below are set once every check after the proof passed. */
  develop_tip?: string;
  behind_by?: number;
  changed?: string[];
  /** Every theme develop has at T: the operator looks for another name of the same field. */
  published_themes?: string[];
  /**
   * What stands in the DO right now (the #1075 review), set as soon as the DO
   * answered. The lease is any job's (one for the whole queue, shadow included).
   */
  publisher?: {
    lease: { channel: string; kind: string; request_id: string | null; until: string } | null;
    unattributable_since: string | null;
    reverted_tip: string | null;
  };
}

export type ProdPublishCallOutcome =
  | ProdPublishOutcome
  | {
      ok: false;
      stage: "dry_run";
      error: string;
      detail?: string;
      request_id: string;
      /** What `apply` would meet: `closed` = refused whatever the checks say. */
      channel: "open" | "closed";
      plan?: ProdPublishPlan;
    }
  | { ok: false; stage: "config"; error: "prod_releases_unbound"; request_id: string };

const unbound = () => Promise.reject(new Error("PROD_RELEASES_BUCKET is not bound"));
const UNBOUND: ReleaseBucket = Object.freeze({ get: unbound, head: unbound, put: unbound });

/** The body: the job's exact input plus an optional boolean `apply`. */
export function parseProdPublishCall(raw: unknown): { apply: boolean; input: ProdPublishInput } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new ProdPublishRefusal("invalid_body");
  const { apply, ...rest } = raw as Record<string, unknown>;
  if (Object.hasOwn(raw, "apply") && typeof apply !== "boolean")
    throw new ProdPublishRefusal("bad_apply");
  return { apply: apply === true, input: parseProdPublishInput(rest) };
}

/** A detail that names a key of a private bucket stays out of the answer. */
const R2_KEY_RE = /(?:^|[^A-Za-z0-9_/-])(?:releases|candidates|shadow|objects)\//;
function withoutKeys<T extends ProdPublishCallOutcome>(o: T): T {
  if (!("detail" in o) || typeof o.detail !== "string" || !R2_KEY_RE.test(o.detail)) return o;
  const { detail: _key, ...rest } = o;
  return rest as T;
}

export async function runProdPublishCall(
  deps: ProdPublishCallDeps,
  rawBody: unknown,
): Promise<ProdPublishCallOutcome> {
  let call: ReturnType<typeof parseProdPublishCall>;
  try {
    call = parseProdPublishCall(rawBody);
  } catch (err) {
    return { ok: false, stage: "input", error: codeOf(err).code, request_id: null };
  }
  const { apply, input } = call;
  const open = (deps.channels ?? PROD_PUBLISH_CHANNELS).includes("prod");
  if (!apply) return withoutKeys(await dryRun(deps, input, open));
  return withoutKeys(
    await audited(deps.audit, input, async () =>
      open && deps.prodBucket === null
        ? {
            ok: false,
            stage: "config",
            error: "prod_releases_unbound",
            request_id: input.request_id,
          }
        : runProdPublish(
            { ...deps, prodBucket: deps.prodBucket ?? UNBOUND, handsOver: undefined },
            input,
          ),
    ),
  );
}

/** One run of the job between its two audit lines. */
async function audited<T extends ProdPublishCallOutcome>(
  sink: ((line: string) => void) | undefined,
  input: ProdPublishInput,
  run: () => Promise<T>,
): Promise<T> {
  const audit = sink ?? ((line: string) => console.log(line));
  const what = `publisher prod-publish apply: ${input.request_id} theme=${input.request_slug} run=${input.run_id}`;
  audit(`${what} start`);
  try {
    const out = await run();
    audit(`${what} ${endLine(out)}`);
    return out;
  } catch (err) {
    audit(`${what} threw (${codeOf(err).code})`);
    throw err;
  }
}

/**
 * #1108: one run of the job for a visitor's request, for the Workflow and the
 * patrol. The request is marked: when it fails, GitHub builds the theme, so no
 * operator is asked for (design 57 §19.9.4).
 */
export async function runRoutedPublish(
  deps: Omit<ProdPublishDeps, "handsOver">,
  input: ProdPublishInput,
): Promise<ProdPublishOutcome> {
  return withoutKeys(
    await audited(undefined, input, () => runProdPublish({ ...deps, handsOver: true }, input)),
  );
}

/** How one `apply` ended, for its audit line (never `detail`: it may name a private key). */
function endLine(o: ProdPublishCallOutcome): string {
  if (o.ok) return `published version=${o.version_id} commit=${o.commit_sha}`;
  const item = "item_outcome" in o && o.item_outcome ? ` item=${o.item_outcome}` : "";
  return `not published stage=${o.stage} error=${o.error}${item}`;
}

/**
 * #1108: the check alone, for the Workflow. There is no `apply` to pass: a body
 * with one is refused as an unknown field, and this function does not name the
 * publish job.
 */
export async function checkProdPublish(
  deps: Omit<ProdPublishCallDeps, "prodBucket" | "audit">,
  body: ProdPublishInput,
): Promise<ProdPublishCallOutcome & { ok: false }> {
  let input: ProdPublishInput;
  try {
    input = parseProdPublishInput(body);
  } catch (err) {
    return { ok: false, stage: "input", error: codeOf(err).code, request_id: null };
  }
  return withoutKeys(
    await dryRun({ ...deps, prodBucket: null }, input, PROD_PUBLISH_CHANNELS.includes("prod")),
  );
}

interface Inspected {
  pointerBase: string | null;
  cursor: string | null;
  holds: string[];
  now: NonNullable<ProdPublishPlan["publisher"]>;
}

const textOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
const msOrNull = (v: unknown): v is number | null => v === null || Number.isSafeInteger(v);

/** The active lease as the DO answers it; undefined = not that shape. */
function leaseOf(raw: unknown): Inspected["now"]["lease"] | undefined {
  if (raw === null) return null;
  if (typeof raw !== "object") return undefined;
  const { channel, kind, request_id, until } = raw as Record<string, unknown>;
  if (typeof channel !== "string" || typeof kind !== "string" || !textOrNull(request_id))
    return undefined;
  if (until === null || !msOrNull(until)) return undefined;
  return { channel, kind, request_id, until: new Date(until).toISOString() };
}

/** The DO's side of the checks, through its one read-only op; any odd answer refuses. */
async function inspect(
  publisher: PublisherBackend,
  body: { request_id: string; verify_run: string; source_run: string },
  plan: ProdPublishPlan,
): Promise<Inspected> {
  let status = 0;
  let b: Record<string, unknown> = {};
  try {
    const res = await publisher("prod_publish_inspect", body);
    status = res.status;
    b = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new ProdPublishRefusal("publisher_unreadable");
  }
  const lease = leaseOf(b.lease);
  if (
    status !== 200 ||
    !textOrNull(b.pointer_base_tip) ||
    !textOrNull(b.cursor) ||
    !textOrNull(b.request_status) ||
    !Array.isArray(b.holds) ||
    typeof b.in_flight !== "boolean" ||
    typeof b.proof_reused !== "boolean" ||
    lease === undefined ||
    !msOrNull(b.unattributable_since) ||
    !textOrNull(b.reverted_tip)
  )
    throw new ProdPublishRefusal("publisher_unreadable");
  const since = b.unattributable_since;
  const now = {
    lease,
    unattributable_since: since === null ? null : new Date(since).toISOString(),
    reverted_tip: b.reverted_tip,
  };
  plan.publisher = now; // reported whatever refuses below
  if (b.request_status === "failed") throw new ProdPublishRefusal("request_already_failed");
  if (b.request_status === "published") throw new ProdPublishRefusal("already_published");
  if (b.in_flight) throw new ProdPublishRefusal("prod_version_in_flight");
  if (b.proof_reused) throw new ProdPublishRefusal("verify_proof_reused");
  const holds = b.holds.map(String);
  if (holds.includes("*")) throw new ProdPublishRefusal("rollback_hold");
  // The claim hands out no publish while it stands; the register refuses another tip.
  if (since !== null) throw new ProdPublishRefusal("blocked_by_unattributable_failure");
  if (now.reverted_tip !== null && now.reverted_tip !== plan.base_tip)
    throw new ProdPublishRefusal("tip_not_reverted_tip", now.reverted_tip);
  return { pointerBase: b.pointer_base_tip, cursor: b.cursor, holds, now };
}

async function dryRun(
  deps: ProdPublishCallDeps,
  input: ProdPublishInput,
  open: boolean,
): Promise<Extract<ProdPublishCallOutcome, { stage: "dry_run" }>> {
  const seen: { plan?: ProdPublishPlan } = {};
  let error = "dry_run";
  let detail = "";
  const { request_id, ...release } = input;
  try {
    await withPublisherJobToken(
      deps.config,
      "daily_check", // the read-only token
      { fetch: deps.fetch, nowMs: deps.now() },
      async (token) => {
        const reader = readObjectsOnce(new GitHubReader(deps.fetch, token, deps.config.repo));
        const proved = await proveVerifyProvenance(
          { bucket: deps.bucket, github: reader, now: deps.now },
          release,
        );
        const p = proved.provenance;
        const plan: ProdPublishPlan = {
          theme: input.request_slug,
          base_tip: proved.base_tip,
          verify_run: p.verify.run,
          source_run: p.source.run,
          verdict_at: new Date(p.verdict_at).toISOString(),
          expires_at: new Date(p.source.started_at + VERIFY_REQUEST_MAX_MS).toISOString(),
          theme_size: p.theme_size.after,
          files: Object.keys(proved.release.files).length,
        };
        seen.plan = plan;
        const ask = { request_id, verify_run: p.verify.run, source_run: p.source.run };
        const at = await inspect(deps.publisher, ask, plan);
        const checked = await prodPublishChecks(deps, reader, input.request_slug, proved, at);
        plan.develop_tip = checked.freshness.develop_tip;
        plan.behind_by = checked.freshness.behind_by;
        plan.changed = checked.changes.map((c) => c.path);
        plan.published_themes = checked.published;
        // `apply` never re-applies: once develop is past T the ref update refuses.
        if (checked.freshness.develop_tip !== proved.base_tip)
          throw new ProdPublishRefusal("not_fast_forward", `behind_by ${plan.behind_by}`);
        // Last: it passes by itself (the claim answers the same `busy` meanwhile).
        if (at.now.lease !== null) throw new ProdPublishRefusal("busy", at.now.lease.until);
      },
    );
  } catch (err) {
    ({ code: error, detail } = codeOf(err));
  }
  deps.log?.(`publisher prod-publish-check: ${request_id} ${error}`);
  return {
    ok: false,
    stage: "dry_run",
    error,
    ...(detail ? { detail } : {}),
    request_id,
    channel: open ? "open" : "closed",
    ...seen,
  };
}
