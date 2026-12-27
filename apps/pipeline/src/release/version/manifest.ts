/**
 * design 57 §3.2–§3.3: the R2 version manifest `paperpilot-release-v1` — its
 * type, keys, canonical bytes, validation, and the manifest half of the
 * auto-repair's condition 4 (§4.3, N1): never flip to a version whose
 * manifest is missing, invalid, disagrees with the DO's `versions` row, or
 * names an object R2 does not hold (the Function would 404 every path).
 */

import { createHash } from "node:crypto";
import { AS_OF_RE, epochSecond, type ReleaseJobKind } from "./asOf.js";
import {
  AGGREGATE_PATHS,
  contentTypeFor,
  isServedPath,
  SERVED_MAX_FILE_BYTES,
} from "./servedPaths.js";

export const RELEASE_SCHEMA = "paperpilot-release-v1";
export type ReleaseChannel = "prod" | "shadow";
export const RELEASE_CHANNELS: readonly ReleaseChannel[] = ["prod", "shadow"];
export const RELEASE_KINDS: readonly ReleaseJobKind[] = [
  "publish",
  "ingest",
  "rollback",
  "rebuild",
];

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const STAMP_RE = /^[0-9]{8}T[0-9]{6}Z$/;
export const VERSION_ID_RE = /^v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const CONFIG_INPUT_RE = /^data\/config\/[A-Za-z0-9._/-]+$/;
const ISO_LOOSE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

export interface ReleaseFileEntry {
  sha256: string;
  size: number;
  git_blob: string;
  content_type: string;
}

export interface ReleaseGateResult {
  id: string;
  result: "passed" | "failed";
  ms: number;
}

export interface ReleaseManifest {
  schema: typeof RELEASE_SCHEMA;
  channel: ReleaseChannel;
  version_id: string;
  parent_version_id: string | null;
  kind: ReleaseJobKind;
  queue_item_id: string;
  request_id: string | null;
  base_tip: string;
  data_commit: string;
  publisher_commit: string | null;
  build_epoch: number;
  /**
   * #890: null only on the shadow channel — a shadow version written by the
   * pipeline Container, whose deployed image knows neither its revision nor
   * its digest (the deploy builds it without GIT_SHA). prod requires both.
   */
  image: { code_sha: string; digest: string } | null;
  inputs: Record<string, string>;
  as_of: string;
  as_of_inputs: { event_time: string; tip_as_of: string | null };
  files: Record<string, ReleaseFileEntry>;
  removed: string[];
  gates: ReleaseGateResult[];
  held_themes: string[];
  /** Optional; never part of the served bytes (§3.3). */
  created_at?: string;
  /**
   * #992: present ONLY on a shadow replay run's release (GitHub's promote commit P and
   * its tree, from the pipeline DO's run record). shadow-build and the Publisher refuse
   * any manifest that has it; replay-verdict requires it.
   */
  replay?: { promoted: string; promoted_tree: string };
  /**
   * #947 (design 57 D-57-28): the int8 kernel class of the machine that built
   * the version (the pipeline DO's record of the Container's startup report).
   * A publish/rebuild version on prod needs `x64-vnni`; shadow manifests
   * written before #947 lack it.
   */
  int8_kernel?: ReleaseInt8Kernel;
  /**
   * #1027 (design 57 §19.6 PR-a, D-57-31): `image` = the Container gate ran
   * the image's own code on T's data (the pipeline DO's record of the start
   * body, never the Container's word). Absent = the tree form.
   */
  gate_code?: "image";
  /**
   * #1027 (review M1): with `gate_code` only (and always with it) — the
   * sha256 of the image's code record the wrapper confirmed to the pipeline
   * DO before the gate phase.
   */
  gate_code_record?: string;
}

/** #947: the int8 kernel classes (#902) plus `unknown`. */
export const RELEASE_INT8_KERNELS = ["x64-vnni", "x64-maddubs", "unknown"] as const;
export type ReleaseInt8Kernel = (typeof RELEASE_INT8_KERNELS)[number];

// ---------------------------------------------------------------- keys / ids

