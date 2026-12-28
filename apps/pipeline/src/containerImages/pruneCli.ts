#!/usr/bin/env node
/**
 * #1049: list (default) or delete old pipeline Container images.
 *
 *   cd <repo root> && pnpm exec tsx apps/pipeline/src/containerImages/pruneCli.ts \
 *     [--keep-tags 5] [--keep-versions 10] [--max-delete 5] [--delete]
 *
 * Without `--delete` it only prints what would be kept and deleted. With
 * `--delete` it reads everything a second time, requires the same decision,
 * then deletes at most `--max-delete` tags (one per image), oldest first, one
 * at a time. Right before EACH deletion it checks again that no pipeline-deploy
 * run is active, no instance is busy and the live/rollback digests do not name
 * the image. It stops at the first failure or refusal, and after any deletion
 * attempt it still checks that every kept tag is listed (ALERT if not).
 * Decision rules: prunePlan.ts.
 *
 * Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (the pipeline deploy token:
 * Containers Edit + Workers Scripts Edit; nothing wider is needed),
 * GITHUB_TOKEN + GITHUB_REPOSITORY (read access to Actions runs: the workflow
 * grants `actions: read`; locally `GITHUB_TOKEN="$(gh auth token)"`). Without
 * them the deploy-run read fails and the run refuses.
 *
 * Output: names and digests only. Raw wrangler / registry answers and the
 * registry credential are never printed.
 *
 * Exit: 0 = listed (or deleted) as planned; 1 = refused (nothing deleted) or a
 * deletion failed; 2 = usage.
 */
import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliUsageError, parseArgs } from "../shared/cli/argparse.js";
import { isMain } from "../shared/cli/isMain.js";
import {
  buildPlan,
  DEFAULT_KEEP_TAGS,
  DEFAULT_KEEP_VERSIONS,
  DEFAULT_MAX_DELETE,
  DEPLOY_BUSY_STATUSES,
  formatPlan,
  guardDeletion,
  IMAGE_REPO,
  PIPELINE_WORKER,
  type PruneOptions,
  type PrunePlan,
  type PruneSources,
  readTagNames,
  validateOptions,
} from "./prunePlan.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const API_DIR = resolve(REPO_ROOT, "apps", "api");
const WRANGLER_CONFIG = "wrangler.pipeline.jsonc";
const REGISTRY = "registry.cloudflare.com";
const API_BASE = "https://api.cloudflare.com/client/v4";
const GITHUB_API = "https://api.github.com";
const DEPLOY_WORKFLOW = "pipeline-deploy.yml";
/** What wrangler prints (stderr, exit 0) when the tag is gone but the layer GC request failed. */
const GC_WARNING_RE = /garbage-collection request failed/;

const SPEC = {
  "keep-tags": { type: "int" as const, default: DEFAULT_KEEP_TAGS },
  "keep-versions": { type: "int" as const, default: DEFAULT_KEEP_VERSIONS },
  "max-delete": { type: "int" as const, default: DEFAULT_MAX_DELETE },
  delete: { type: "boolean" as const },
};

/** The side effects of a run, injectable for tests. */
export interface PruneIo extends PruneSources {
  /**
   * `wrangler containers images delete <repo>:<tag>`; throws on any failure.
   * `gcWarning`: wrangler deleted the tag but reported that the layer
   * garbage collection did not complete.
   */
  deleteTag(tag: string): Promise<{ gcWarning: boolean } | undefined>;
}

function wranglerBoth(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((ok, fail) => {
    execFile(
      "pnpm",
      ["exec", "wrangler", ...args],
      {
        cwd: API_DIR,
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" },
      },
      (err, stdout, stderr) => {
        // The error text can carry the raw answer: only a fixed message escapes.
        if (err) fail(new Error("wrangler call failed"));
        else ok({ stdout, stderr });
      },
    );
  });
}

async function wrangler(args: string[]): Promise<string> {
  return (await wranglerBoth(args)).stdout;
}

async function wranglerJson(args: string[]): Promise<unknown> {
  const out = await wrangler(args);
  return JSON.parse(out) as unknown;
}

