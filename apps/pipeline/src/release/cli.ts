#!/usr/bin/env node
/**
 * CLI entry point for the Node release scripts — argv-compatible with the
 * shell originals this change ports (`promote-generated.sh`,
 * `package-generated-candidate.sh`, `commit-and-push.sh`,
 * `validate-pages-release.sh`), plus the p5-plan.md §2 A4 extensions
 * (`validate bundle`, `marker`, the `validate smoke` flags, `cf-
 * deployment-id`, `cf-rollback`, `gh-record`, `no-skip-gate`). Each
 * subcommand is a thin translation from argv/env into the corresponding
 * library call; all the actual behaviour lives in the sibling modules
 * (`./promote.ts`, `./promoteHooks.ts`, `./packageCandidate.ts`,
 * `./commitAndPush.ts`, `./validateRelease.ts`, `./marker.ts`,
 * `./cloudflare/pagesApi.ts`, `./github/deploymentRecord.ts`,
 * `./noSkipGate.ts`), which is what the test suite exercises directly.
 *
 * Usage:
 *   tsx cli.ts promote <themes|conference|test-only> <candidate-dir> <commit-message> <allowed-path>...
 *   tsx cli.ts package <candidate-dir> <included-path>...
 *   tsx cli.ts commit-push "<message>" <stage-path>...
 *   tsx cli.ts validate bundle <out-dir>
 *   tsx cli.ts validate local <source-sha> <docs-root>
 *   tsx cli.ts validate smoke <page-url> <source-sha> [--wait-marker <seconds>] [--expect-bytes <out-dir>] [--expect-404 <path>]... [--expect-redirect <from>=<to>]...
 *   tsx cli.ts marker <out-dir>                      (env SOURCE_SHA, RELEASE_KIND, REQUEST_ID)
 *   tsx cli.ts cf-deployment-id                      (env CF_API_TOKEN, CF_ACCOUNT_ID, CF_PROJECT, SOURCE_SHA)
 *   tsx cli.ts cf-rollback <deployment-id>           (env CF_API_TOKEN, CF_ACCOUNT_ID, CF_PROJECT)
 *   tsx cli.ts cf-verify-deployment <deployment-id> <expected-sha>  (env CF_API_TOKEN, CF_ACCOUNT_ID, CF_PROJECT)
 *   tsx cli.ts gh-record                             (env GITHUB_TOKEN, GITHUB_REPOSITORY, SOURCE_SHA, CF_DEPLOYMENT_ID, RELEASE_KIND, REQUEST_ID, ARTIFACT_NAME [required unless RELEASE_KIND=rollback])
 *   tsx cli.ts no-skip-gate <vitest-json-report>...
 */

import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { PUBLIC_ORIGIN } from "@paperpilot/core/site";
import { writeManifest } from "../lineage/theme/generateThemesManifest.js";
import { CliUsageError, parseArgs as parseFlags } from "../shared/cli/argparse.js";
import { isMain } from "../shared/cli/isMain.js";
import {
  assertCommitHashMatches,
  type CfFetchFn,
  getDeploymentCommitHash,
  getProductionDeploymentId,
  rollbackDeployment,
} from "./cloudflare/pagesApi.js";
import { type CommitAndPushOptions, commitAndPush } from "./commitAndPush.js";
import { latestKnownGoodSha } from "./dataOnly.js";
import { createGitAdapter } from "./git/gitAdapter.js";
import { type GhFetchFn, recordDeployment } from "./github/deploymentRecord.js";
import { writeMarker } from "./marker.js";
import { runNoSkipGate } from "./noSkipGate.js";
import { packageCandidate } from "./packageCandidate.js";
import { type PromotionKind, promote } from "./promote.js";
import {
  createDataOnlyValidateHook,
  createRealSpawn,
  createRefreshHook,
  createValidateHook,
} from "./promoteHooks.js";
import { smokeRemote, validateBundle, validateLocal } from "./validateRelease.js";
import { compareRebuild, dropBuildManifest, verifyWebArtifact } from "./webArtifact.js";

function die(message: string): never {
  console.error(`::error::${message}`);
  process.exit(1);
}