function stamp(at: Date): string {
  return `${at.toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

/** `v-<YYYYMMDDTHHMMSSZ>-<6 hex>`. */
export function makeVersionId(createdAt: Date, entropyHex: string): string {
  if (!/^[0-9a-f]{6}$/.test(entropyHex)) throw new TypeError("entropy must be 6 lowercase hex");
  return `v-${stamp(createdAt)}-${entropyHex}`;
}

/** `releases/<channel>/<UTC time>-<version id>.json` (append-only, §3.2). */
export function manifestKey(channel: ReleaseChannel, createdAt: Date, versionId: string): string {
  if (!VERSION_ID_RE.test(versionId)) throw new TypeError(`bad version id: ${versionId}`);
  return `releases/${channel}/${stamp(createdAt)}-${versionId}.json`;
}

/** Parses a manifest key back into its parts, or null. */
export function parseManifestKey(
  key: string,
): { channel: ReleaseChannel; stamp: string; versionId: string } | null {
  const m =
    /^releases\/(prod|shadow)\/([0-9]{8}T[0-9]{6}Z)-(v-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6})\.json$/.exec(
      key,
    );
  if (!m || !STAMP_RE.test(m[2]!)) return null;
  return { channel: m[1] as ReleaseChannel, stamp: m[2]!, versionId: m[3]! };
}

/** `objects/sha256/<64 hex>`. */
export function objectKey(sha256: string): string {
  if (!SHA256_RE.test(sha256)) throw new TypeError(`bad sha256: ${sha256}`);
  return `objects/sha256/${sha256}`;
}

// ------------------------------------------------------------- file entries

/** Git blob id of `bytes` (`git hash-object`). */
export function gitBlobSha(bytes: Uint8Array): string {
  const h = createHash("sha1");
  h.update(`blob ${bytes.byteLength}\0`);
  h.update(bytes);
  return h.digest("hex");
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function fileEntry(path: string, bytes: Uint8Array): ReleaseFileEntry {
  if (!isServedPath(path)) throw new TypeError(`not a served path: ${path}`);
  if (bytes.byteLength > SERVED_MAX_FILE_BYTES) {
    throw new RangeError(`${path} is ${bytes.byteLength} bytes (cap ${SERVED_MAX_FILE_BYTES})`);
  }
  return {
    sha256: sha256Hex(bytes),
    size: bytes.byteLength,
    git_blob: gitBlobSha(bytes),
    content_type: contentTypeFor(path),
  };
}

/** Code-point order (locale-independent), the repo's canonical sort. */
export function codepointSort(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** `files` of a served file map, keys sorted. */
export function describeFiles(
  files: ReadonlyMap<string, Uint8Array>,
): Record<string, ReleaseFileEntry> {
  const out: Record<string, ReleaseFileEntry> = {};
  for (const path of codepointSort(files.keys())) out[path] = fileEntry(path, files.get(path)!);
  return out;
}

/** §3.3 `removed`: paths of the parent version that this version lacks (sorted). */
export function removedPaths(
  parentPaths: Iterable<string>,
  files: { [path: string]: unknown },
): string[] {
  const out = new Set<string>();
  for (const path of parentPaths) if (!Object.hasOwn(files, path)) out.add(path);
  return codepointSort(out);
}

// -------------------------------------------------------------- canonical

/** Canonical key order of a manifest (stable bytes for the same content). */
export function canonicalManifest(m: ReleaseManifest): ReleaseManifest {
  const files: Record<string, ReleaseFileEntry> = {};
  for (const path of codepointSort(Object.keys(m.files))) {
    const f = m.files[path]!;
    files[path] = {
      sha256: f.sha256,
      size: f.size,
      git_blob: f.git_blob,
      content_type: f.content_type,
    };
  }
  const inputs: Record<string, string> = {};
  for (const path of codepointSort(Object.keys(m.inputs))) inputs[path] = m.inputs[path]!;
  return {
    schema: m.schema,
    channel: m.channel,
    version_id: m.version_id,
    parent_version_id: m.parent_version_id,
    kind: m.kind,
    queue_item_id: m.queue_item_id,
    request_id: m.request_id,
    base_tip: m.base_tip,
    data_commit: m.data_commit,
    publisher_commit: m.publisher_commit,
    build_epoch: m.build_epoch,
    image: m.image === null ? null : { code_sha: m.image.code_sha, digest: m.image.digest },
    inputs,
    as_of: m.as_of,
    as_of_inputs: { event_time: m.as_of_inputs.event_time, tip_as_of: m.as_of_inputs.tip_as_of },
    files,
    removed: [...m.removed],
    gates: m.gates.map((g) => ({ id: g.id, result: g.result, ms: g.ms })),
    held_themes: [...m.held_themes],
    ...(m.created_at !== undefined ? { created_at: m.created_at } : {}),
    ...(m.replay !== undefined
      ? { replay: { promoted: m.replay.promoted, promoted_tree: m.replay.promoted_tree } }
      : {}),
    ...(m.int8_kernel !== undefined ? { int8_kernel: m.int8_kernel } : {}),
    ...(m.gate_code !== undefined ? { gate_code: m.gate_code } : {}),
    ...(m.gate_code_record !== undefined ? { gate_code_record: m.gate_code_record } : {}),
  };
}

export function serializeManifest(m: ReleaseManifest): string {
  return `${JSON.stringify(canonicalManifest(m), null, 2)}\n`;
}

// -------------------------------------------------------------- validation

export type ValidationResult =
  | { ok: true; manifest: ReleaseManifest }
  | { ok: false; errors: string[] };

const TOP_KEYS = new Set([
  "schema",
  "channel",
  "version_id",
  "parent_version_id",
  "kind",
  "queue_item_id",
  "request_id",
  "base_tip",
  "data_commit",
  "publisher_commit",
  "build_epoch",
  "image",
  "inputs",
  "as_of",
  "as_of_inputs",
  "files",
  "removed",
  "gates",
  "held_themes",
  "created_at",
  "replay",
  "int8_kernel",
  "gate_code",
  "gate_code_record",
]);
const OPTIONAL_KEYS = new Set([
  "created_at",
  "replay",
  "int8_kernel",
  "gate_code",
  "gate_code_record",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isSortedUnique(values: readonly string[]): boolean {
  for (let i = 1; i < values.length; i += 1) if (!(values[i - 1]! < values[i]!)) return false;
  return true;
}

function safeEpoch(value: string): number | null {
  try {
    return epochSecond(value);
  } catch {
    return null;
  }
}

/** Structural + semantic check of a parsed manifest (§3.3, §3.4). */
export function validateManifest(value: unknown): ValidationResult {
  const errors: string[] = [];
  const err = (msg: string) => errors.push(msg);
  if (!isRecord(value)) return { ok: false, errors: ["manifest is not an object"] };
  for (const key of Object.keys(value)) if (!TOP_KEYS.has(key)) err(`unknown key ${key}`);
  for (const key of TOP_KEYS) {
    if (!OPTIONAL_KEYS.has(key) && !Object.hasOwn(value, key)) err(`missing key ${key}`);
  }
  const v = value as Record<string, unknown>;
  if (v.schema !== RELEASE_SCHEMA) err(`schema must be ${RELEASE_SCHEMA}`);
  if (!RELEASE_CHANNELS.includes(v.channel as ReleaseChannel))
    err("channel must be prod or shadow");
  if (typeof v.version_id !== "string" || !VERSION_ID_RE.test(v.version_id)) err("bad version_id");
  if (
    v.parent_version_id !== null &&
    (typeof v.parent_version_id !== "string" || !VERSION_ID_RE.test(v.parent_version_id))
  ) {
    err("bad parent_version_id");
  }
  if (v.parent_version_id !== null && v.parent_version_id === v.version_id) {
    err("parent_version_id equals version_id");
  }
  if (!RELEASE_KINDS.includes(v.kind as ReleaseJobKind)) err("bad kind");
  if (typeof v.queue_item_id !== "string" || v.queue_item_id === "") err("bad queue_item_id");
  if (v.request_id !== null && (typeof v.request_id !== "string" || v.request_id === "")) {
    err("bad request_id");
  }
  if (v.kind === "publish" && (typeof v.request_id !== "string" || v.request_id === "")) {
    err("a publish version needs its request_id");
  }
  for (const key of ["base_tip", "data_commit"] as const) {
    if (typeof v[key] !== "string" || !SHA1_RE.test(v[key] as string)) err(`bad ${key}`);
  }
  if (v.publisher_commit !== null) {
    if (typeof v.publisher_commit !== "string" || !SHA1_RE.test(v.publisher_commit)) {
      err("bad publisher_commit");
    } else if (v.data_commit !== v.publisher_commit) {
      err("data_commit must be the publisher commit when the Publisher committed");
    }
  } else if (v.data_commit !== v.base_tip) {
    err("data_commit must be base_tip when the Publisher did not commit");
  }
  if (!Number.isSafeInteger(v.build_epoch) || (v.build_epoch as number) < 0) err("bad build_epoch");
  if (v.image === null) {
    if (v.channel !== "shadow") err("image may be null only on the shadow channel");
  } else if (
    !isRecord(v.image) ||
    typeof v.image.code_sha !== "string" ||
    !SHA1_RE.test(v.image.code_sha) ||
    typeof v.image.digest !== "string" ||
    !DIGEST_RE.test(v.image.digest) ||
    Object.keys(v.image).length !== 2
  ) {
    err("bad image");
  }
  if (!isRecord(v.inputs)) err("bad inputs");
  else {
    for (const [path, sha] of Object.entries(v.inputs)) {
      if (!CONFIG_INPUT_RE.test(path) || path.split("/").some((p) => p === ".." || p === ".")) {
        err(`bad input path ${path}`);
      }
      if (typeof sha !== "string" || !SHA1_RE.test(sha)) err(`bad input blob for ${path}`);
    }
  }

  // §3.4: as_of = max(event_time, tip_as_of), compared in whole seconds.
  const asOk = typeof v.as_of === "string" && AS_OF_RE.test(v.as_of);
  if (!asOk) err("bad as_of");
  const ai = v.as_of_inputs;
  if (
    !isRecord(ai) ||
    Object.keys(ai).length !== 2 ||
    typeof ai.event_time !== "string" ||
    !AS_OF_RE.test(ai.event_time) ||
    !(
      ai.tip_as_of === null ||
      (typeof ai.tip_as_of === "string" && safeEpoch(ai.tip_as_of) !== null)
    )
  ) {
    err("bad as_of_inputs");
  } else if (asOk) {
    const eventSec = epochSecond(ai.event_time as string);
    const tipSec = ai.tip_as_of === null ? null : epochSecond(ai.tip_as_of as string);
    const expected = tipSec !== null && tipSec > eventSec ? tipSec : eventSec;
    if (epochSecond(v.as_of as string) !== expected) {
      err("as_of is not max(event_time, tip_as_of)");
    }
    if (
      v.kind !== "publish" &&
      ai.tip_as_of !== null &&
      epochSecond(ai.event_time as string) !== tipSec
    ) {
      err("a non-publish version's event_time is the tip's as_of");
    }
  }

  const filePaths: string[] = [];
  if (!isRecord(v.files)) err("bad files");
  else {
    for (const [path, entry] of Object.entries(v.files)) {
      filePaths.push(path);
      if (!isServedPath(path)) {
        err(`files has a path outside P: ${path}`);
        continue;
      }
      if (
        !isRecord(entry) ||
        Object.keys(entry).length !== 4 ||
        typeof entry.sha256 !== "string" ||
        !SHA256_RE.test(entry.sha256) ||
        !Number.isSafeInteger(entry.size) ||
        (entry.size as number) < 0 ||
        (entry.size as number) > SERVED_MAX_FILE_BYTES ||
        typeof entry.git_blob !== "string" ||
        !SHA1_RE.test(entry.git_blob) ||
        entry.content_type !== contentTypeFor(path)
      ) {
        err(`bad file entry ${path}`);
      }
    }
    for (const agg of AGGREGATE_PATHS) {
      if (!Object.hasOwn(v.files, agg)) err(`files lacks the aggregate ${agg}`);
    }
  }
  if (!Array.isArray(v.removed) || v.removed.some((p) => typeof p !== "string")) err("bad removed");
  else {
    const removed = v.removed as string[];
    if (!isSortedUnique(removed)) err("removed must be sorted and unique");
    for (const path of removed) {
      if (!isServedPath(path)) err(`removed has a path outside P: ${path}`);
      if (isRecord(v.files) && Object.hasOwn(v.files, path))
        err(`${path} is both served and removed`);
    }
  }
  if (!Array.isArray(v.gates)) err("bad gates");
  else {
    for (const g of v.gates) {
      if (
        !isRecord(g) ||
        Object.keys(g).length !== 3 ||
        typeof g.id !== "string" ||
        g.id === "" ||
        (g.result !== "passed" && g.result !== "failed") ||
        !Number.isSafeInteger(g.ms) ||
        (g.ms as number) < 0
      ) {
        err("bad gate entry");
      }
    }
  }
  if (
    !Array.isArray(v.held_themes) ||
    v.held_themes.some((s) => typeof s !== "string" || !SLUG_RE.test(s))
  ) {
    err("bad held_themes");
  } else if (!isSortedUnique(v.held_themes as string[])) {
    err("held_themes must be sorted and unique");
  }
  if (
    v.created_at !== undefined &&
    (typeof v.created_at !== "string" || !ISO_LOOSE_RE.test(v.created_at))
  ) {
    err("bad created_at");
  }
  if (v.replay !== undefined) {
    const r = v.replay;
    if (
      !isRecord(r) ||
      Object.keys(r).length !== 2 ||
      typeof r.promoted !== "string" ||
      !/^[0-9a-f]{40}$/.test(r.promoted) ||
      typeof r.promoted_tree !== "string" ||
      !/^[0-9a-f]{40}$/.test(r.promoted_tree)
    )
      err("bad replay");
    else if (v.channel !== "shadow" || v.kind !== "publish") err("replay only on a shadow publish");
  }
  // #947: a computed (publish/rebuild) prod version comes from an x64-vnni build only.
  if (
    v.int8_kernel !== undefined &&
    !(RELEASE_INT8_KERNELS as readonly unknown[]).includes(v.int8_kernel)
  )
    err("bad int8_kernel");
  else if (
    v.channel === "prod" &&
    (v.kind === "publish" || v.kind === "rebuild") &&
    v.int8_kernel !== "x64-vnni"
  )
    err("a prod publish/rebuild version needs int8_kernel x64-vnni");
  // #1027: the code form is written only as `image` (absent = the tree form).
  if (v.gate_code !== undefined && v.gate_code !== "image") err("bad gate_code");
  // #1027 (review M1): the confirmed record digest goes with `image`, never alone.
  if (
    v.gate_code_record !== undefined &&
    (typeof v.gate_code_record !== "string" || !/^[0-9a-f]{64}$/.test(v.gate_code_record))
  )
    err("bad gate_code_record");
  if ((v.gate_code === undefined) !== (v.gate_code_record === undefined))
    err("gate_code and gate_code_record go together");
  return errors.length === 0
    ? { ok: true, manifest: v as unknown as ReleaseManifest }
    : { ok: false, errors };
}

/** Parses manifest bytes and validates them. */
export function parseManifest(bytes: Uint8Array | string): ValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8"));
  } catch (e) {
    return { ok: false, errors: [`manifest is not JSON: ${(e as Error).message}`] };
  }
  return validateManifest(parsed);
}

// ----------------------------------------------------- repair condition 4

/** The DO's `versions` row fields the manifest must agree with (§4.1). */
export interface VersionRow {
  version_id: string;
  channel: ReleaseChannel;
  data_commit: string;
  build_epoch: number;
  manifest_key: string | null;
}

/** Read access to the private R2 bucket (injected; the real one is R2). */
export interface ManifestStore {
  get(key: string): Promise<Uint8Array | null>;
  /** True when `objects/sha256/<sha256>` exists. */
  hasObject(sha256: string): Promise<boolean>;
}

export interface RepairCheck {
  ok: boolean;
  reasons: string[];
  manifest?: ReleaseManifest;
}

/**
 * §4.3 condition 4 (N1): V's manifest is in R2, passes validation, agrees
 * with the DO row (`version_id`, `channel`, `data_commit`, `build_epoch`,
 * and the key itself), and every `files` object exists. Any failure means
 * "do not flip; mark superseded and enqueue a rebuild".
 */
export async function checkRepairManifest(
  row: VersionRow,
  store: ManifestStore,
): Promise<RepairCheck> {
  if (row.manifest_key === null) return { ok: false, reasons: ["version has no manifest_key"] };
  const keyParts = parseManifestKey(row.manifest_key);
  if (keyParts === null)
    return { ok: false, reasons: [`malformed manifest_key ${row.manifest_key}`] };
  const reasons: string[] = [];
  if (keyParts.versionId !== row.version_id) reasons.push("manifest_key names another version");
  if (keyParts.channel !== row.channel) reasons.push("manifest_key names another channel");
  let bytes: Uint8Array | null;
  try {
    bytes = await store.get(row.manifest_key);
  } catch (e) {
    return { ok: false, reasons: [...reasons, `manifest read failed: ${(e as Error).message}`] };
  }
  if (bytes === null) return { ok: false, reasons: [...reasons, "manifest is missing from R2"] };
  const parsed = parseManifest(bytes);
  if (!parsed.ok)
    return { ok: false, reasons: [...reasons, ...parsed.errors.map((e) => `invalid: ${e}`)] };
  const m = parsed.manifest;
  if (m.version_id !== row.version_id) reasons.push("version_id differs from the DO row");
  if (m.channel !== row.channel) reasons.push("channel differs from the DO row");
  if (m.data_commit !== row.data_commit) reasons.push("data_commit differs from the DO row");
  if (m.build_epoch !== row.build_epoch) reasons.push("build_epoch differs from the DO row");
  const shas = new Set(Object.values(m.files).map((f) => f.sha256));
  for (const sha of codepointSort(shas)) {
    let present: boolean;
    try {
      present = await store.hasObject(sha);
    } catch (e) {
      reasons.push(`object check failed for ${sha}: ${(e as Error).message}`);
      continue;
    }
    if (!present) reasons.push(`object ${sha} is missing from R2`);
  }
  return reasons.length === 0
    ? { ok: true, reasons, manifest: m }
    : { ok: false, reasons, manifest: m };
}
