/**
 * THROWAWAY (#1011 stage-4 output-protection spike, never merged).
 *
 *   drift --tarball <T.tar.gz>
 *       Static comparison (image code, T treated as data): computeDriftSet()
 *       over the image (/app) and over T's extracted tree, sha256 of every
 *       file in either set. Executes none of T's files.
 *   gate --mode tree|pinned --tarball --tip --tree --lineage --slug --verdict-out
 *       The real Container gate (runContainerGate). `tree` = today's spawn
 *       (commands run T's own code). `pinned` = every gate command runs from
 *       a copy of the IMAGE's code whose `data/` and `schemas/` are T's
 *       (T's code is never on a module path).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { getRepoRoot } from "@paperpilot/core";
import { computeDriftSet } from "../../release/gate/driftSet.js";
import type { SpawnFn } from "../../release/promoteHooks.js";
import { containerGateSpawn, runContainerGate, tarballUrl } from "./containerGate.js";

const sha = (p: string): string | null => {
  try {
    return createHash("sha256").update(readFileSync(p)).digest("hex");
  } catch {
    return null;
  }
};

function drift(tarball: string): number {
  const app = getRepoRoot();
  const t = mkdtempSync(join(tmpdir(), "spike-t-"));
  execFileSync("tar", ["-xzf", tarball, "--strip-components=1", "-C", t]);
  const started = Date.now();
  const a = computeDriftSet(app);
  const b = computeDriftSet(t);
  const files = [...new Set([...a.files, ...b.files])].sort();
  const differing = files.filter((f) => sha(join(app, f)) !== sha(join(t, f)));
  const out = {
    ms: Date.now() - started,
    image_files: a.files.length,
    t_files: b.files.length,
    entry_points_equal: JSON.stringify(a.entry_points) === JSON.stringify(b.entry_points),
    external_packages_equal:
      JSON.stringify(a.external_packages) === JSON.stringify(b.external_packages),
    differing,
  };
  process.stdout.write(`SPIKE_DRIFT ${JSON.stringify(out)}\n`);
  return 0;
}

/** The pinned spawn: same supervisor/env as today, but cwd = image code + T's data. */
function pinnedSpawn(appRoot: string): SpawnFn & { timedOut: () => boolean } {
  const base = containerGateSpawn(appRoot);
  const execs = new Map<string, string>();
  const execFor = (tree: string): string => {
    const hit = execs.get(tree);
    if (hit) return hit;
    const exec = mkdtempSync(join(tmpdir(), "spike-exec-"));
    for (const name of readdirSync(appRoot)) {
      if (["data", "schemas", "node_modules", ".git"].includes(name)) continue;
      cpSync(join(appRoot, name), join(exec, name), { recursive: true, verbatimSymlinks: true });
    }
    symlinkSync(realpathSync(join(appRoot, "node_modules")), join(exec, "node_modules"));
    symlinkSync(join(tree, "data"), join(exec, "data"));
    if (existsSync(join(tree, "schemas"))) symlinkSync(join(tree, "schemas"), join(exec, "schemas"));
    process.stderr.write(`spike: pinned exec tree ${exec} for ${tree}\n`);
    execs.set(tree, exec);
    return exec;
  };
  const spawn = ((argv, { cwd }) => {
    const exec = execFor(cwd);
    const mapped = argv.map((a) =>
      a.startsWith(`${cwd}/`) && !a.startsWith(`${cwd}/data/`) ? exec + a.slice(cwd.length) : a,
    );
    return base(mapped, { cwd: exec });
  }) as SpawnFn & { timedOut: () => boolean };
  spawn.timedOut = () => base.timedOut();
  return spawn;
}

async function gate(v: Record<string, string | undefined>): Promise<number> {
  const { tarball, tip, tree, lineage, slug, mode } = v;
  if (!tarball || !tip || !tree || !lineage || !slug || (mode !== "tree" && mode !== "pinned")) {
    process.stderr.write("usage: gate --mode tree|pinned --tarball --tip --tree --lineage --slug\n");
    return 2;
  }
  const bytes = readFileSync(resolve(tarball));
  const fetchImpl = (async (url: string | URL | Request) =>
    String(url) === tarballUrl(tip)
      ? new Response(new Uint8Array(bytes), { status: 200 })
      : new Response(null, { status: 404 })) as unknown as typeof fetch;
  const appRoot = getRepoRoot();
  const started = Date.now();
  const r = await runContainerGate({
    lockEgress: null,
    request: { tip, tree },
    writtenLineage: resolve(lineage),
    slug,
    appRoot,
    workParent: tmpdir(),
    fetchImpl,
    ...(mode === "pinned" ? { spawn: pinnedSpawn(appRoot) } : {}),
    ...(v["event-time"] ? { eventTime: v["event-time"] } : {}),
  });
  const out = {
    mode,
    wall_ms: Date.now() - started,
    verdict: r.verdict?.verdict ?? null,
    tree: r.verdict?.tree ?? null,
    files_sha256: r.verdict?.files_sha256 ?? null,
    failures: r.verdict?.failures ?? null,
    summary: r.summary,
    release_files: r.release ? Object.keys(r.release.draft.files).length : null,
  };
  process.stdout.write(`SPIKE_GATE ${JSON.stringify(out)}\n`);
  if (v["verdict-out"]) writeFileSync(v["verdict-out"], `${JSON.stringify(out, null, 2)}\n`);
  return r.verdict === null ? 1 : 0;
}

async function main(argv: readonly string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      tarball: { type: "string" },
      tip: { type: "string" },
      tree: { type: "string" },
      lineage: { type: "string" },
      slug: { type: "string" },
      mode: { type: "string" },
      "event-time": { type: "string" },
      "verdict-out": { type: "string" },
    },
    strict: true,
  });
  const v = values as Record<string, string | undefined>;
  if (cmd === "drift" && v.tarball) return drift(resolve(v.tarball));
  if (cmd === "gate") return gate(v);
  process.stderr.write("usage: spike1011Cli.ts drift|gate ...\n");
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`${(e as Error).stack ?? e}\n`);
    process.exit(1);
  },
);
