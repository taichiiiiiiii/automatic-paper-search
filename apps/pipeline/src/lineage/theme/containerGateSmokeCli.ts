/**
 * #884: runs the Container gate (`containerGate.ts`) on a LOCAL tarball of
 * T instead of codeload.github.com — the image CI (container-image.yml)
 * uses it with no network, as USER node, on `git archive` of the checked-out
 * commit, so the real gate commands (no pnpm, the image's install linked
 * into the tree, `git` in the image) are proven before a Container run.
 *
 *   node --import tsx apps/pipeline/src/lineage/theme/containerGateSmokeCli.ts \
 *     --tarball <T.tar.gz> --tip <sha> --tree <tree> --lineage <file> --slug <slug> \
 *     [--event-time <ISO>] [--verdict-out <file>]
 *
 * #968: the ingest form (no lineage; T gated as it is, base = the cursor):
 *
 *   ... containerGateSmokeCli.ts --mode ingest --tarball <T.tar.gz> --tip <sha> --tree <tree> \
 *     --cursor-tarball <C.tar.gz> --cursor <sha> --cursor-tree <tree> [--verdict-out <file>]
 *
 * #992: the replay form (no lineage; GitHub's promote commit P replayed on T = P^):
 *
 *   ... containerGateSmokeCli.ts --mode replay --tarball <T.tar.gz> --tip <sha> --tree <tree> \
 *     --promoted-tarball <P.tar.gz> --promoted <sha> --promoted-tree <tree> [--verdict-out <file>]
 *
 * #1027: `--code image` runs any form with the image's code on T's data
 * (`containerGateCode.ts`; default `--code tree`, today's form).
 *
 * Prints the summary line; exit 0 when the gate produced a verdict (pass or
 * fail), 1 when it did not (`verdict: "error"`), 2 on usage.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { getRepoRoot } from "@paperpilot/core";
import { isServedRepoPath } from "@paperpilot/core/served-paths";
import { isMain } from "../../shared/cli/isMain.js";
import {
  RUN_GATE_LINE_PREFIX,
  runContainerGate,
  runContainerIngestGate,
  runContainerReplayGate,
  tarballUrl,
} from "./containerGate.js";
import { RUN_RELEASE_LINE_PREFIX } from "./containerGateEnv.js";

/** #992: served repo path → sha256 of every served file in a GitHub-style tarball (`<dir>/…`). */
export function servedShasOfTarball(tarball: string): Map<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "replay-p-"));
  const out = new Map<string, string>();
  try {
    // GNU tar (the image) needs --wildcards for a member pattern; bsdtar (macOS) globs by default.
    const base = ["-xzf", tarball, "--strip-components=1", "-C", dir];
    const pattern = "*/data/published/*";
    const opts = { stdio: ["ignore", "ignore", "pipe"] as ["ignore", "ignore", "pipe"] };
    try {
      execFileSync("tar", [...base, "--wildcards", pattern], opts);
    } catch {
      try {
        execFileSync("tar", [...base, pattern], opts);
      } catch (err) {
        // #997: keep the second attempt's stderr (the first is the expected bsdtar-style miss).
        const e = (err as { stderr?: Buffer | string }).stderr;
        const text = e === undefined ? "" : String(e).trim().slice(0, 500);
        throw new Error(`tar extract failed${text ? `: ${text}` : ""}`, { cause: err });
      }
    }
    const walk = (rel: string): void => {
      for (const name of readdirSync(join(dir, rel))) {
        const r = rel === "" ? name : `${rel}/${name}`;
        if (statSync(join(dir, r)).isDirectory()) walk(r);
        else if (isServedRepoPath(r))
          out.set(
            r,
            createHash("sha256")
              .update(readFileSync(join(dir, r)))
              .digest("hex"),
          );
      }
    };
    walk("data");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return out;
}

/** #992: the served paths whose bytes differ (or exist on one side only), sorted. */
export function differingServedPaths(
  p: ReadonlyMap<string, string>,
  gated: Readonly<Record<string, string>>,
): string[] {
  const all = new Set([...p.keys(), ...Object.keys(gated)]);
  return [...all].filter((x) => p.get(x) !== gated[x]).sort();
}

