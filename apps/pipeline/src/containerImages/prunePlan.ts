/**
 * #1049: which old pipeline Container images may be pruned from the
 * Cloudflare managed registry. Pure decision logic + the fail-closed reading
 * of every list it depends on; no network, no process, no file access (the
 * sources are injected, see pruneCli.ts).
 *
 * Why this exists: `wrangler deploy` pushes a new `wrangler-<base36 ms>` tag
 * on every deploy and never removes an old one, and the account has 50 GB of
 * image storage. Deleting a tag whose digest a Worker version still points at
 * breaks a rollback to that version (Cloudflare docs: "reverting a Worker to a
 * previous version that uses a deleted image will then error"), and deleting
 * the image of a Container that is running or could start again breaks it.
 *
 * Rules (every one is pinned by test/containerImages/):
 *  - KEEP the digest of the live (deployed) Worker version(s).
 *  - KEEP every digest of the newest `keepVersions` Worker versions (rollback).
 *  - KEEP the newest `keepTags` tags, and every tag that shares a kept digest
 *    (a registry may drop all tags of a manifest, so protection is by digest).
 *  - ANY Container instance that is not `inactive` (or a state this code does
 *    not know) means NOTHING is deleted: an instance's image cannot be read
 *    from the instance list, and a durable_object Container keeps running the
 *    image it started with across deploys. The instance list is read to its
 *    end (pages of 100, `next_page_token`); an incomplete or malformed listing
 *    refuses.
 *  - ANY pipeline-deploy run that is in_progress, queued, waiting, requested or
 *    pending (GitHub API) means NOTHING is deleted, and so does a failed read
 *    of that list. This is read first, and again right before each deletion
 *    (guardDeletion), because the prune workflow has its own concurrency group
 *    and so can overlap a deploy.
 *  - A rollback or live version whose image digest is not in the tag list
 *    refuses (the list may be partial, or that version is already broken).
 *  - Any unreadable, partial or unexpected answer (bad JSON shape, a tag that
 *    is not `wrangler-<base36>`, a digest that is not sha256:64hex, the live
 *    digest missing from the tag list, ...) means NOTHING is deleted.
 *  - At most `maxDelete` tags per run, oldest first, and one tag per digest per
 *    run (the other tags of that digest wait for the next run).
 */

export const IMAGE_REPO = "paperpilot-pipeline-pipelinecontainer-base";
export const CONTAINER_APP = "paperpilot-pipeline-pipelinecontainer";
export const PIPELINE_WORKER = "paperpilot-pipeline";

export const DEFAULT_KEEP_TAGS = 5;
export const DEFAULT_KEEP_VERSIONS = 10;
export const DEFAULT_MAX_DELETE = 5;
/** Floors / ceiling that a typo on the command line cannot cross. */
export const MIN_KEEP_TAGS = 3;
export const MIN_KEEP_VERSIONS = 5;
export const MAX_DELETE_CEILING = 20;
/** wrangler lists at most this many versions, so a larger window has no effect. */
export const MAX_KEEP_VERSIONS = 10;
/** Statuses of a pipeline-deploy run that may still push an image or move the live version. */
export const DEPLOY_BUSY_STATUSES = [
  "in_progress",
  "queued",
  "waiting",
  "requested",
  "pending",
] as const;
const MAX_INSTANCE_PAGES = 20;

const TAG_RE = /^wrangler-([0-9a-z]{4,12})$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const IMAGE_REF_RE = /^registry\.cloudflare\.com\/[0-9a-f]{32}\/([^@\s]+)@(sha256:[0-9a-f]{64})$/;
/** Instance states that mean "no Container exists": the only ones that never block a prune. */
const IDLE_STATE = "inactive";
const KNOWN_ACTIVE_STATES = new Set([
  "provisioning",
  "running",
  "stopping",
  "stopped",
  "failed",
  "unhealthy",
]);