/**
 * M3 of the P4 review: validates an optional positive-integer env var
 * the same way `promote-generated.sh` validates `PROMOTE_MAX_ATTEMPTS`
 * (`[[ "$max_attempts" =~ ^[1-9][0-9]*$ ]] || die ...`) — no leading
 * zero, no sign, no decimal, at least 1. `commit-and-push.sh` never
 * actually validates `COMMIT_PUSH_MAX_ATTEMPTS` at all (it's used
 * unchecked in a bash `for` loop), but an unvalidated attempt count that
 * reaches `commitAndPush`/`promote` as `0`/negative/`NaN` would silently
 * skip every retry or loop forever depending on the caller, so this
 * applies the same regex to both env vars rather than reproducing that
 * gap.
 */
function positiveIntEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    die(`${name} must be positive`);
  }
  return Number.parseInt(raw, 10);
}

/** #1108: a workflow boolean input as an env var; anything but true/false/unset stops. */
function booleanEnv(name: string): boolean {
  const raw = process.env[name] ?? "";
  if (raw !== "" && raw !== "true" && raw !== "false") die(`${name} must be true or false`);
  return raw === "true";
}

function emitPromoteOutputs(
  sourceSha: string,
  changed: boolean,
  validatedTree = "",
  dataOnlyBase = "",
): void {
  const text =
    `source_sha=${sourceSha}\nchanged=${changed}\nvalidated_tree=${validatedTree}\n` +
    `data_only=${dataOnlyBase !== ""}\ndata_only_base=${dataOnlyBase}\n`;
  process.stdout.write(text);
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    appendFileSync(outputFile, text);
  }
}

async function runPromote(args: string[]): Promise<void> {
  if (args.length < 4) {
    die(
      "usage: promote <themes|conference|test-only> <candidate-dir> <commit-message> <allowed-path>...",
    );
  }
  const [kind, candidateDir, commitMessage, ...allowedPaths] = args as [
    string,
    string,
    string,
    ...string[],
  ];
  const git = createGitAdapter();
  // p5-plan.md §2 A3 / §3: the promoter hooks spawn the PROMOTED TREE's
  // own CLIs (cwd = tree), never run in-process against this job's
  // checkout -- see promoteHooks.ts's module doc comment. `promote.ts`
  // itself keeps its throwing defaults for library callers that don't
  // pass hooks (docs/migration/p4-followups.md #3).
  const spawn = createRealSpawn();
  const dataOnlyBase = process.env.PAPERPILOT_PROMOTE_DATA_ONLY_BASE ?? "";
  if (dataOnlyBase !== "" && !SOURCE_SHA_RE.test(dataOnlyBase)) {
    die("PAPERPILOT_PROMOTE_DATA_ONLY_BASE must be 40 lowercase hex");
  }
  const result = await promote({
    kind: kind as PromotionKind,
    candidateDir,
    commitMessage,
    allowedPaths,
    git,
    cwd: process.cwd(),
    promoteAsOf: process.env.PROMOTE_AS_OF,
    promoteBaseSha: process.env.PROMOTE_BASE_SHA,
    promoteMaxAttempts: positiveIntEnv("PROMOTE_MAX_ATTEMPTS"),
    promoteNoSleep: process.env.PROMOTE_NO_SLEEP === "1",
    promotionTestMode: process.env.PAPERPILOT_PROMOTION_TEST_MODE === "1",
    newOnly: booleanEnv("PROMOTE_NEW_ONLY"),
    runAttempt: positiveIntEnv("PROMOTE_RUN_ATTEMPT"),
    refreshSharedOutputs: createRefreshHook(spawn),
    validatePromotedTree: createValidateHook(spawn),
    // #601: optional; theme-on-demand sets it to reuse the validated web build.
    exportWebOutDir: process.env.PAPERPILOT_PROMOTE_WEB_OUT || undefined,
    // #603: the last known-good release; data-only changes against it run
    // the data-only table (the full suite runs after the deploy).
    dataOnlyBase: dataOnlyBase || undefined,
    validateDataOnly: dataOnlyBase ? createDataOnlyValidateHook(spawn, dataOnlyBase) : undefined,
  });
  emitPromoteOutputs(
    result.sourceSha,
    result.changed,
    result.validatedTree,
    result.dataOnlyBase ?? "",
  );
}