export async function main(argv: readonly string[]): Promise<number> {
  let values: Record<string, string | undefined>;
  try {
    values = parseArgs({
      args: [...argv],
      options: {
        tarball: { type: "string" },
        tip: { type: "string" },
        tree: { type: "string" },
        lineage: { type: "string" },
        slug: { type: "string" },
        "event-time": { type: "string" },
        "verdict-out": { type: "string" },
        // #968
        mode: { type: "string" },
        "cursor-tarball": { type: "string" },
        cursor: { type: "string" },
        "cursor-tree": { type: "string" },
        // #992
        "promoted-tarball": { type: "string" },
        promoted: { type: "string" },
        "promoted-tree": { type: "string" },
        // #1027
        code: { type: "string" },
      },
      strict: true,
    }).values as Record<string, string | undefined>;
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 2;
  }
  const { tarball, tip, tree, lineage, slug } = values;
  const ingest = values.mode === "ingest";
  const replay = values.mode === "replay";
  if (values.mode !== undefined && !ingest && !replay) {
    process.stderr.write("usage: --mode is ingest, replay or absent\n");
    return 2;
  }
  if (
    !tarball ||
    !tip ||
    !tree ||
    (ingest
      ? !values["cursor-tarball"] || !values.cursor || !values["cursor-tree"] || lineage || slug
      : replay
        ? !values["promoted-tarball"] ||
          !values.promoted ||
          !values["promoted-tree"] ||
          lineage ||
          slug
        : !lineage || !slug)
  ) {
    process.stderr.write(
      "usage: --tarball --tip --tree with --lineage --slug, or --mode ingest with --cursor-tarball --cursor --cursor-tree, or --mode replay with --promoted-tarball --promoted --promoted-tree\n",
    );
    return 2;
  }
  const code = values.code ?? "tree";
  if (code !== "tree" && code !== "image") {
    process.stderr.write("usage: --code is tree or image\n");
    return 2;
  }
  const bytes = readFileSync(resolve(tarball));
  // #968: the tarball by its codeload URL (T, and the cursor for the ingest form).
  const bodies = new Map<string, Buffer>([[tarballUrl(tip), bytes]]);
  if (ingest)
    bodies.set(tarballUrl(values.cursor!), readFileSync(resolve(values["cursor-tarball"]!)));
  if (replay)
    bodies.set(tarballUrl(values.promoted!), readFileSync(resolve(values["promoted-tarball"]!)));
  const fetchImpl = (async (url: string | URL | Request) => {
    const body = bodies.get(String(url));
    return body === undefined
      ? new Response(null, { status: 404 })
      : new Response(new Uint8Array(body), { status: 200 });
  }) as unknown as typeof fetch;
  const replayed = replay
    ? await runContainerReplayGate({
        lockEgress: null,
        request: {
          tip,
          tree,
          promoted: values.promoted!,
          promotedTree: values["promoted-tree"]!,
        },
        appRoot: getRepoRoot(),
        workParent: tmpdir(),
        fetchImpl,
        code,
      })
    : null;
  const r =
    replayed ??
    (ingest
      ? await runContainerIngestGate({
          lockEgress: null,
          request: { tip, tree, cursor: values.cursor!, cursorTree: values["cursor-tree"]! },
          appRoot: getRepoRoot(),
          workParent: tmpdir(),
          fetchImpl,
          code,
        })
      : await runContainerGate({
          // #895: `--network none`, no run-result host: nothing to lock.
          lockEgress: null,
          request: { tip, tree },
          writtenLineage: resolve(lineage!),
          slug: slug!,
          appRoot: getRepoRoot(),
          workParent: tmpdir(),
          ...(values["event-time"] ? { eventTime: values["event-time"] } : {}),
          fetchImpl,
          code,
        }));
  if (replayed !== null) {
    process.stdout.write(
      `PAPERPILOT_RUN_REPLAY ${JSON.stringify({
        promoted: values.promoted,
        base: tip,
        theme_files: replayed.candidate?.themeFiles.length ?? null,
        aggregates: replayed.candidate?.aggregates.length ?? null,
        event_time: replayed.eventTime,
        tree_is_p:
          replayed.verdict === null ? null : replayed.verdict.tree === values["promoted-tree"],
      })}\n`,
    );
  }
  process.stdout.write(`${RUN_GATE_LINE_PREFIX}${JSON.stringify(r.summary)}\n`);
  // #890: a passing verdict's release as read back from the gated tree's objects.
  if (r.release !== null) {
    const bytes = r.release.objects.reduce((n, o) => n + o.bytes.byteLength, 0);
    if (replay) {
      // Which served paths differ between P's tree and the gated tree (the A1 evidence).
      const differing = differingServedPaths(
        servedShasOfTarball(resolve(values["promoted-tarball"]!)),
        r.release.draft.files,
      );
      process.stdout.write(
        `PAPERPILOT_REPLAY_DIFF ${JSON.stringify({ count: differing.length, paths: differing.slice(0, 50) })}\n`,
      );
      for (const path of differing) process.stdout.write(`  differs: ${path}\n`);
    }
    process.stdout.write(
      `${RUN_RELEASE_LINE_PREFIX}${JSON.stringify({ objects: r.release.objects.length, files: Object.keys(r.release.draft.files).length, inputs: Object.keys(r.release.draft.inputs).length, bytes })}\n`,
    );
  }
  if (r.verdict !== null) {
    for (const f of r.verdict.failures) {
      process.stdout.write(`  ${f.gate} ${f.slug ?? "-"}: ${f.detail}\n`);
    }
    if (values["verdict-out"]) {
      writeFileSync(values["verdict-out"], `${JSON.stringify(r.verdict, null, 2)}\n`);
    }
  }
  return r.verdict === null ? 1 : 0;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`${(e as Error).stack ?? e}\n`);
      process.exit(1);
    },
  );
}