export interface PruneSources {
  /** `wrangler containers images list --json` */
  listImages(): Promise<unknown>;
  /** The manifest digest the registry reports for `<repo>:<tag>` (header value). */
  tagDigest(tag: string): Promise<string>;
  /** `wrangler versions list --json` */
  listVersions(): Promise<unknown>;
  /** `wrangler deployments status --json` */
  liveDeployment(): Promise<unknown>;
  /** `wrangler versions view <id> --json` */
  viewVersion(id: string): Promise<unknown>;
  /** `wrangler containers list --json` */
  listApps(): Promise<unknown>;
  /** `wrangler containers instances <appId> --json` */
  listInstances(appId: string, pageToken?: string): Promise<unknown>;
  /** GitHub API: runs of pipeline-deploy.yml in one status (the response body). */
  deployRuns(status: string): Promise<unknown>;
}

export interface PruneOptions {
  keepTags: number;
  keepVersions: number;
  maxDelete: number;
}

export interface KeptTag {
  tag: string;
  digest: string;
  reasons: string[];
}
export interface TagRef {
  tag: string;
  digest: string;
}
export interface DeferredTag extends TagRef {
  /** `cap`: over the per-run cap; `same-digest`: another tag of this digest is deleted this run. */
  why: "cap" | "same-digest";
}

export type PrunePlan =
  | {
      ok: true;
      repo: string;
      /** Version numbers whose digests were read (live first). */
      liveVersions: number[];
      rollbackVersions: number[];
      keep: KeptTag[];
      /** Deletable AND within the cap: what `--delete` would remove, oldest first. */
      delete: TagRef[];
      /** Deletable but over the cap, or sharing a digest with a tag deleted this run: they wait. */
      deferred: DeferredTag[];
    }
  | { ok: false; reason: string };