/**
 * `packageCandidate` resolves every included path, and runs every `git`
 * command, against `repoRoot` — unlike `promote`/`commit-push` (which pass
 * their own `cwd` straight through to `git` for commands that don't care
 * where the repo root actually is), a WRONG repo root here does not fail
 * loudly: `git diff`/`ls-files` would just report paths relative to
 * whatever directory this was invoked from, and the packager would copy
 * the wrong files (or silently nothing) rather than error. An explicit
 * `--repo-root <path>` makes this overridable/testable instead of always
 * trusting `process.cwd()` to already be the repo root.
 */
function extractRepoRootOverride(argv: readonly string[]): { rest: string[]; repoRoot: string } {
  let repoRoot: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--repo-root") {
      repoRoot = argv[++i];
    } else {
      rest.push(argv[i] as string);
    }
  }
  return { rest, repoRoot: repoRoot ?? process.cwd() };
}

/**
 * M3: `package-generated-candidate.sh` requires the exact string `"0"`
 * or `"1"` (`[[ "$snapshot_mode" == "0" || "$snapshot_mode" == "1" ]] ||
 * die ...`) — anything else (e.g. `"true"`, `"2"`, a typo) dies, it does
 * not silently fall back to `false` the way `=== "1"` alone would.
 */
function packageIncludeUnchangedEnv(): boolean {
  const raw = process.env.PAPERPILOT_PACKAGE_INCLUDE_UNCHANGED;
  if (raw === undefined || raw === "0") return false;
  if (raw === "1") return true;
  die("PAPERPILOT_PACKAGE_INCLUDE_UNCHANGED must be 0 or 1");
}

/**
 * M3: `commit-and-push.sh` substitutes the default with `${COMMIT_PUSH_BRANCH:-develop}`,
 * which falls back on an EMPTY value too, not just an unset one — unlike
 * the `options.branch ?? "develop"` `??` in `commitAndPush.ts`, which
 * only falls back when the property is `undefined`. An explicitly empty
 * `COMMIT_PUSH_BRANCH=""` would otherwise reach `commitAndPush` as `""`
 * and build a bogus `origin/` ref instead of defaulting to `develop`.
 */
function commitPushBranchEnv(): string | undefined {
  const raw = process.env.COMMIT_PUSH_BRANCH;
  return raw === undefined || raw === "" ? undefined : raw;
}

async function runPackage(args: string[]): Promise<void> {
  const { rest, repoRoot } = extractRepoRootOverride(args);
  if (rest.length < 2) {
    die("usage: package [--repo-root <path>] <candidate-dir> <included-path>...");
  }
  const [candidateDir, ...includedPaths] = rest as [string, ...string[]];
  const git = createGitAdapter();
  const result = packageCandidate({
    candidateDir,
    includedPaths,
    git,
    repoRoot,
    snapshotMode: packageIncludeUnchangedEnv(),
  });
  console.log(`packaged ${result.copied} generated file(s) in ${candidateDir}`);
}

/**
 * design 57 D-57-14 (#788): `COMMIT_PUSH_REFRESH_THEMES_MANIFEST=<themes dir>`
 * (repo-relative) rebuilds `<themes dir>/themes-manifest.json` from the
 * rebased tree after every rebase (theme-feeds), instead of pushing the
 * manifest built from the job's first checkout. Unset = unchanged behaviour.
 */
export function themesManifestRefreshEnv(): Pick<CommitAndPushOptions, "refreshAfterRebase"> {
  const raw = process.env.COMMIT_PUSH_REFRESH_THEMES_MANIFEST;
  if (raw === undefined || raw === "") return {};
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(raw) || raw.split("/").includes("..")) {
    die("COMMIT_PUSH_REFRESH_THEMES_MANIFEST must be a repo-relative directory");
  }
  return {
    refreshAfterRebase: {
      paths: [`${raw}/themes-manifest.json`],
      refresh: (cwd) => {
        writeManifest(join(cwd, raw), { warn: (msg) => process.stderr.write(`${msg}\n`) });
      },
    },
  };
}

