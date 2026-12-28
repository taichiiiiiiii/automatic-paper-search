/**
 * #884: the Container gate's request and names, without the gate itself
 * (`containerGate.ts` imports release/gate; the run wrapper loads that only
 * for a run started with `gate`, so a plain run starts as fast as before).
 */

/** Set by the pipeline Durable Object for a start with `gate` (apps/api
 * container-env.ts PIPELINE_GATE_TIP_ENV / _TREE_ENV; pinned equal by a test). */
export const RUN_GATE_TIP_ENV = "PAPERPILOT_RUN_GATE_TIP";
export const RUN_GATE_TREE_ENV = "PAPERPILOT_RUN_GATE_TREE";
/**
 * #921: the overlap switch (apps/api container-env.ts PIPELINE_GATE_OVERLAP_ENV;
 * pinned equal by a test). The Durable Object sets it to
 * {@link RUN_GATE_OVERLAP_OFF} for a start whose `gate` has `overlap: false`;
 * the wrapper then fetches and restores T after the CLI (the sequential path,
 * for parity runs and as a kill switch). Unset = overlapped (the default).
 */
export const RUN_GATE_OVERLAP_ENV = "PAPERPILOT_RUN_GATE_OVERLAP";
export const RUN_GATE_OVERLAP_OFF = "off";
/**
 * #921: an overlapped preparation starts this long after the CLI was
 * launched (the CLI loads its model first), and runs tar / git at
 * {@link GATE_PREPARATION_NICE}. T's fetch + restore (~50 s) still ends long
 * before a ~400 s CLI.
 */
export const GATE_PREPARATION_DELAY_MS = 10_000;
export const GATE_PREPARATION_NICE = 10;
/** The public repository whose tarball is T's tree (apps/api egress policy pins the same path). */
export const GATE_REPOSITORY = "taichiiiiiiii/automatic-paper-search";
export const GATE_TARBALL_ORIGIN = "https://codeload.github.com/";
/** develop's source tarball is ~105 MB (2026-12-23); the cap leaves room to grow. */
export const GATE_TARBALL_MAX_BYTES = 768 * 1024 * 1024;
export const GATE_TARBALL_TIMEOUT_MS = 10 * 60_000;
/**
 * #886 review: the unpacked tar stream (gunzip output) is capped before
 * `tar` runs — develop's is ~353 MB (2026-12-23), so a gzip bomb or a
 * runaway tree is refused (`too_large`) instead of filling the disk.
 */
export const GATE_TREE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** #886 review: size check + untar + `git add` / `write-tree` / `commit-tree`, together. */
export const GATE_RESTORE_TIMEOUT_MS = 10 * 60_000;
/**
 * #886 review: every command the gate spawns (T's own CLIs and tests) runs
 * within this budget from the gate's start; a command still running at the
 * deadline is killed and the run reports no verdict (`timed_out`).
 */
export const GATE_RUN_TIMEOUT_MS = 30 * 60_000;
/** One stdout line with the verdict summary. */
export const RUN_GATE_LINE_PREFIX = "PAPERPILOT_RUN_GATE ";
/** The verdict JSON's name in the run's R2 output tree. */
export const RUN_OUTPUT_GATE_FILE = "gate.json";
/**
 * #890: a passing verdict's shadow release over the run-result host (apps/api
 * run-release.ts PIPELINE_RELEASE_OBJECT_PREFIX / _DRAFT_PATH; pinned equal
 * by a test): each served file's bytes, then the manifest's draft.
 */
export const RUN_RELEASE_OBJECT_PREFIX = "/v1/release/object/";
export const RUN_RELEASE_DRAFT_PATH = "/v1/release/draft";
/**
 * #895: the wrapper enters the gate phase (apps/api gate-phase.ts
 * PIPELINE_GATE_PHASE_PATH; pinned equal by a test): POSTed to the
 * run-result host just before runGate; from then on the run's egress
 * refuses the Pacer and every API host. 204 = locked.
 */
export const RUN_GATE_PHASE_PATH = "/v1/phase/gate";
/** #947: the wrapper's startup int8 kernel report (`POST <prefix><class>`, no
 * body), pinned equal to the Worker's run-kernel.ts PIPELINE_KERNEL_PATH_PREFIX. */
export const RUN_KERNEL_PATH_PREFIX = "/v1/kernel/";
/** #1027 (review M1): an image-form wrapper's record digest (`POST <prefix><sha256>`,
 * no body), pinned equal to the Worker's run-code.ts PIPELINE_CODE_PATH_PREFIX. */
