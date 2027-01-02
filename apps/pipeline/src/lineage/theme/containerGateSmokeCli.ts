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
 * #1044: the verify form (image code only). The source release stands in for
 * a theme build A: T's served files with `<slug>`'s lineage.json regenerated
 * (same graph, another `meta.generated_at`), served from a local stub of the
 * run-result host; `--tamper` serves every object with one byte added
 * (expects `candidate_mismatch`, no verdict); `--aggregates-differ` also moves
 * the source's `themes/_quality.json` (an aggregate: A's differs from T's; the
 * gate rebuilds the aggregates, so the verdict is the same and the release
 * does not hold the source's aggregate bytes):
 *
 *   ... containerGateSmokeCli.ts --mode verify --code image --tarball <T.tar.gz> --tip <sha> \
 *     --tree <tree> --slug <slug> [--tamper] [--aggregates-differ] [--verdict-out <file>]
 *
 * #1044 (prefetch): `--prefetch` runs the prefetch order: the stub answers the
 * manifest 202 (`verify_waiting`) twice, then serves it; the request order is
 * printed (`PAPERPILOT_VERIFY_REQUESTS`: T's tarball must come before the
 * first manifest GET). `--source-ends` answers 202 once, then 409
 * `verify_source_not_passed` (the DO ended the wait): no verdict, no release.
 *
 * #1052 (paired path): `--candidate` makes the source A's UNGATED candidate
 * instead of a release: the wrapper's own `buildCandidateBundle` reads
 * `<slug>`'s regenerated lineage from a written file (the CLI's output), the
 * stub serves it as `paperpilot-candidate-v1` (the DO's manifest shape), and
 * V gates it on T with the image's code — the only verdict. With
 * `--prefetch` it is the paired order. `--wrong-kind` serves the OTHER kind
 * than the request names (a release to a candidate V, a candidate to a release
 * V): `not_a_candidate`, no verdict, no release.
 *
 * #1202: `--private` (with `--candidate`) runs the private form on the same
 * input and prints what it leaves (`PAPERPILOT_PRIVATE_RESULT`).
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
  runContainerVerifyGate,
  tarballUrl,
} from "./containerGate.js";
import {
  RUN_RELEASE_LINE_PREFIX,
  RUN_VERIFY_LINE_PREFIX,
  RUN_VERIFY_MANIFEST_PATH,
  RUN_VERIFY_OBJECT_PREFIX,
} from "./containerGateEnv.js";
import { buildCandidateBundle } from "./containerRunCli.js";

/** #992: served repo path → sha256 of every served file in a GitHub-style tarball (`<dir>/…`). */
export function servedShasOfTarball(tarball: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [path, bytes] of servedFilesOfTarball(tarball))
    out.set(path, createHash("sha256").update(bytes).digest("hex"));
  return out;
}