async function runCommitPush(args: string[]): Promise<void> {
  if (args.length < 2) {
    die('usage: commit-push "<message>" <stage-path>...');
  }
  const [message, ...stagePaths] = args as [string, ...string[]];
  const git = createGitAdapter();
  const outcome = await commitAndPush({
    message,
    stagePaths,
    git,
    cwd: process.cwd(),
    branch: commitPushBranchEnv(),
    maxAttempts: positiveIntEnv("COMMIT_PUSH_MAX_ATTEMPTS"),
    noSleep: process.env.COMMIT_PUSH_NO_SLEEP === "1",
    ...themesManifestRefreshEnv(),
  });
  if (outcome.status === "noop") {
    console.log("nothing changed — skipping commit");
  } else {
    console.log(`push succeeded on attempt ${outcome.attempts}`);
  }
}

/** `<from>=<to>` -> `{from, to}` (p5-plan.md §2 A4 `--expect-redirect`). */
function parseExpectRedirect(raw: string): { from: string; to: string } {
  const eq = raw.indexOf("=");
  if (eq < 0) {
    die(`--expect-redirect must be <from>=<to>, got ${JSON.stringify(raw)}`);
  }
  return { from: raw.slice(0, eq), to: raw.slice(eq + 1) };
}

async function runValidate(args: string[]): Promise<void> {
  const [mode, ...rest] = args;
  if (mode === "bundle") {
    if (rest.length !== 1) die("usage: validate bundle <out-dir>");
    const [outDir] = rest as [string];
    validateBundle({ docsRoot: outDir });
    console.log(`bundle at ${outDir} validated`);
  } else if (mode === "local") {
    if (rest.length !== 2) die("usage: validate local <source-sha> <docs-root>");
    const [sha, docsRoot] = rest as [string, string];
    const git = createGitAdapter();
    const actualHeadSha = git.run(docsRoot, ["rev-parse", "HEAD"]).stdout.trim();
    validateLocal({ expectedSha: sha, docsRoot, actualHeadSha });
    console.log(`local Pages bundle at ${docsRoot} validated against ${sha}`);
  } else if (mode === "smoke") {
    if (rest.length < 2) {
      die(
        "usage: validate smoke <page-url> <source-sha> [--wait-marker <seconds>] " +
          "[--expect-bytes <out-dir>] [--expect-404 <path>]... [--expect-redirect <from>=<to>]...",
      );
    }
    const [pageUrl, sha, ...flagArgs] = rest as [string, string, ...string[]];
    let parsed: Record<string, unknown>;
    try {
      parsed = parseFlags(flagArgs, {
        "wait-marker": { type: "int" },
        "expect-bytes": { type: "string" },
        "expect-404": { type: "repeated-string" },
        "expect-redirect": { type: "repeated-string" },
      });
    } catch (e) {
      if (e instanceof CliUsageError) die(e.message);
      throw e;
    }
    const result = await smokeRemote({
      baseUrl: pageUrl,
      expectedSha: sha,
      fetchImpl: fetch,
      waitMarkerSeconds: parsed["wait-marker"] as number | undefined,
      expectBytesDir: parsed["expect-bytes"] as string | undefined,
      expect404Paths: parsed["expect-404"] as string[],
      expectRedirects: (parsed["expect-redirect"] as string[]).map(parseExpectRedirect),
    });
    console.log(`smoke-tested ${result.routes.length + 1} route(s) at ${pageUrl}`);
  } else {
    die(
      "usage: validate {bundle <out-dir>|local <source-sha> <docs-root>|smoke <page-url> <source-sha> ...}",
    );
  }
}

const SOURCE_SHA_RE = /^[0-9a-f]{40}$/;

/**
 * One subcommand's declared env (P5 tier-A review round 3, L2): the names
 * its handler requires UNCONDITIONALLY (`required`, i.e. dies if absent
 * regardless of any other env var's value) and the names it requires only
 * in some cases (`conditional`, for example `gh-record`'s `ARTIFACT_NAME`).
 * A handler reads a required env var only through its own spec's
 * {@link EnvSpec.require}/{@link EnvSpec.requireSha}, which accept only a
 * declared name (a type error at compile time, a thrown error at run
 * time), so {@link REQUIRED_ENV_BY_SUBCOMMAND} is built from the same
 * declarations the handlers read and cannot drift from them.
 */
