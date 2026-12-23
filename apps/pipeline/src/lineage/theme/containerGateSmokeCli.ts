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
 * Prints the summary line; exit 0 when the gate produced a verdict (pass or
 * fail), 1 when it did not (`verdict: "error"`), 2 on usage.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { getRepoRoot } from "@paperpilot/core";
import { isMain } from "../../shared/cli/isMain.js";
import { RUN_GATE_LINE_PREFIX, runContainerGate } from "./containerGate.js";
import { RUN_RELEASE_LINE_PREFIX } from "./containerGateEnv.js";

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
      },
      strict: true,
    }).values as Record<string, string | undefined>;
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 2;
  }
  const { tarball, tip, tree, lineage, slug } = values;
  if (!tarball || !tip || !tree || !lineage || !slug) {
    process.stderr.write("usage: --tarball --tip --tree --lineage --slug are required\n");
    return 2;
  }
  const bytes = readFileSync(resolve(tarball));
  const fetchImpl = (async () => new Response(bytes, { status: 200 })) as unknown as typeof fetch;
  const r = await runContainerGate({
    // #895: `--network none`, no run-result host: nothing to lock.
    lockEgress: null,
    request: { tip, tree },
    writtenLineage: resolve(lineage),
    slug,
    appRoot: getRepoRoot(),
    workParent: tmpdir(),
    ...(values["event-time"] ? { eventTime: values["event-time"] } : {}),
    fetchImpl,
  });
  process.stdout.write(`${RUN_GATE_LINE_PREFIX}${JSON.stringify(r.summary)}\n`);
  // #890: a passing verdict's release as read back from the gated tree's objects.
  if (r.release !== null) {
    const bytes = r.release.objects.reduce((n, o) => n + o.bytes.byteLength, 0);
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