export const RUN_CODE_PATH_PREFIX = "/v1/code/";
/** One stdout line with the release upload's counts. */
export const RUN_RELEASE_LINE_PREFIX = "PAPERPILOT_RUN_RELEASE ";
const SHA1_RE = /^[0-9a-f]{40}$/;

/**
 * #921: whether T's fetch + restore overlap the CLI: unset or `on` = yes;
 * anything else (`off`, a typo) = the sequential path (the older, known
 * behaviour is the safe side of a kill switch).
 */
export function gateOverlapEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const v = env[RUN_GATE_OVERLAP_ENV];
  return v === undefined || v === "on";
}

/**
 * #1027 (design 57 §19.6 PR-a, D-57-31): the gate's code form. Set by the
 * pipeline Durable Object only (apps/api container-env.ts
 * PIPELINE_GATE_CODE_ENV / _IMAGE; pinned equal by a test), to
 * {@link RUN_GATE_CODE_IMAGE} for a start whose `gate` has `code: "image"`:
 * every gate command then runs from a copy of the IMAGE's code with only T's
 * `data/` and `schemas/` (containerGateCode.ts). Unset = `tree` (today's
 * form: the commands run T's own code).
 */
export const RUN_GATE_CODE_ENV = "PAPERPILOT_RUN_GATE_CODE";
export const RUN_GATE_CODE_IMAGE = "image";

/** #1027: the form a run asked for; `invalid` = any other value (no verdict, `usage`). */
export type GateCodeRequest = "tree" | "image" | "invalid";

/**
 * #1027: unset = `tree`; exactly `image` = `image`; anything else is
 * `invalid` — never a silent fall back to the tree form (the image form is
 * the protected one, so a typo must not run T's code).
 */
export function gateCodeRequest(
  env: Readonly<Record<string, string | undefined>>,
): GateCodeRequest {
  const v = env[RUN_GATE_CODE_ENV];
  if (v === undefined) return "tree";
  return v === RUN_GATE_CODE_IMAGE ? "image" : "invalid";
}

/** The run's gate request from env, or null (no gate). */
export function gateRequest(
  env: Readonly<Record<string, string | undefined>>,
): { tip: string; tree: string } | null {
  const tip = env[RUN_GATE_TIP_ENV];
  const tree = env[RUN_GATE_TREE_ENV];
  if (typeof tip !== "string" || typeof tree !== "string") return null;
  if (!SHA1_RE.test(tip) || !SHA1_RE.test(tree)) return null;
  return { tip, tree };
}

/**
 * #968 (design 57 §12 PR8e-3c): the ingest form of the Container gate. Set
 * by the pipeline Durable Object only (apps/api container-env.ts
 * PIPELINE_GATE_MODE_ENV / _CURSOR_ENV / _CURSOR_TREE_ENV; pinned equal by a
 * test), for a start whose `gate` has `mode: "ingest"`. The wrapper then
 * runs NO theme CLI: it fetches the cursor's and T's tarballs, checks both
 * trees, and gates T in the ingest form with base = cursor.
 */
export const RUN_GATE_MODE_ENV = "PAPERPILOT_RUN_GATE_MODE";
export const RUN_GATE_MODE_INGEST = "ingest";
export const RUN_GATE_CURSOR_ENV = "PAPERPILOT_RUN_GATE_CURSOR";
export const RUN_GATE_CURSOR_TREE_ENV = "PAPERPILOT_RUN_GATE_CURSOR_TREE";

/** #968: T, its tree, and the Publisher's cursor (base = cursor <= T) with its tree. */
export interface IngestGateRequest {
  tip: string;
  tree: string;
  cursor: string;
  cursorTree: string;
}

/**
 * #968: the run's ingest request from env. `null` = not an ingest run (no
 * mode set). An ingest mode with a missing or malformed tip / tree / cursor
 * is `"invalid"`: the wrapper reports `usage` and gates nothing (it never
 * falls back to a theme build).
 */
export function ingestGateRequest(
  env: Readonly<Record<string, string | undefined>>,
): IngestGateRequest | "invalid" | null {
  const mode = env[RUN_GATE_MODE_ENV];
  if (mode === undefined) return null;
  // #992: the replay form is its own request (replayGateRequest).
  if (mode === RUN_GATE_MODE_REPLAY) return null;
  // #1044: so is the verify form (verifyGateRequest).
  if (mode === RUN_GATE_MODE_VERIFY) return null;
  // #1052: and the candidate form (candidateGateRequest: a theme build, no gate).
  if (mode === RUN_GATE_MODE_CANDIDATE) return null;
  if (mode !== RUN_GATE_MODE_INGEST) return "invalid";
  const base = gateRequest(env);
  const cursor = env[RUN_GATE_CURSOR_ENV];
  const cursorTree = env[RUN_GATE_CURSOR_TREE_ENV];
  if (base === null || typeof cursor !== "string" || typeof cursorTree !== "string")
    return "invalid";
  if (!SHA1_RE.test(cursor) || !SHA1_RE.test(cursorTree)) return "invalid";
  if (cursor === base.tip && cursorTree !== base.tree) return "invalid";
  return { tip: base.tip, tree: base.tree, cursor, cursorTree };
}