export interface EnvSpec<R extends string = string, C extends string = never> {
  readonly subcommand: string;
  readonly required: readonly R[];
  readonly conditional: readonly C[];
  /** A missing/empty env var dies loudly (never reaches a URL or payload as `"undefined"`). */
  require(name: R | C): string;
  /** {@link require}, plus the 40-lowercase-hex check. */
  requireSha(name: R | C): string;
}

export function envSpec<const R extends string, const C extends string = never>(
  subcommand: string,
  required: readonly R[],
  conditional: readonly C[] = [],
): EnvSpec<R, C> {
  const declared = new Set<string>([...required, ...conditional]);
  const require = (name: R | C): string => {
    if (!declared.has(name)) {
      // A programming error, not an operator one: the name was never declared.
      throw new Error(`${subcommand}: env var ${name} is not declared in its env spec`);
    }
    const raw = process.env[name];
    if (raw === undefined || raw === "") {
      die(`${name} is required`);
    }
    return raw as string;
  };
  return {
    subcommand,
    required,
    conditional,
    require,
    requireSha(name) {
      const raw = require(name);
      if (!SOURCE_SHA_RE.test(raw)) {
        die(`${name} must be 40 lowercase hex characters`);
      }
      return raw;
    },
  };
}

// Subcommands that read only argv, or only OPTIONAL env (`process.env.X ??
// <default>`, or `positiveIntEnv`, which dies only on a MALFORMED value),
// declare an empty spec: an explicit empty list, never a missing entry.
const PROMOTE_ENV = envSpec("promote", []);
const PACKAGE_ENV = envSpec("package", []);
const COMMIT_PUSH_ENV = envSpec("commit-push", []);
const VALIDATE_ENV = envSpec("validate", []);
const MARKER_ENV = envSpec("marker", []);
const NO_SKIP_GATE_ENV = envSpec("no-skip-gate", []);
const VERIFY_WEB_ARTIFACT_ENV = envSpec("verify-web-artifact", []);
const COMPARE_REBUILD_ENV = envSpec("compare-rebuild", []);
const KNOWN_GOOD_ENV = envSpec("known-good", ["GITHUB_TOKEN", "GITHUB_REPOSITORY"]);
const CF_DEPLOYMENT_ID_ENV = envSpec("cf-deployment-id", [
  "CF_ACCOUNT_ID",
  "CF_PROJECT",
  "CF_API_TOKEN",
  "SOURCE_SHA",
]);
const CF_ROLLBACK_ENV = envSpec("cf-rollback", ["CF_ACCOUNT_ID", "CF_PROJECT", "CF_API_TOKEN"]);
const CF_VERIFY_DEPLOYMENT_ENV = envSpec("cf-verify-deployment", [
  "CF_ACCOUNT_ID",
  "CF_PROJECT",
  "CF_API_TOKEN",
]);
/** `ARTIFACT_NAME` is required unless `RELEASE_KIND` is `"rollback"` (see `artifactNameEnvFor`). */
const GH_RECORD_ENV = envSpec(
  "gh-record",
  ["RELEASE_KIND", "GITHUB_TOKEN", "GITHUB_REPOSITORY", "SOURCE_SHA", "CF_DEPLOYMENT_ID"],
  ["ARTIFACT_NAME"],
);

/** Every subcommand's env spec, keyed by subcommand (one per `main` switch case). */
export const ENV_SPECS: Readonly<Record<string, EnvSpec<string, string>>> = Object.fromEntries(
  [
    PROMOTE_ENV,
    PACKAGE_ENV,
    COMMIT_PUSH_ENV,
    VALIDATE_ENV,
    MARKER_ENV,
    NO_SKIP_GATE_ENV,
    CF_DEPLOYMENT_ID_ENV,
    CF_ROLLBACK_ENV,
    CF_VERIFY_DEPLOYMENT_ENV,
    GH_RECORD_ENV,
    VERIFY_WEB_ARTIFACT_ENV,
    COMPARE_REBUILD_ENV,
    KNOWN_GOOD_ENV,
  ].map((spec) => [spec.subcommand, spec as EnvSpec<string, string>]),
);