class Refuse extends Error {}
const refuse = (reason: string): never => {
  throw new Refuse(reason);
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Unix ms encoded in a `wrangler-<base36>` tag. */
export function tagTimeMs(tag: string): number {
  const m = TAG_RE.exec(tag);
  if (!m) return refuse("unexpected tag name");
  return Number.parseInt(m[1] as string, 36);
}

export function validateOptions(o: PruneOptions): string | null {
  if (!Number.isInteger(o.keepTags) || o.keepTags < MIN_KEEP_TAGS)
    return `--keep-tags must be an integer >= ${MIN_KEEP_TAGS}`;
  if (
    !Number.isInteger(o.keepVersions) ||
    o.keepVersions < MIN_KEEP_VERSIONS ||
    o.keepVersions > MAX_KEEP_VERSIONS
  )
    return `--keep-versions must be an integer from ${MIN_KEEP_VERSIONS} to ${MAX_KEEP_VERSIONS}`;
  if (!Number.isInteger(o.maxDelete) || o.maxDelete < 1 || o.maxDelete > MAX_DELETE_CEILING)
    return `--max-delete must be an integer from 1 to ${MAX_DELETE_CEILING}`;
  return null;
}

async function readTags(src: PruneSources): Promise<string[]> {
  const raw = await src.listImages();
  if (!Array.isArray(raw)) return refuse("image list is not an array");
  const rows = raw.filter((r) => isRecord(r) && r.name === IMAGE_REPO);
  if (rows.length !== 1) return refuse("image repository not found exactly once");
  const tags = (rows[0] as Record<string, unknown>).tags;
  if (!Array.isArray(tags) || tags.length === 0) return refuse("image tag list is empty");
  const out: string[] = [];
  for (const t of tags) {
    if (typeof t !== "string" || !TAG_RE.test(t)) return refuse("unexpected tag name");
    out.push(t);
  }
  if (new Set(out).size !== out.length) return refuse("duplicate tag in the list");
  return out;
}

function digestsOfVersion(view: unknown): string[] {
  if (!isRecord(view)) return refuse("version view is not an object");
  const resources = view.resources;
  if (!isRecord(resources) || !isRecord(resources.script_runtime))
    return refuse("version view has no script_runtime");
  const containers = resources.script_runtime.containers;
  if (containers === undefined) return [];
  if (!Array.isArray(containers)) return refuse("version containers is not an array");
  const out: string[] = [];
  for (const c of containers) {
    if (!isRecord(c) || !isRecord(c.images)) return refuse("version container has no images");
    for (const ref of Object.values(c.images)) {
      const m = typeof ref === "string" ? IMAGE_REF_RE.exec(ref) : null;
      if (!m) return refuse("version image is not a digest-pinned registry reference");
      if (m[1] === IMAGE_REPO) out.push(m[2] as string);
    }
  }
  return out;
}

interface VersionRow {
  id: string;
  number: number;
}

async function readVersions(src: PruneSources): Promise<VersionRow[]> {
  const raw = await src.listVersions();
  if (!Array.isArray(raw) || raw.length === 0)
    return refuse("version list is empty or not an array");
  const rows: VersionRow[] = [];
  for (const v of raw) {
    if (!isRecord(v) || typeof v.id !== "string" || !Number.isInteger(v.number))
      return refuse("version row has no id or number");
    rows.push({ id: v.id, number: v.number as number });
  }
  if (new Set(rows.map((r) => r.id)).size !== rows.length) return refuse("duplicate version id");
  if (new Set(rows.map((r) => r.number)).size !== rows.length)
    return refuse("duplicate version number");
  return rows.sort((a, b) => b.number - a.number);
}

async function readLiveIds(src: PruneSources): Promise<string[]> {
  const d = await src.liveDeployment();
  if (!isRecord(d) || !Array.isArray(d.versions) || d.versions.length === 0)
    return refuse("deployment has no versions");
  let total = 0;
  const ids: string[] = [];
  for (const v of d.versions) {
    if (!isRecord(v) || typeof v.version_id !== "string" || typeof v.percentage !== "number")
      return refuse("deployment version row is malformed");
    total += v.percentage;
    // A 0 % version (gradual rollout target) can still be promoted: keep it too.
    ids.push(v.version_id);
  }
  if (Math.abs(total - 100) > 0.001) return refuse("deployment percentages do not add up to 100");
  return ids;
}

/** Every page of the instance list: an unfinished, repeated or malformed listing refuses. */
async function readInstanceRows(src: PruneSources, appId: string): Promise<unknown[]> {
  const rows: unknown[] = [];
  const seen = new Set<string>();
  let token: string | undefined;
  for (let page = 0; page < MAX_INSTANCE_PAGES; page++) {
    const p = await src.listInstances(appId, token);
    if (!isRecord(p) || !Array.isArray(p.instances) || !isRecord(p.result_info))
      return refuse("instance list page is malformed");
    rows.push(...p.instances);
    const next = p.result_info.next_page_token;
    if (next === null) return rows;
    if (typeof next !== "string" || next === "")
      return refuse("instance list page token is malformed");
    if (seen.has(next)) return refuse("instance list repeats a page token");
    seen.add(next);
    token = next;
  }
  return refuse("instance list has too many pages");
}

async function checkInstances(src: PruneSources): Promise<void> {
  const apps = await src.listApps();
  if (!Array.isArray(apps)) return refuse("container list is not an array");
  const mine = apps.filter((a) => isRecord(a) && a.name === CONTAINER_APP);
  if (mine.length !== 1) return refuse("container application not found exactly once");
  const id = (mine[0] as Record<string, unknown>).id;
  if (typeof id !== "string" || id === "") return refuse("container application has no id");
  const rows = await readInstanceRows(src, id);
  for (const r of rows) {
    if (!isRecord(r) || typeof r.state !== "string") return refuse("instance row has no state");
    if (r.state === IDLE_STATE) continue;
    if (KNOWN_ACTIVE_STATES.has(r.state)) return refuse(`an instance is ${r.state}`);
    return refuse("an instance has an unknown state");
  }
}

/** No pipeline-deploy run may be active or waiting; an unreadable answer refuses too. */
async function checkDeployIdle(src: PruneSources): Promise<void> {
  for (const status of DEPLOY_BUSY_STATUSES) {
    let body: unknown;
    try {
      body = await src.deployRuns(status);
    } catch {
      return refuse(`the pipeline-deploy runs (${status}) could not be read`);
    }
    if (
      !isRecord(body) ||
      !Number.isInteger(body.total_count) ||
      (body.total_count as number) < 0 ||
      !Array.isArray(body.workflow_runs) ||
      body.workflow_runs.length > (body.total_count as number)
    )
      return refuse("the pipeline-deploy run list is malformed");
    if ((body.total_count as number) > 0 || body.workflow_runs.length > 0)
      return refuse(`a pipeline-deploy run is ${status}`);
  }
}

interface Protection {
  liveIds: string[];
  live: VersionRow[];
  rollback: VersionRow[];
  protectedBy: Map<string, Set<string>>;
  liveDigests: string[];
  rollbackDigests: Array<{ number: number; digest: string }>;
}

/** The live version(s) and the newest `keepVersions` versions with the digests they name. */
async function readProtection(src: PruneSources, opts: PruneOptions): Promise<Protection> {
  const versions = await readVersions(src);
  const liveIds = await readLiveIds(src);
  for (const id of liveIds) {
    if (!versions.some((v) => v.id === id)) return refuse("a live version is not in the list");
  }
  const live = versions.filter((v) => liveIds.includes(v.id));
  const rollback = versions.slice(0, opts.keepVersions);
  const toRead = new Map<string, VersionRow>();
  for (const v of [...live, ...rollback]) toRead.set(v.id, v);

  const protectedBy = new Map<string, Set<string>>();
  const protect = (digest: string, why: string) => {
    const s = protectedBy.get(digest) ?? new Set<string>();
    s.add(why);
    protectedBy.set(digest, s);
  };
  const liveDigests: string[] = [];
  const rollbackDigests: Array<{ number: number; digest: string }> = [];
  for (const v of toRead.values()) {
    let view: unknown;
    try {
      view = await src.viewVersion(v.id);
    } catch {
      return refuse("a version could not be read");
    }
    const ds = digestsOfVersion(view);
    const isLive = liveIds.includes(v.id);
    if (isLive && ds.length === 0) return refuse("a live version names no image");
    for (const d of ds) {
      if (isLive) {
        liveDigests.push(d);
        protect(d, "live");
      }
      if (rollback.some((r) => r.id === v.id)) {
        rollbackDigests.push({ number: v.number, digest: d });
        protect(d, `version ${v.number}`);
      }
    }
  }
  return { liveIds, live, rollback, protectedBy, liveDigests, rollbackDigests };
}

/** Reads every list and decides. Never throws: any failure is `{ ok: false }`. */
export async function buildPlan(src: PruneSources, opts: PruneOptions): Promise<PrunePlan> {
  try {
    const bad = validateOptions(opts);
    if (bad) return refuse(bad);

    // 1. A deploy first (it pushes images and moves the live version), then the
    //    containers: a busy deploy or instance ends the run before anything else is read.
    await checkDeployIdle(src);
    await checkInstances(src);

    // 2. Tags and their digests.
    const tags = await readTags(src);
    const digestOf = new Map<string, string>();
    for (const t of tags) {
      let d: unknown;
      try {
        d = await src.tagDigest(t);
      } catch {
        return refuse("a tag digest could not be read");
      }
      if (typeof d !== "string" || !DIGEST_RE.test(d)) return refuse("a tag digest is malformed");
      digestOf.set(t, d);
    }

    // 3. Worker versions: live + newest N.
    const { live, rollback, protectedBy, liveDigests, rollbackDigests } = await readProtection(
      src,
      opts,
    );
    const protect = (digest: string, why: string) => {
      const s = protectedBy.get(digest) ?? new Set<string>();
      s.add(why);
      protectedBy.set(digest, s);
    };
    // A digest absent from the tag list means the list is partial, is not this
    // repository, or that version's image is already gone. Nothing proves the
    // last case harmless, so the run refuses (see the runbook).
    const known = new Set(digestOf.values());
    for (const d of liveDigests) {
      if (!known.has(d)) return refuse("the live image digest is not in the tag list");
    }
    for (const r of rollbackDigests) {
      if (!known.has(r.digest))
        return refuse(
          `version ${r.number} names an image that is not in the tag list (${r.digest}); a rollback to it may already be broken or the tag list is partial`,
        );
    }

    // 4. Newest tags: protected by digest, like everything else.
    const byAge = [...tags].sort((a, b) => tagTimeMs(b) - tagTimeMs(a));
    const newest = new Set(byAge.slice(0, opts.keepTags));
    for (const t of newest) protect(digestOf.get(t) as string, "newest tag");

    // 5. Decide per tag (a tag is kept when its digest is protected).
    const keep: KeptTag[] = [];
    const deletable: TagRef[] = [];
    for (const t of [...byAge].reverse()) {
      const digest = digestOf.get(t) as string;
      const why = protectedBy.get(digest);
      if (why) keep.push({ tag: t, digest, reasons: [...why] });
      else deletable.push({ tag: t, digest });
    }
    // Oldest first.
    deletable.sort((a, b) => tagTimeMs(a.tag) - tagTimeMs(b.tag));
    // At most maxDelete tags, and one tag per digest: the registry may remove
    // the whole manifest with the first tag, so the others of that digest wait
    // for the next run (when they are gone, or still listed and then retried).
    const del: TagRef[] = [];
    const deferred: DeferredTag[] = [];
    const chosen = new Set<string>();
    for (const d of deletable) {
      if (chosen.has(d.digest)) deferred.push({ ...d, why: "same-digest" });
      else if (del.length >= opts.maxDelete) deferred.push({ ...d, why: "cap" });
      else {
        del.push(d);
        chosen.add(d.digest);
      }
    }

    // Belt and braces: no deletion may name a protected digest or a kept tag.
    for (const d of [...del, ...deferred]) {
      if (protectedBy.has(d.digest)) return refuse("internal: protected tag");
    }
    keep.sort((a, b) => tagTimeMs(b.tag) - tagTimeMs(a.tag));
    return {
      ok: true,
      repo: IMAGE_REPO,
      liveVersions: live.map((v) => v.number),
      rollbackVersions: rollback.map((v) => v.number),
      keep,
      delete: del,
      deferred,
    };
  } catch (e) {
    if (e instanceof Refuse) return { ok: false, reason: e.message };
    return { ok: false, reason: "unreadable answer" };
  }
}

/** The tag names the registry lists now (for the check after a run). Refuses on any bad answer. */
export async function readTagNames(src: PruneSources): Promise<string[] | { reason: string }> {
  try {
    return await readTags(src);
  } catch (e) {
    return { reason: e instanceof Refuse ? e.message : "unreadable answer" };
  }
}

/**
 * Right before ONE deletion: no deploy active, no instance busy, the live and
 * rollback versions still do not name this digest, and the tag still has the
 * digest that was planned. Never throws: any failure is `{ ok: false }`.
 */
export async function guardDeletion(
  src: PruneSources,
  opts: PruneOptions,
  target: TagRef,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    await checkDeployIdle(src);
    await checkInstances(src);
    const { protectedBy } = await readProtection(src, opts);
    if (protectedBy.has(target.digest)) return refuse("the image is protected by a version now");
    let d: unknown;
    try {
      d = await src.tagDigest(target.tag);
    } catch {
      return refuse("the tag digest could not be read");
    }
    if (d !== target.digest) return refuse("the tag no longer has the planned digest");
    return { ok: true };
  } catch (e) {
    if (e instanceof Refuse) return { ok: false, reason: e.message };
    return { ok: false, reason: "unreadable answer" };
  }
}

/** Names and digests only. */
export function formatPlan(p: PrunePlan, willDelete: boolean): string {
  if (!p.ok) return `refused: ${p.reason}\nnothing will be deleted\n`;
  const lines: string[] = [];
  lines.push(`repository ${p.repo}`);
  lines.push(
    `live versions: ${p.liveVersions.join(", ")}; rollback versions: ${p.rollbackVersions.join(", ")}`,
  );
  lines.push(`KEEP ${p.keep.length}`);
  for (const k of p.keep) lines.push(`  keep   ${k.tag} ${k.digest} (${k.reasons.join("; ")})`);
  lines.push(`${willDelete ? "DELETE" : "WOULD DELETE"} ${p.delete.length}`);
  for (const d of p.delete) lines.push(`  delete ${d.tag} ${d.digest}`);
  if (p.deferred.length > 0) {
    lines.push(
      `DEFERRED (over the per-run cap, or one tag per image per run) ${p.deferred.length}`,
    );
    for (const d of p.deferred)
      lines.push(
        `  later  ${d.tag} ${d.digest}${d.why === "same-digest" ? " (same image as a tag deleted this run)" : ""}`,
      );
  }
  return `${lines.join("\n")}\n`;
}
