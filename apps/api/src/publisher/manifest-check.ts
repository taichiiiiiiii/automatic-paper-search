/**
 * design 57 §4.3 condition 4 (N1) as the DO evaluates it: the version's
 * manifest is in R2, parses, is a `paperpilot-release-v1` manifest that
 * agrees with the DO's `versions` row, and every object it names exists —
 * otherwise a flip would make the Function 404 every path.
 *
 * R2 is reached only through the injected `ReleaseReader` (#961: built from
 * the Worker's `RELEASES_BUCKET` binding by `releaseReaderFromBucket`;
 * without a binding the DO has no reader and this check fails closed, so
 * nothing is ever repaired or rolled back onto).
 * The Workflow additionally runs the full validator of
 * apps/pipeline/src/release/version/manifest.ts on its read-back (§5.1
 * step 9); this subset is what the DO itself can re-check cheaply.
 */

import {
  isServedRepoPath,
  SERVED_EXACT_PATHS,
  servedFilesDigestText,
} from "@paperpilot/core/served-paths";
import { type Channel, type ManifestCheck, type VersionRow, validManifestKey } from "./rules.js";

export interface ReleaseReader {
  /** Bytes of `releases/...json`, or null when the key does not exist. */
  getText(key: string): Promise<string | null>;
  /** True when `objects/sha256/<sha256>` exists. */
  hasObject(sha256: string): Promise<boolean>;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

/** Key prefix of the content-addressed objects (design 57 §3.2). */
export const RELEASE_OBJECT_PREFIX = "objects/sha256/";

/**
 * The Publisher DO's manifest reader (§4.3 condition 4) over the R2 binding
 * `RELEASES_BUCKET` (stage 3: the private shadow bucket). Null without one:
 * the check fails closed, as before #961.
 */
export function releaseReaderFromBucket(bucket: unknown): ReleaseReader | null {
  if (
    typeof bucket !== "object" ||
    bucket === null ||
    typeof (bucket as ReleaseReaderBucket).get !== "function" ||
    typeof (bucket as ReleaseReaderBucket).head !== "function"
  )
    return null;
  const b = bucket as ReleaseReaderBucket;
  return {
    getText: async (key) => {
      const o = await b.get(key);
      return o === null ? null : o.text();
    },
    hasObject: async (sha) => {
      if (!SHA256_RE.test(sha)) return false;
      return (await b.head(`${RELEASE_OBJECT_PREFIX}${sha}`)) !== null;
    },
  };
}

/**
 * #963 4: the env binding of each channel's private release bucket. The
 * shadow channel keeps the pipeline's shadow bucket (stage 3); the prod
 * channel has its own bucket that only the production Worker binds
 * (wrangler.jsonc), so neither the pipeline Worker nor its Container can put
 * or delete a prod release. Never fall back from one channel to the other.
 */
export const RELEASE_BUCKET_BINDING: Readonly<
  Record<Channel, "RELEASES_BUCKET" | "PROD_RELEASES_BUCKET">
> = Object.freeze({ shadow: "RELEASES_BUCKET", prod: "PROD_RELEASES_BUCKET" });

/** #963 4: the channel's release bucket binding from the env (undefined when unbound). */
export function releaseBucketOf(
  env: Partial<Record<"RELEASES_BUCKET" | "PROD_RELEASES_BUCKET", unknown>> | undefined,
  channel: Channel,
): unknown {
  return env?.[RELEASE_BUCKET_BINDING[channel]];
}

/** The read side of an R2 bucket binding the reader needs. */
export interface ReleaseReaderBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  head(key: string): Promise<unknown | null>;
}

/**
 * #884: sha256 (hex) of `servedFilesDigestText(files)` with WebCrypto — the
 * same digest the gate writes as `files_sha256` (node:crypto there).
 */