/**
 * P5 tier-A review round 2, N3: the env vars each subcommand's handler
 * requires UNCONDITIONALLY. `apps/pipeline/test/workflows/
 * required-env-coverage.test.ts` checks, for every staged workflow step
 * that invokes `release/cli.ts <subcommand>`, that its `env:` block
 * provides every name listed here (the gap that let N3's missing
 * `ARTIFACT_NAME` in `pages-rollback.yml`'s "record" step through round 1
 * unnoticed). Derived from {@link ENV_SPECS}, the same declarations the
 * handlers read (review round 3, L2).
 *
 * `gh-record`'s `ARTIFACT_NAME` is NOT listed here: it is that spec's one
 * `conditional` name, which this unconditional-only list cannot express.
 * The coverage test special-cases it via
 * {@link GH_RECORD_CONDITIONAL_ARTIFACT_NAME}.
 */
export const REQUIRED_ENV_BY_SUBCOMMAND: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(Object.values(ENV_SPECS).map((spec) => [spec.subcommand, spec.required]));

/**
 * `gh-record`'s one conditionally-required env var (see
 * {@link artifactNameEnvFor}): required unless the calling step's own
 * literal `RELEASE_KIND` env value is `"rollback"`. A step that sets
 * `RELEASE_KIND` to a GitHub Actions expression (e.g.
 * `${{ inputs.release_kind }}`), not the literal string `"rollback"`,
 * must still provide `ARTIFACT_NAME` -- today only `pages-rollback.yml`
 * sets the literal, and only that step may omit it.
 */
export const GH_RECORD_CONDITIONAL_ARTIFACT_NAME = {
  envVar: GH_RECORD_ENV.conditional[0] as "ARTIFACT_NAME",
  exemptReleaseKindLiteral: "rollback",
} as const;

/** Real fetch, narrowed to the shape `pagesApi.ts` needs — see its own module doc comment re: never printing `apiToken`. */
const cfFetch: CfFetchFn = async (url, init) => {
  const response = await fetch(url, init);
  return { status: response.status, json: () => response.json() };
};

/** Real fetch, narrowed to the shape `deploymentRecord.ts` needs. */
const ghFetch: GhFetchFn = async (url, init) => {
  const response = await fetch(url, init);
  return { status: response.status, text: () => response.text() };
};

async function runMarker(args: string[]): Promise<void> {
  if (args.length !== 1) die("usage: marker <out-dir>");
  const [outDir] = args as [string];
  const path = writeMarker({
    outDir,
    sourceSha: process.env.SOURCE_SHA ?? "",
    releaseKind: process.env.RELEASE_KIND ?? "",
    requestId: process.env.REQUEST_ID ?? "",
  });
  console.log(`wrote ${path}`);
}

function emitKeyValueOutputs(pairs: Record<string, string>): void {
  const text = `${Object.entries(pairs)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n")}\n`;
  process.stdout.write(text);
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    appendFileSync(outputFile, text);
  }
}

async function runCfDeploymentId(): Promise<void> {
  const result = await getProductionDeploymentId({
    fetchImpl: cfFetch,
    accountId: CF_DEPLOYMENT_ID_ENV.require("CF_ACCOUNT_ID"),
    project: CF_DEPLOYMENT_ID_ENV.require("CF_PROJECT"),
    apiToken: CF_DEPLOYMENT_ID_ENV.require("CF_API_TOKEN"),
    sourceSha: CF_DEPLOYMENT_ID_ENV.requireSha("SOURCE_SHA"),
  });
  emitKeyValueOutputs({
    cf_deployment_id: result.deploymentId,
    deployment_url: result.deploymentUrl,
  });
}

async function runCfRollback(args: string[]): Promise<void> {
  if (args.length !== 1) die("usage: cf-rollback <deployment-id>");
  const [deploymentId] = args as [string];
  const result = await rollbackDeployment({
    fetchImpl: cfFetch,
    accountId: CF_ROLLBACK_ENV.require("CF_ACCOUNT_ID"),
    project: CF_ROLLBACK_ENV.require("CF_PROJECT"),
    apiToken: CF_ROLLBACK_ENV.require("CF_API_TOKEN"),
    deploymentId,
  });
  emitKeyValueOutputs({ cf_deployment_id: result.deploymentId });
}