/**
 * #992 (design 57 §5.6, D-57-24): the REPLAY form of the Container gate. Set
 * by the pipeline Durable Object only (apps/api container-env.ts
 * PIPELINE_GATE_MODE_ENV = `replay`, PIPELINE_GATE_PROMOTED_ENV /
 * _PROMOTED_TREE_ENV; pinned equal by a test), for a start whose `gate` has
 * `mode: "replay"`. The wrapper runs NO theme CLI: it fetches T = P^ (the
 * gate's `tip`) and GitHub's promote commit P (`promoted`), checks both trees,
 * takes P^..P's theme-directory files (P's bytes) as the candidate and gates
 * it in the publish form on T, with P's quality-table `as_of` as the event
 * time. The verdict is T's (tip = base = P^), like any publish-form run.
 */
export const RUN_GATE_MODE_REPLAY = "replay";
export const RUN_GATE_PROMOTED_ENV = "PAPERPILOT_RUN_GATE_PROMOTED";
export const RUN_GATE_PROMOTED_TREE_ENV = "PAPERPILOT_RUN_GATE_PROMOTED_TREE";

/** #992: T = P^ (the publish form's base) with its tree, and GitHub's promote commit P with its tree. */
export interface ReplayGateRequest {
  tip: string;
  tree: string;
  promoted: string;
  promotedTree: string;
}

/**
 * #992: the run's replay request from env. `null` = not a replay run. A
 * replay mode with a missing or malformed id, or P = T, is `"invalid"`: the
 * wrapper reports `usage` and gates nothing (it never falls back to a theme
 * build).
 */
export function replayGateRequest(
  env: Readonly<Record<string, string | undefined>>,
): ReplayGateRequest | "invalid" | null {
  if (env[RUN_GATE_MODE_ENV] !== RUN_GATE_MODE_REPLAY) return null;
  const base = gateRequest(env);
  const promoted = env[RUN_GATE_PROMOTED_ENV];
  const promotedTree = env[RUN_GATE_PROMOTED_TREE_ENV];
  if (base === null || typeof promoted !== "string" || typeof promotedTree !== "string")
    return "invalid";
  if (!SHA1_RE.test(promoted) || !SHA1_RE.test(promotedTree)) return "invalid";
  if (promoted === base.tip || promotedTree === base.tree) return "invalid";
  return { tip: base.tip, tree: base.tree, promoted, promotedTree };
}

/**
 * #1044 (design 57 §19.6 PR-d, D-57-31): the VERIFY form. Set by the pipeline
 * Durable Object only (apps/api container-env.ts PIPELINE_GATE_MODE_ENV =
 * `verify`; pinned equal by a test), for a start whose `gate` has
 * `mode: "verify"` — always with `code: "image"`. The wrapper runs NO theme
 * CLI and never learns which run it re-checks: it GETs that run's release
 * manifest and each candidate object from the run-result host
 * ({@link RUN_VERIFY_MANIFEST_PATH}, {@link RUN_VERIFY_OBJECT_PREFIX}; the
 * Worker serves only what the DO pinned at the start), fetches T, takes the
 * theme files whose bytes differ from T's as the candidate and gates it in
 * the publish form on T with the image's code, at the source's event time.
 */
export const RUN_GATE_MODE_VERIFY = "verify";
/** #1044: apps/api run-verify.ts PIPELINE_VERIFY_MANIFEST_PATH / _OBJECT_PREFIX (pinned equal by a test). */
export const RUN_VERIFY_MANIFEST_PATH = "/v1/verify/manifest";
export const RUN_VERIFY_OBJECT_PREFIX = "/v1/verify/object/";
/** One stdout line per verify run (counts, hex ids and the event time only). */
export const RUN_VERIFY_LINE_PREFIX = "PAPERPILOT_RUN_VERIFY ";