export async function filesDigest(files: Readonly<Record<string, string>>): Promise<string> {
  const bytes = new TextEncoder().encode(servedFilesDigestText(files));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * #947 (design 57 D-57-28): the int8 kernel classes a release manifest may
 * name (pipeline run-kernel.ts; `unknown` = the Container could not classify
 * its CPU). A run that reported nothing writes no key at all (#1015 2);
 * manifests written between #947 and #1015 carry `unknown` for that case too.
 */
export const MANIFEST_INT8_KERNELS = ["x64-vnni", "x64-maddubs", "unknown"] as const;
/** The only class whose computed embeddings may be published (#905 ★D). */
export const PUBLISHABLE_INT8_KERNEL = "x64-vnni";

/** Job kinds whose version carries embeddings computed by its build. */
export const EMBEDDING_KINDS: ReadonlySet<string> = new Set(["publish", "rebuild"]);

export type Int8KernelProblem =
  | "int8_kernel_unrecorded"
  | "int8_kernel_unknown"
  | "int8_kernel_not_vnni"
  | "int8_kernel_invalid";

/**
 * #947: why a version that carries computed embeddings may not be published
 * for its manifest's `int8_kernel` (null = it may). `absent` says what a
 * manifest written before #947 (no `int8_kernel` key) gets: `accept` keeps
 * the shadow history readable (repair, rollback onto, re-check of versions
 * registered earlier), `refuse` is production and every new commit
 * (`int8_kernel_unrecorded`).
 */
export function int8KernelProblem(
  m: Record<string, unknown>,
  absent: "accept" | "refuse",
): Int8KernelProblem | null {
  if (!Object.hasOwn(m, "int8_kernel"))
    return absent === "accept" ? null : "int8_kernel_unrecorded";
  const k = m.int8_kernel;
  if (typeof k !== "string" || !(MANIFEST_INT8_KERNELS as readonly string[]).includes(k))
    return "int8_kernel_invalid";
  if (k === PUBLISHABLE_INT8_KERNEL) return null;
  return k === "unknown" ? "int8_kernel_unknown" : "int8_kernel_not_vnni";
}

export async function checkVersionManifest(
  row: Pick<
    VersionRow,
    "version_id" | "channel" | "kind" | "data_commit" | "build_epoch" | "manifest_key"
  >,
  reader: ReleaseReader | null,
): Promise<ManifestCheck> {
  if (reader === null) return { ok: false, reasons: ["no release reader (R2 is not bound)"] };
  if (row.manifest_key === null) return { ok: false, reasons: ["version has no manifest_key"] };
  if (!validManifestKey(row.manifest_key, row as VersionRow)) {
    return { ok: false, reasons: [`manifest_key does not name ${row.channel}/${row.version_id}`] };
  }
  let text: string | null;
  try {
    text = await reader.getText(row.manifest_key);
  } catch (e) {
    return { ok: false, reasons: [`manifest read failed: ${(e as Error).message}`] };
  }
  if (text === null) return { ok: false, reasons: ["manifest is missing from R2"] };
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    return { ok: false, reasons: ["manifest is not JSON"] };
  }
  if (!isRecord(m)) return { ok: false, reasons: ["manifest is not an object"] };
  const reasons: string[] = [];
  if (m.schema !== "paperpilot-release-v1") reasons.push("schema is not paperpilot-release-v1");
  if (m.version_id !== row.version_id) reasons.push("version_id differs from the DO row");
  if (m.channel !== row.channel) reasons.push("channel differs from the DO row");
  if (m.data_commit !== row.data_commit) reasons.push("data_commit differs from the DO row");
  if (m.build_epoch !== row.build_epoch) reasons.push("build_epoch differs from the DO row");
  // #992: a replay run's release is a measurement, never a version.
  if (Object.hasOwn(m, "replay")) reasons.push("a replay release is never registered");
  // #1044: nor a verify run's (how one may count is stage 4's PR-e).
  if (Object.hasOwn(m, "verify")) reasons.push("a verify release is never registered");
  // #947 (D-57-28): a version whose build computed embeddings needs an
  // x64-vnni Container; prod also refuses a manifest from before the field
  // (shadow keeps reading its history). Other kinds compute none: only the
  // field's shape is checked.
  if (EMBEDDING_KINDS.has(row.kind)) {
    const k = int8KernelProblem(m, row.channel === "prod" ? "refuse" : "accept");
    if (k !== null) reasons.push(k);
  } else if (int8KernelProblem(m, "accept") === "int8_kernel_invalid")
    reasons.push("int8_kernel_invalid");
  const shas = new Set<string>();
  const byPath: Record<string, string> = {};
  if (!isRecord(m.files) || Object.keys(m.files).length === 0)
    reasons.push("files is empty or missing");
  else {
    for (const [path, entry] of Object.entries(m.files)) {
      if (!isServedRepoPath(path)) reasons.push(`files has a path outside P: ${path}`);
      const sha = isRecord(entry) ? entry.sha256 : undefined;
      if (typeof sha !== "string" || !SHA256_RE.test(sha)) reasons.push(`bad sha256 for ${path}`);
      else {
        shas.add(sha);
        byPath[path] = sha;
      }
    }
    for (const agg of SERVED_EXACT_PATHS) {
      if (!Object.hasOwn(m.files, agg)) reasons.push(`files lacks ${agg}`);
    }
  }
  if (reasons.length > 0) return { ok: false, reasons };
  // #884: what `prepare_commit` compares with the verdict's `files_sha256`.
  const files_sha256 = await filesDigest(byPath);
  for (const sha of [...shas].sort()) {
    let present = false;
    try {
      present = await reader.hasObject(sha);
    } catch (e) {
      reasons.push(`object check failed for ${sha}: ${(e as Error).message}`);
      continue;
    }
    if (!present) reasons.push(`object ${sha} is missing from R2`);
  }
  return { ok: reasons.length === 0, reasons, files_sha256 };
}