/**
 * `cf-verify-deployment` (M2 of the P5 tier-A review): confirms a
 * deployment id's own recorded `commit_hash` equals the SHA the caller
 * is about to roll back to, BEFORE pages-rollback.yml's `rollback` job
 * POSTs `.../rollback` against it. Dies (never silently proceeds) on any
 * mismatch or malformed input.
 */
async function runCfVerifyDeployment(args: string[]): Promise<void> {
  if (args.length !== 2) die("usage: cf-verify-deployment <deployment-id> <expected-sha>");
  const [deploymentId, expectedSha] = args as [string, string];
  if (!SOURCE_SHA_RE.test(expectedSha)) {
    die("expected-sha must be 40 lowercase hex characters");
  }
  const commitHash = await getDeploymentCommitHash({
    fetchImpl: cfFetch,
    accountId: CF_VERIFY_DEPLOYMENT_ENV.require("CF_ACCOUNT_ID"),
    project: CF_VERIFY_DEPLOYMENT_ENV.require("CF_PROJECT"),
    apiToken: CF_VERIFY_DEPLOYMENT_ENV.require("CF_API_TOKEN"),
    deploymentId,
  });
  // Extracted to pagesApi.ts's assertCommitHashMatches (P5 tier-A review
  // round 2, survivor fix) so the compare itself is unit-testable
  // without a live Cloudflare fetch.
  assertCommitHashMatches(deploymentId, commitHash, expectedSha);
  console.log(`verified Cloudflare deployment ${deploymentId} matches ${expectedSha}`);
}

/**
 * `ARTIFACT_NAME` is required only for a "normal" release (P5 tier-A
 * review round 2, N3): `pages-rollback.yml`'s "record" step never
 * builds an artifact (no rebuild happens anywhere in a rollback, per
 * p5-plan.md §4.3), so it has nothing to pass here and must not be
 * forced to invent one. Still regex-checked (by `recordDeployment`)
 * whenever it IS present, in either release kind.
 */
function artifactNameEnvFor(releaseKind: "normal" | "rollback"): string | null {
  if (releaseKind === "normal") {
    return GH_RECORD_ENV.require("ARTIFACT_NAME");
  }
  const raw = process.env.ARTIFACT_NAME ?? "";
  return raw === "" ? null : raw;
}

async function runGhRecord(): Promise<void> {
  const releaseKind = GH_RECORD_ENV.require("RELEASE_KIND");
  if (releaseKind !== "normal" && releaseKind !== "rollback") {
    die("RELEASE_KIND must be normal or rollback");
  }
  const requestIdRaw = process.env.REQUEST_ID ?? "";
  const result = await recordDeployment({
    fetchImpl: ghFetch,
    token: GH_RECORD_ENV.require("GITHUB_TOKEN"),
    repo: GH_RECORD_ENV.require("GITHUB_REPOSITORY"),
    sourceSha: GH_RECORD_ENV.requireSha("SOURCE_SHA"),
    cfDeploymentId: GH_RECORD_ENV.require("CF_DEPLOYMENT_ID"),
    releaseKind,
    requestId: requestIdRaw === "" ? null : requestIdRaw,
    artifactName: artifactNameEnvFor(releaseKind),
    environmentUrl: PUBLIC_ORIGIN,
  });
  console.log(`recorded GitHub deployment ${result.deploymentId}`);
}

async function runNoSkipGateCommand(args: string[]): Promise<void> {
  runNoSkipGate(args);
  console.log(`no-skip-gate: ${args.length} report(s) clean (no skip/todo/pending)`);
}

/**
 * #601: refuse a reused web build unless it was built from this checkout's
 * commit and tree and serves exactly its published data; then drop the
 * promoter's stamp so the bundle has the usual shape.
 */
function runVerifyWebArtifact(args: string[]): void {
  if (args.length !== 3) die("usage: verify-web-artifact <out-dir> <source-sha> <tree>");
  const [outDir, sha, tree] = args as [string, string, string];
  const git = createGitAdapter();
  const headTree = git.run(process.cwd(), ["rev-parse", "HEAD^{tree}"]).stdout.trim();
  const headSha = git.run(process.cwd(), ["rev-parse", "HEAD"]).stdout.trim();
  if (headSha !== sha || headTree !== tree) {
    die(`checkout is ${headSha} (tree ${headTree}), expected ${sha} (tree ${tree})`);
  }
  const result = verifyWebArtifact({
    outDir,
    repoRoot: process.cwd(),
    expectedSha: sha,
    expectedTree: tree,
  });
  dropBuildManifest(outDir);
  console.log(
    `web artifact verified against ${sha} (tree ${tree}): ${result.dataFiles} data file(s) identical`,
  );
}