/** #1044: served repo path → bytes of every served file in a GitHub-style tarball. */
export function servedFilesOfTarball(tarball: string): Map<string, Buffer> {
  const dir = mkdtempSync(join(tmpdir(), "replay-p-"));
  const out = new Map<string, Buffer>();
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
        else if (isServedRepoPath(r)) out.set(r, readFileSync(join(dir, r)));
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
        // #1044
        tamper: { type: "boolean" },
        "aggregates-differ": { type: "boolean" },
        // #1044 (prefetch)
        prefetch: { type: "boolean" },
        "source-ends": { type: "boolean" },
        // #1052: the paired path (A's ungated candidate)
        candidate: { type: "boolean" },
        "wrong-kind": { type: "boolean" },
        // #1202
        private: { type: "boolean" },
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
  if (values.mode === "verify") return verifySmoke(values);
  if (values.mode !== undefined && !ingest && !replay) {
    process.stderr.write("usage: --mode is ingest, replay, verify or absent\n");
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
  // #1061: the gate's stage times and G8's vitest workers (CI A/B evidence; numbers only).
  process.stdout.write(
    `PAPERPILOT_GATE_TIMING ${JSON.stringify({
      stages_ms: ("stages_ms" in r ? r.stages_ms : undefined) ?? null,
      vitest_workers: ("vitest_workers" in r ? r.vitest_workers : undefined) ?? null,
    })}\n`,
  );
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

const SMOKE_RESULT_URL = "http://run-result.paperpilot.internal/v1/summary";

/** #1044: a source release (paperpilot-release-v1 shape) of `files` on `tip`. */
export function smokeSourceRelease(
  tip: string,
  files: ReadonlyMap<string, Buffer>,
  eventTime: string,
): Buffer {
  const entries: Record<
    string,
    { sha256: string; size: number; git_blob: string; content_type: string }
  > = {};
  for (const path of [...files.keys()].sort()) {
    const bytes = files.get(path)!;
    entries[path] = {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.byteLength,
      git_blob: createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex"),
      content_type: path.endsWith(".xml") ? "application/xml" : "application/json",
    };
  }
  const m = {
    schema: "paperpilot-release-v1",
    channel: "shadow",
    version_id: "v-20260101T000000Z-000000",
    parent_version_id: null,
    kind: "publish",
    queue_item_id: "shadow-run-verify-smoke-a",
    request_id: "shadow-run-verify-smoke-a",
    base_tip: tip,
    data_commit: tip,
    publisher_commit: null,
    build_epoch: 0,
    image: null,
    inputs: {},
    as_of: eventTime,
    as_of_inputs: { event_time: eventTime, tip_as_of: null },
    files: entries,
    removed: [],
    gates: [],
    held_themes: [],
    created_at: eventTime.replace("Z", ".000Z"),
  };
  return Buffer.from(`${JSON.stringify(m, null, 2)}\n`, "utf-8");
}

/**
 * #1052: A's ungated candidate (apps/api run-candidate.ts CandidateManifest
 * shape; a unit test pins the keys equal) of the wrapper's bundle on T.
 */
export function smokeCandidateManifest(
  tip: string,
  tree: string,
  slug: string,
  bundle: {
    objects: Array<{ sha256: string; bytes: Buffer }>;
    draft: { files: Record<string, string>; event_time: string };
  },
): Buffer {
  const bySha = new Map(bundle.objects.map((o) => [o.sha256, o.bytes]));
  const files: Record<string, { sha256: string; size: number; git_blob: string }> = {};
  for (const path of Object.keys(bundle.draft.files).sort()) {
    const sha256 = bundle.draft.files[path]!;
    const bytes = bySha.get(sha256)!;
    files[path] = {
      sha256,
      size: bytes.byteLength,
      git_blob: createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex"),
    };
  }
  const digestText = Object.keys(bundle.draft.files)
    .sort()
    .map((p) => `${bundle.draft.files[p]} ${p}\n`)
    .join("");
  const m = {
    schema: "paperpilot-candidate-v1",
    kind: "ungated_candidate",
    gated: false,
    channel: "shadow",
    candidate_id: "c-20261201T000000Z-000000",
    run: "verify-smoke-a",
    slot: "shadow-0",
    lane: "quick",
    started_at: Date.parse("2026-11-30T23:50:00Z"),
    base_tip: tip,
    base_tree: tree,
    slug,
    event_time: bundle.draft.event_time,
    files,
    files_sha256: createHash("sha256").update(digestText).digest("hex"),
    removed: [],
    int8_kernel: "x64-vnni",
    features: {},
    created_at: "2026-12-01T00:00:05.000Z",
  };
  return Buffer.from(`${JSON.stringify(m, null, 2)}\n`, "utf-8");
}

/** #1044: the source's event time (in the past: the gate refuses one after now). */
export const SMOKE_EVENT_TIME = "2026-12-01T00:00:00Z";
/** #1044: the aggregate `--aggregates-differ` moves in the source. */
export const SMOKE_AGGREGATE = "data/published/themes/_quality.json";
/** #1044: the key `--aggregates-differ` adds to the source's aggregate (never in V's). */
export const SMOKE_AGGREGATE_MARK = "smoke_source_only";
/** #1044: the source's `<slug>` lineage.json regenerated at this time (same graph). */
export const SMOKE_GENERATED_AT = "2026-11-30T00:00:00.000000Z";

/**
 * #1044: the verify form against a local stub of the run-result host. The
 * source release stands in for theme build A on T (the image's own commit:
 * the image form refuses any other closure): T's served files with
 * `<slug>`'s lineage.json regenerated (same graph, `meta.generated_at`
 * moved, canonical JSON), at {@link SMOKE_EVENT_TIME}.
 */
async function verifySmoke(values: Record<string, string | boolean | undefined>): Promise<number> {
  const { tarball, tip, tree, slug } = values as Record<string, string | undefined>;
  const code = values.code ?? "image";
  if (
    !tarball ||
    !tip ||
    !tree ||
    !slug ||
    (code !== "image" && code !== "tree") ||
    values.lineage
  ) {
    process.stderr.write(
      "usage: --mode verify [--code image|tree] --tarball <T> --tip --tree --slug <slug> [--tamper]\n",
    );
    return 2;
  }
  const tBytes = readFileSync(resolve(tarball));
  const files = servedFilesOfTarball(resolve(tarball));
  const target = `data/published/themes/${slug}/lineage.json`;
  const original = files.get(target);
  if (original === undefined) {
    process.stderr.write(`no ${target} in T\n`);
    return 2;
  }
  const doc = JSON.parse(original.toString("utf-8")) as { meta: Record<string, unknown> };
  doc.meta.generated_at = SMOKE_GENERATED_AT;
  files.set(target, Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, "utf-8"));
  if (values["aggregates-differ"] === true) {
    // A's aggregate is not T's: other CONTENT (#1045 review, low: a value the
    // gate would carry into V's release or verdict if it used A's bytes), so
    // the workflow can require V's verdict and release to equal the run with
    // T's aggregate exactly.
    const aggBytes = files.get(SMOKE_AGGREGATE);
    if (aggBytes === undefined) {
      process.stderr.write(`no ${SMOKE_AGGREGATE} in T\n`);
      return 2;
    }
    const agg = JSON.parse(aggBytes.toString("utf-8")) as Record<string, unknown>;
    agg[SMOKE_AGGREGATE_MARK] = "from-the-source";
    files.set(SMOKE_AGGREGATE, Buffer.from(`${JSON.stringify(agg, null, 2)}\n`, "utf-8"));
  }
  const releaseManifest = smokeSourceRelease(tip, files, SMOKE_EVENT_TIME);
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const bySha = new Map<string, Buffer>();
  for (const bytes of files.values()) bySha.set(sha(bytes), bytes);
  // #1052: A's ungated candidate, built by the wrapper's own builder from a
  // written lineage file (what the theme CLI leaves), at the smoke's event time.
  const candidate = values.candidate === true;
  let candidateManifest: Buffer | null = null;
  if (candidate || values["wrong-kind"] === true) {
    const out = mkdtempSync(join(tmpdir(), "cand-a-"));
    const written = join(out, "lineage.json");
    writeFileSync(written, files.get(target)!);
    const bundle = buildCandidateBundle(written, slug, tip, SMOKE_EVENT_TIME);
    rmSync(out, { recursive: true, force: true });
    if (bundle === null) {
      process.stderr.write("the wrapper built no candidate\n");
      return 2;
    }
    for (const o of bundle.objects) bySha.set(o.sha256, o.bytes);
    candidateManifest = smokeCandidateManifest(tip, tree, slug, bundle);
  }
  // --wrong-kind: the other kind than the request names.
  const wrong = values["wrong-kind"] === true;
  const manifest = candidate !== wrong ? (candidateManifest ?? releaseManifest) : releaseManifest;
  const prefetch = values.prefetch === true || values["source-ends"] === true;
  const requests: string[] = [];
  let manifestGets = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === tarballUrl(tip)) {
      requests.push("GET T");
      return new Response(new Uint8Array(tBytes), { status: 200 });
    }
    const u = new URL(url);
    if (u.hostname !== "run-result.paperpilot.internal") return new Response(null, { status: 404 });
    if (u.pathname === RUN_VERIFY_MANIFEST_PATH) {
      requests.push("GET manifest");
      manifestGets++;
      // #1044 (prefetch): the DO's answers while A generates, then its end.
      if (prefetch && manifestGets <= (values["source-ends"] === true ? 1 : 2))
        return new Response('{"ok":false,"error":"verify_waiting","retryAfter":1}', {
          status: 202,
          headers: { "retry-after": "1" },
        });
      if (values["source-ends"] === true)
        return new Response('{"ok":false,"error":"verify_source_not_passed"}', { status: 409 });
      return new Response(new Uint8Array(manifest), {
        status: 200,
        headers: { "x-paperpilot-sha256": sha(manifest) },
      });
    }
    if (u.pathname.startsWith(RUN_VERIFY_OBJECT_PREFIX)) {
      requests.push("GET object");
      const name = u.pathname.slice(RUN_VERIFY_OBJECT_PREFIX.length);
      let bytes = bySha.get(name);
      if (bytes === undefined) return new Response(null, { status: 404 });
      if (values.tamper === true) bytes = Buffer.concat([bytes, Buffer.from(" ")]);
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { "x-paperpilot-sha256": name },
      });
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  const r = await runContainerVerifyGate({
    lockEgress: null,
    request: {
      tip,
      tree,
      ...(prefetch ? { prefetch: true as const } : {}),
      ...(candidate ? { source: "candidate" as const } : {}),
    },
    limits: { verifyPollMs: 1_000, verifyWaitMaxMs: 60_000 },
    ...(values.private === true ? { privateForm: true as const } : {}),
    resultUrl: SMOKE_RESULT_URL,
    appRoot: getRepoRoot(),
    workParent: tmpdir(),
    fetchImpl,
    // The tree form is passed through on purpose: the verify gate itself refuses it.
    code,
  });
  process.stdout.write(
    `${RUN_VERIFY_LINE_PREFIX}${JSON.stringify({
      base: tip,
      theme_files: r.candidate?.themeFiles.length ?? null,
      aggregates: r.candidate?.aggregates.length ?? null,
      event_time: r.eventTime,
      ...(r.wait !== undefined ? { prefetch: true, polls: r.wait.polls } : {}),
    })}\n`,
  );
  process.stdout.write(`${RUN_GATE_LINE_PREFIX}${JSON.stringify(r.summary)}\n`);
  // #1061: the gate's stage times and G8's vitest workers (CI A/B evidence; numbers only).
  process.stdout.write(
    `PAPERPILOT_GATE_TIMING ${JSON.stringify({
      stages_ms: ("stages_ms" in r ? r.stages_ms : undefined) ?? null,
      vitest_workers: ("vitest_workers" in r ? r.vitest_workers : undefined) ?? null,
    })}\n`,
  );
  // #1044 (prefetch): the order the stub saw (T before the first manifest GET).
  process.stdout.write(`PAPERPILOT_VERIFY_REQUESTS ${JSON.stringify(requests)}\n`);
  if (r.privateResult !== undefined)
    process.stdout.write(
      `PAPERPILOT_PRIVATE_RESULT ${JSON.stringify({ image_commit: r.privateResult.manifest.image_commit, files: Object.keys(r.privateResult.manifest.files), objects: r.privateResult.objects.length, release: r.release !== null })}\n`,
    );
  if (r.release !== null && r.candidate !== null) {
    const release = r.release;
    const bytes = release.objects.reduce((n, o) => n + o.bytes.byteLength, 0);
    // The candidate the gate read must be the source's bytes, in the release too.
    const same = r.candidate.themeFiles.every(
      (path) => release.draft.files[path] === sha(files.get(path)!),
    );
    // The aggregates are the gate's own rebuild, never the source's bytes.
    const aggregatesFromSource = r.candidate.aggregates.some(
      (path) => release.draft.files[path] === sha(files.get(path)!),
    );
    // The source-only key must not reach any byte of V's release.
    const markInRelease = release.objects.some((o) => o.bytes.includes(SMOKE_AGGREGATE_MARK));
    process.stdout.write(
      `${RUN_RELEASE_LINE_PREFIX}${JSON.stringify({ objects: release.objects.length, files: Object.keys(release.draft.files).length, inputs: Object.keys(release.draft.inputs).length, bytes, files_sha256: release.draft.files_sha256, aggregates_from_source: aggregatesFromSource, source_mark_in_release: markInRelease, candidate_is_source: same })}\n`,
    );
  }
  if (r.verdict !== null) {
    for (const f of r.verdict.failures)
      process.stdout.write(`  ${f.gate} ${f.slug ?? "-"}: ${f.detail}\n`);
    if (typeof values["verdict-out"] === "string")
      writeFileSync(values["verdict-out"], `${JSON.stringify(r.verdict, null, 2)}\n`);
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