export function realIo(env: NodeJS.ProcessEnv = process.env): PruneIo {
  const token = env.CLOUDFLARE_API_TOKEN ?? "";
  const account = env.CLOUDFLARE_ACCOUNT_ID ?? "";
  let basic: Promise<string> | null = null;
  const credentials = (): Promise<string> => {
    if (!/^[0-9a-f]{32}$/.test(account) || token === "")
      return Promise.reject(new Error("credentials missing"));
    basic ??= (async () => {
      const r = await fetch(
        `${API_BASE}/accounts/${account}/containers/registries/${REGISTRY}/credentials`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ expiration_minutes: 10, permissions: ["pull"] }),
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!r.ok) throw new Error("registry credential request failed");
      const j = (await r.json()) as { result?: { password?: unknown } };
      const pw = j.result?.password;
      if (typeof pw !== "string" || pw === "") throw new Error("registry credential missing");
      return Buffer.from(`v1:${pw}`).toString("base64");
    })();
    return basic;
  };
  const cfg = ["-c", WRANGLER_CONFIG];
  return {
    listImages: () => wranglerJson(["containers", "images", "list", "--json", ...cfg]),
    async tagDigest(tag) {
      const c = await credentials();
      const r = await fetch(`https://${REGISTRY}/v2/${account}/${IMAGE_REPO}/manifests/${tag}`, {
        method: "HEAD",
        headers: {
          Authorization: `Basic ${c}`,
          Accept:
            "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (!r.ok) throw new Error("manifest head failed");
      return r.headers.get("Docker-Content-Digest") ?? "";
    },
    listVersions: () =>
      wranglerJson(["versions", "list", "--name", PIPELINE_WORKER, "--json", ...cfg]),
    liveDeployment: () =>
      wranglerJson(["deployments", "status", "--name", PIPELINE_WORKER, "--json", ...cfg]),
    viewVersion: (id) =>
      wranglerJson(["versions", "view", id, "--name", PIPELINE_WORKER, "--json", ...cfg]),
    listApps: () => wranglerJson(["containers", "list", "--json", ...cfg]),
    // --per-page makes wrangler print { instances, result_info: { next_page_token } }.
    listInstances: (appId, pageToken) =>
      wranglerJson([
        "containers",
        "instances",
        appId,
        "--json",
        "--per-page",
        "100",
        ...(pageToken === undefined ? [] : ["--page-token", pageToken]),
        ...cfg,
      ]),
    async deployRuns(status) {
      const repo = env.GITHUB_REPOSITORY ?? "";
      const ghToken = env.GITHUB_TOKEN ?? "";
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || ghToken === "")
        throw new Error("github credentials missing");
      if (!(DEPLOY_BUSY_STATUSES as readonly string[]).includes(status))
        throw new Error("unknown status");
      const r = await fetch(
        `${GITHUB_API}/repos/${repo}/actions/workflows/${DEPLOY_WORKFLOW}/runs?status=${status}&per_page=1`,
        {
          headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!r.ok) throw new Error("github runs request failed");
      return (await r.json()) as unknown;
    },
    async deleteTag(tag) {
      const { stdout, stderr } = await wranglerBoth([
        "containers",
        "images",
        "delete",
        `${IMAGE_REPO}:${tag}`,
        "--skip-confirmation",
        ...cfg,
      ]);
      return { gcWarning: GC_WARNING_RE.test(`${stdout}\n${stderr}`) };
    },
  };
}

const sameDecision = (a: PrunePlan, b: PrunePlan): boolean =>
  a.ok &&
  b.ok &&
  JSON.stringify([a.keep, a.delete, a.deferred]) === JSON.stringify([b.keep, b.delete, b.deferred]);

export async function main(
  argv: readonly string[],
  io: { out: (s: string) => void; err: (s: string) => void } = {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  },
  prune: PruneIo = realIo(),
): Promise<number> {
  let args: Record<string, unknown>;
  try {
    args = parseArgs(argv, SPEC);
  } catch (e) {
    if (e instanceof CliUsageError) {
      io.err(`prune-images: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  const opts: PruneOptions = {
    keepTags: args["keep-tags"] as number,
    keepVersions: args["keep-versions"] as number,
    maxDelete: args["max-delete"] as number,
  };
  const badOption = validateOptions(opts);
  if (badOption) {
    io.err(`prune-images: ${badOption}\n`);
    return 2;
  }
  const doDelete = args.delete === true;

  const plan = await buildPlan(prune, opts);
  io.out(formatPlan(plan, doDelete));
  if (!plan.ok) return 1;
  if (!doDelete) {
    io.out("dry run: nothing was deleted (pass --delete to delete the list above)\n");
    return 0;
  }
  if (plan.delete.length === 0) {
    io.out("nothing to delete\n");
    return 0;
  }

  // Everything is read again right before the first deletion: a deploy, a new
  // instance or a new version in between changes the decision and ends the run.
  const again = await buildPlan(prune, opts);
  if (!again.ok) {
    io.out(formatPlan(again, true));
    return 1;
  }
  if (!sameDecision(plan, again)) {
    io.out("refused: the state changed while planning; nothing was deleted\n");
    return 1;
  }

  let done = 0;
  let stopped = false;
  for (const d of plan.delete) {
    // Right before this deletion: no deploy, no busy instance, live/rollback digests do not name it.
    const g = await guardDeletion(prune, opts, d);
    if (!g.ok) {
      io.out(
        `refused before ${d.tag} ${d.digest}: ${g.reason}; stopped after ${done} deletion(s)\n`,
      );
      stopped = true;
      break;
    }
    let res: { gcWarning: boolean } | undefined;
    try {
      res = await prune.deleteTag(d.tag);
    } catch {
      io.out(`failed ${d.tag} ${d.digest}; stopped after ${done} deletion(s)\n`);
      stopped = true;
      break;
    }
    done++;
    io.out(`deleted ${d.tag} ${d.digest}\n`);
    if (res?.gcWarning)
      io.out(
        `gc warning ${d.tag}: wrangler could not finish the layer garbage collection; the tag is deleted, the layers are collected later\n`,
      );
  }

  // The kept tags must still be there: also after a failed or refused deletion.
  const now = await readTagNames(prune);
  if (!Array.isArray(now)) {
    io.out(`deleted ${done}; the follow-up check could not read the tag list: ${now.reason}\n`);
    return 1;
  }
  const present = new Set(now);
  const missing = plan.keep.filter((k) => !present.has(k.tag));
  if (missing.length > 0) {
    io.out(`ALERT: kept tag(s) missing after the run: ${missing.map((m) => m.tag).join(", ")}\n`);
    return 1;
  }
  if (stopped) return 1;
  io.out(`deleted ${done}; ${now.length} tag(s) remain\n`);
  return 0;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write("prune-images: unexpected error; nothing further was deleted\n");
      process.exitCode = 1;
    },
  );
}