/**
 * #603: print (and append to $GITHUB_OUTPUT) `sha=<the newest known-good
 * release>`. Never fails the step: any API problem prints a warning and an
 * empty sha, which means "not data-only" (the full path).
 */
async function runKnownGood(): Promise<void> {
  const token = KNOWN_GOOD_ENV.require("GITHUB_TOKEN");
  const repository = KNOWN_GOOD_ENV.require("GITHUB_REPOSITORY");
  let sha: string | null = null;
  try {
    sha = await latestKnownGoodSha({
      token,
      repository,
      fetchImpl: async (url, init) => {
        const r = await fetch(url, init);
        return { status: r.status, json: () => r.json() };
      },
    });
  } catch (e) {
    console.log(`::warning::known-good lookup failed (${String(e)}); using the full validation`);
  }
  if (sha === null) console.log("::notice::no known-good release found; using the full validation");
  emitKeyValueOutputs({ sha: sha ?? "" });
}

/** #601: after the deploy, an independent rebuild must match the deployed artifact. */
function runCompareRebuild(args: string[]): void {
  if (args.length !== 2) die("usage: compare-rebuild <deployed-out-dir> <rebuilt-out-dir>");
  const [deployed, rebuilt] = args as [string, string];
  const problems = compareRebuild(deployed, rebuilt);
  if (problems.length > 0) {
    die(
      `independent rebuild differs from the deployed artifact (${problems.length}): ` +
        problems.slice(0, 20).join("; "),
    );
  }
  console.log("independent rebuild matches the deployed artifact (pages, files, data bytes)");
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  try {
    switch (command) {
      case "promote":
        await runPromote(rest);
        break;
      case "package":
        await runPackage(rest);
        break;
      case "commit-push":
        await runCommitPush(rest);
        break;
      case "validate":
        await runValidate(rest);
        break;
      case "marker":
        await runMarker(rest);
        break;
      case "cf-deployment-id":
        await runCfDeploymentId();
        break;
      case "cf-rollback":
        await runCfRollback(rest);
        break;
      case "cf-verify-deployment":
        await runCfVerifyDeployment(rest);
        break;
      case "gh-record":
        await runGhRecord();
        break;
      case "no-skip-gate":
        await runNoSkipGateCommand(rest);
        break;
      case "verify-web-artifact":
        runVerifyWebArtifact(rest);
        break;
      case "compare-rebuild":
        runCompareRebuild(rest);
        break;
      case "known-good":
        await runKnownGood();
        break;
      default:
        die(
          "usage: cli.ts {promote|package|commit-push|validate|marker|cf-deployment-id|cf-rollback|cf-verify-deployment|gh-record|no-skip-gate|verify-web-artifact|compare-rebuild|known-good} ...\n" +
            "  promote <themes|conference|test-only> <candidate-dir> <commit-message> <allowed-path>...\n" +
            "  package <candidate-dir> <included-path>...\n" +
            '  commit-push "<message>" <stage-path>...\n' +
            "  validate bundle <out-dir>\n" +
            "  validate local <source-sha> <docs-root>\n" +
            "  validate smoke <page-url> <source-sha> [--wait-marker <seconds>] [--expect-bytes <out-dir>] [--expect-404 <path>]... [--expect-redirect <from>=<to>]...\n" +
            "  marker <out-dir>\n" +
            "  cf-deployment-id\n" +
            "  cf-rollback <deployment-id>\n" +
            "  cf-verify-deployment <deployment-id> <expected-sha>\n" +
            "  gh-record\n" +
            "  no-skip-gate <vitest-json-report>...\n" +
            "  verify-web-artifact <out-dir> <source-sha> <tree>\n" +
            "  compare-rebuild <deployed-out-dir> <rebuilt-out-dir>\n" +
            "  known-good",
        );
    }
  } catch (error) {
    die(error instanceof Error ? error.message : String(error));
  }
}

if (isMain(import.meta.url)) {
  void main();
}