/**
 * #1044 (prefetch): set by the DO (apps/api container-env.ts
 * PIPELINE_GATE_VERIFY_PREFETCH_ENV = `on`, pinned equal by a test) when V was
 * started together with A: the wrapper fetches and restores T FIRST, then
 * polls {@link RUN_VERIFY_MANIFEST_PATH} while it answers 202 (A's release
 * does not exist yet). Any other value = the first-half order (manifest first).
 */
export const RUN_GATE_VERIFY_PREFETCH_ENV = "PAPERPILOT_RUN_GATE_VERIFY_PREFETCH";
export const RUN_GATE_VERIFY_PREFETCH_ON = "on";

/**
 * #1052 (design 57 §19.7.4): set by the DO (apps/api container-env.ts
 * PIPELINE_GATE_VERIFY_SOURCE_ENV = `candidate`, pinned equal by a test) when
 * V gates A's UNGATED candidate (`paperpilot-candidate-v1`) instead of
 * re-checking A's release: the candidate is A's theme files exactly as A's
 * own gate would have taken them (one theme directory, its 1–4 files), the
 * allowed path is that directory, and V's verdict is the only one. Any other
 * value = a release source (the #1044 forms).
 */
export const RUN_GATE_VERIFY_SOURCE_ENV = "PAPERPILOT_RUN_GATE_VERIFY_SOURCE";
export const RUN_GATE_VERIFY_SOURCE_CANDIDATE = "candidate";

/** #1044: T and its tree (the source run is the DO's, never named here). */
export interface VerifyGateRequest {
  tip: string;
  tree: string;
  /** #1044 (prefetch): T first, then wait for the source (absent = the first half). */
  prefetch?: true;
  /** #1052: the source is A's ungated candidate (absent = A's release). */
  source?: "candidate";
}

/**
 * #1044: the run's verify request from env. `null` = not a verify run. A
 * verify mode with a missing or malformed T, or without the image form, is
 * `"invalid"`: the wrapper reports `usage` and gates nothing (never a theme
 * build, never T's own code).
 */
export function verifyGateRequest(
  env: Readonly<Record<string, string | undefined>>,
): VerifyGateRequest | "invalid" | null {
  if (env[RUN_GATE_MODE_ENV] !== RUN_GATE_MODE_VERIFY) return null;
  const base = gateRequest(env);
  if (base === null || gateCodeRequest(env) !== "image") return "invalid";
  const req: VerifyGateRequest =
    env[RUN_GATE_VERIFY_PREFETCH_ENV] === RUN_GATE_VERIFY_PREFETCH_ON
      ? { tip: base.tip, tree: base.tree, prefetch: true }
      : { tip: base.tip, tree: base.tree };
  // #1052: only the exact value names the candidate source.
  if (env[RUN_GATE_VERIFY_SOURCE_ENV] === RUN_GATE_VERIFY_SOURCE_CANDIDATE)
    req.source = "candidate";
  return req;
}

/**
 * #1052 (design 57 §19.7.4, D-57-36): the CANDIDATE form of a theme build A
 * that is paired with a verify run V. Set by the DO only (apps/api
 * container-env.ts PIPELINE_GATE_MODE_ENV = `candidate`, pinned equal by a
 * test). The wrapper runs the theme CLI as usual but never fetches T, never
 * gates and never uploads a release or gate.json: it uploads the theme files
 * the CLI wrote ({@link RUN_CANDIDATE_OBJECT_PREFIX}) and a draft
 * ({@link RUN_CANDIDATE_DRAFT_PATH}) with T and the CLI's end as the event
 * time. The DO writes the ungated candidate; only V gates it.
 */
export const RUN_GATE_MODE_CANDIDATE = "candidate";
/** #1052: apps/api run-candidate.ts PIPELINE_CANDIDATE_OBJECT_PREFIX / _DRAFT_PATH (pinned equal by a test). */
export const RUN_CANDIDATE_OBJECT_PREFIX = "/v1/candidate/object/";
export const RUN_CANDIDATE_DRAFT_PATH = "/v1/candidate/draft";
/** One stdout line with the candidate upload's counts. */
export const RUN_CANDIDATE_LINE_PREFIX = "PAPERPILOT_RUN_CANDIDATE ";

/**
 * #1052: the run's candidate request from env. `null` = not a candidate run.
 * A candidate mode with a missing or malformed T is `"invalid"`: the CLI
 * still runs, but no candidate is uploaded (and nothing is ever gated).
 */
export function candidateGateRequest(
  env: Readonly<Record<string, string | undefined>>,
): { tip: string; tree: string } | "invalid" | null {
  if (env[RUN_GATE_MODE_ENV] !== RUN_GATE_MODE_CANDIDATE) return null;
  return gateRequest(env) ?? "invalid";
}
