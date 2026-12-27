// #1054 (design 57 §19.6 PR-e, CX6–CX10): the job-side provenance check
// (prod-provenance.ts `proveVerifyProvenance`). The Worker re-reads V's
// DO-written release manifest, run manifest and gate.json metadata, and A's
// manifest by the sha256 V's DO pinned, from the shadow bucket; and T's
// served blobs and the theme's lineage.json from GitHub (read only). The
// Container's word is never evidence. Both source forms: the #1052
// candidate and the #1044 release. Paths are built from SERVED_REPO_PREFIX /
// SERVED_EXACT_PATHS (this test reads no repo file).

import { createHash } from "node:crypto";
import { SERVED_EXACT_PATHS, SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { describe, expect, it } from "vitest";
import {
  PIPELINE_CANDIDATE_KEY_RE,
  PIPELINE_RELEASE_KEY_RE,
  PIPELINE_SHADOW_ONLY_FEATURES,
} from "../../src/pipeline/container-env.js";
import { CANDIDATE_FILE_NAMES } from "../../src/pipeline/run-candidate.js";
import { VERIFY_META_KEYS, VERIFY_SOURCE_META } from "../../src/pipeline/run-verify.js";
import { GitHubReader } from "../../src/publisher/commit-client.js";
import { createInstallationToken } from "../../src/publisher/github-app.js";
import {
  PROVENANCE_CANDIDATE_FILES,
  PROVENANCE_CANDIDATE_KEY_RE,
  PROVENANCE_MARKER_META,
  PROVENANCE_RELEASE_KEY_RE,
  PROVENANCE_SHADOW_ONLY_FEATURES,
  PROVENANCE_SOURCE_META,
  ProvenanceRefusal,
  parseProvenanceInput,
  proveVerifyProvenance,
} from "../../src/publisher/prod-provenance.js";
import {
  claim,
  emptyPublisherState,
  enqueue,
  GATE_IDS,
  GATE_VERDICT_SCHEMA,
  type RuleContext,
  registerVersionInternal,
} from "../../src/publisher/rules.js";
import type { ReleaseBucket } from "../../src/publisher/shadow-build.js";
import { FakeGitHub } from "./fake-github.js";
import { prodFresh } from "./harness.js";

const MIN = 60_000;
const A_START = Date.UTC(2026, 11, 28, 2, 0, 0);
const NOW = A_START + 6 * MIN;
const THEMES = `${SERVED_REPO_PREFIX}themes/`;
const theme = (slug: string, name = "lineage.json") => `${THEMES}${slug}/${name}`;
const QUALITY = SERVED_EXACT_PATHS[1]!;
const A_RUN = "a-run-1";
const V_RUN = "v-run-1";
const CAND_KEY = "candidates/shadow/20261228T020400Z-c-20261228T020000Z-123456.json";
const A_KEY = "releases/shadow/20261228T020400Z-v-20261228T020000Z-123456.json";
const V_KEY = "releases/shadow/20261228T020500Z-v-20261228T020100Z-abcdef.json";
const V_VERSION = "v-20261228T020100Z-abcdef";
const A_VERSION = "v-20261228T020000Z-123456";
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const gitBlob = (s: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(s, "utf8")}\0`)
    .update(s, "utf8")
    .digest("hex");
const lineage = (nodes: number, edges: number) =>
  `${JSON.stringify(
    {
      nodes: Array.from({ length: nodes }, (_, i) => ({ id: `n${i}` })),
      edges: Array.from({ length: edges }, (_, i) => ({ id: `e${i}` })),
    },
    null,
    2,
  )}\n`;
/** core served-paths `servedFilesDigestText` + sha256 (the gate's `files_sha256`). */
const filesDigest = (files: Record<string, string>) =>
  sha256(
    Object.keys(files)
      .sort()
      .map((p) => `${files[p]} ${p}\n`)
      .join(""),
  );

// ------------------------------------------------------------ fakes

class Bucket implements ReleaseBucket {
  objects = new Map<string, { body: string; meta?: Record<string, string> }>();
  puts = 0;
  set(key: string, body: string, meta?: Record<string, string>) {
    this.objects.set(key, { body, ...(meta ? { meta } : {}) });
  }
  async get(key: string) {
    const o = this.objects.get(key);
    if (!o) return null;
    const bytes = new TextEncoder().encode(o.body);
    return {
      size: bytes.byteLength,
      text: async () => o.body,
      arrayBuffer: async () => bytes.buffer.slice(0) as ArrayBuffer,
      ...(o.meta ? { customMetadata: o.meta } : {}),
    };
  }
  async head(key: string) {
    return this.objects.has(key) ? {} : null;
  }
  async put(): Promise<null> {
    this.puts += 1;
    throw new Error("the provenance check never writes");
  }
}

const REPO = { owner: "owner", repo: "repo" };
async function reader(gh: FakeGitHub): Promise<GitHubReader> {
  const token = await createInstallationToken({
    fetch: gh.fetch,
    appJwt: "a.b.c",
    installationId: "7",
    repo: REPO,
    scope: "read",
  });
  return new GitHubReader(gh.fetch, token, REPO);
}

interface Opts {
  form?: "candidate" | "release";
  /** Edits of V's served files (path → content; null = absent). */
  vFiles?: Record<string, string | null>;
  /** Extra / changed files at T. */
  tFiles?: Record<string, string | null>;
  cand?: (c: Record<string, unknown>) => void;
  candAfterPin?: (c: Record<string, unknown>) => void;
  aRelease?: (m: Record<string, unknown>) => void;
  aRun?: (m: Record<string, unknown>) => void;
  /** A's aggregates (release form; default = V's). */
  aAggregates?: Record<string, string>;
  marker?: (m: Record<string, unknown>) => void;
  release?: (m: Record<string, unknown>) => void;
  run?: (m: Record<string, unknown>) => void;
  meta?: (m: Record<string, string>) => void;
  /** Write nothing for V's release (V failed / never ran). */
  noRelease?: boolean;
  aggregatesMatch?: boolean | null;
}

async function world(opts: Opts = {}) {
  const form = opts.form ?? "candidate";
  const gh = new FakeGitHub();
  const tFiles: Record<string, string> = {
    [SERVED_EXACT_PATHS[0]!]: '{"themes":["alpha","beta"]}\n',
    [SERVED_EXACT_PATHS[1]!]: '{"generated_at":"2026-12-27T00:00:00Z"}\n',
    [SERVED_EXACT_PATHS[2]!]: '{"rows":[]}\n',
    [theme("alpha")]: lineage(2, 1),
    [theme("beta")]: lineage(5, 5),
  };
  for (const [p, c] of Object.entries(opts.tFiles ?? {}))
    if (c === null) delete tFiles[p];
    else tFiles[p] = c;
  const T = gh.seedCommit([], tFiles, { date: iso(A_START - 10 * MIN) });
  gh.refs.set("heads/develop", T);
  const vFiles: Record<string, string> = {
    ...tFiles,
    [theme("alpha")]: lineage(3, 2),
    // V rebuilt the aggregates (a new generated_at)
    [QUALITY]: '{"generated_at":"2026-12-28T02:04:00Z"}\n',
  };
  for (const [p, c] of Object.entries(opts.vFiles ?? {}))
    if (c === null) delete vFiles[p];
    else vFiles[p] = c;
  const bucket = new Bucket();
  const entry = (c: string) => ({
    sha256: sha256(c),
    size: Buffer.byteLength(c),
    git_blob: gitBlob(c),
  });
  for (const c of Object.values(vFiles)) bucket.set(`objects/sha256/${sha256(c)}`, c);
  const eventTime = iso(A_START + 3 * MIN);

  // ---- A
  let marker: Record<string, unknown>;
  if (form === "candidate") {
    const candFiles = { [theme("alpha")]: entry(vFiles[theme("alpha")]!) };
    const c: Record<string, unknown> = {
      schema: "paperpilot-candidate-v1",
      kind: "ungated_candidate",
      gated: false,
      channel: "shadow",
      candidate_id: "c-20261228T020000Z-123456",
      run: A_RUN,
      slot: "shadow-0",
      lane: "quick",
      started_at: A_START,
      base_tip: T,
      base_tree: gh.commits.get(T)!.tree,
      slug: "alpha",
      event_time: eventTime,
      files: candFiles,
      files_sha256: filesDigest({ [theme("alpha")]: candFiles[theme("alpha")]!.sha256 }),
      removed: [],
      int8_kernel: "x64-vnni",
      features: { arxiv_html: "on", arxiv_html_max_fetches: "10" },
      created_at: iso(A_START + 4 * MIN),
    };
    opts.cand?.(c);
    const pinned = `${JSON.stringify(c, null, 2)}\n`;
    opts.candAfterPin?.(c);
    bucket.set(CAND_KEY, `${JSON.stringify(c, null, 2)}\n`);
    marker = {
      run: A_RUN,
      slot: "shadow-0",
      manifest_key: CAND_KEY,
      manifest_sha256: sha256(pinned),
      files_sha256: c.files_sha256,
      features: c.features,
      shadow_only: [],
      int8_kernel: "x64-vnni",
      source: "candidate",
    };
  } else {
    const aFiles: Record<string, string> = { ...vFiles, ...(opts.aAggregates ?? {}) };
    const aEntries = Object.fromEntries(
      Object.entries(aFiles).map(([p, c]) => [
        p,
        { ...entry(c), content_type: "application/json" },
      ]),
    );
    const a: Record<string, unknown> = {
      schema: "paperpilot-release-v1",
      channel: "shadow",
      version_id: A_VERSION,
      parent_version_id: null,
      kind: "publish",
      queue_item_id: `shadow-run-${A_RUN}`,
      request_id: `shadow-run-${A_RUN}`,
      base_tip: T,
      data_commit: T,
      publisher_commit: null,
      build_epoch: 0,
      image: null,
      inputs: {},
      as_of: eventTime,
      as_of_inputs: { event_time: eventTime, tip_as_of: null },
      files: aEntries,
      removed: [],
      gates: GATE_IDS.map((id) => ({ id, result: "passed", ms: 0 })),
      held_themes: [],
      created_at: iso(A_START + 4 * MIN),
      int8_kernel: "x64-vnni",
      gate_code: "image",
      gate_code_record: "b".repeat(64),
    };
    opts.aRelease?.(a);
    const aBytes = `${JSON.stringify(a, null, 2)}\n`;
    bucket.set(A_KEY, aBytes);
    const aRun: Record<string, unknown> = {
      schema: "pipeline-shadow-manifest-v1",
      slot: "shadow-0",
      runId: A_RUN,
      lane: "quick",
      startedAt: A_START,
      features: { arxiv_html: "on" },
      // A's own words (summary, verdict): never read by the check (CX6)
      summary: { gate_verdict: { verdict: "pass", files_sha256: "0".repeat(64) } },
      files: [],
      notStored: [],
      gate_code_requested: "image",
    };
    opts.aRun?.(aRun);
    bucket.set(`shadow/shadow-0/${A_RUN}/manifest.json`, `${JSON.stringify(aRun, null, 2)}\n`);
    marker = {
      run: A_RUN,
      slot: "shadow-0",
      manifest_key: A_KEY,
      manifest_sha256: sha256(aBytes),
      tree: "e".repeat(40),
      files_sha256: filesDigest(
        Object.fromEntries(Object.entries(aFiles).map(([p, c]) => [p, sha256(c)])),
      ),
      features: { arxiv_html: "on" },
      shadow_only: [],
      int8_kernel: "x64-vnni",
    };
  }
  opts.marker?.(marker);

  // ---- V (every record DO-written, from V's run record)
  const vEntries = Object.fromEntries(
    Object.entries(vFiles).map(([p, c]) => [p, { ...entry(c), content_type: "application/json" }]),
  );
  const aggregatesMatch =
    opts.aggregatesMatch !== undefined ? opts.aggregatesMatch : form === "candidate" ? null : true;
  const release: Record<string, unknown> = {
    schema: "paperpilot-release-v1",
    channel: "shadow",
    version_id: V_VERSION,
    parent_version_id: null,
    kind: "publish",
    queue_item_id: `shadow-run-${V_RUN}`,
    request_id: `shadow-run-${V_RUN}`,
    base_tip: T,
    data_commit: T,
    publisher_commit: null,
    build_epoch: 0,
    image: null,
    inputs: {},
    as_of: eventTime,
    as_of_inputs: { event_time: eventTime, tip_as_of: null },
    files: vEntries,
    removed: [],
    gates: GATE_IDS.map((id) => ({ id, result: "passed", ms: 0 })),
    held_themes: [],
    created_at: iso(A_START + 5 * MIN),
    gate_code: "image",
    gate_code_record: "d".repeat(64),
    verify: { ...marker, aggregates_match: aggregatesMatch },
  };
  opts.release?.(release);
  if (!opts.noRelease) bucket.set(V_KEY, `${JSON.stringify(release, null, 2)}\n`);
  const run: Record<string, unknown> = {
    schema: "pipeline-shadow-manifest-v1",
    slot: "shadow-1",
    runId: V_RUN,
    lane: "background",
    startedAt: A_START + MIN,
    features: {},
    summary: null,
    files: [],
    notStored: [],
    gate_code_requested: "image",
    verify: structuredClone(marker),
  };
  opts.run?.(run);
  bucket.set(`shadow/shadow-1/${V_RUN}/manifest.json`, `${JSON.stringify(run, null, 2)}\n`);
  const meta: Record<string, string> = {
    runId: V_RUN,
    verify_run: marker.run as string,
    verify_slot: marker.slot as string,
    verify_manifest: marker.manifest_key as string,
    verify_manifest_sha256: marker.manifest_sha256 as string,
    verify_shadow_only: JSON.stringify(marker.shadow_only),
    ...(marker.source === "candidate" ? { verify_source: "candidate" } : {}),
  };
  opts.meta?.(meta);
  const verdict = {
    schema: GATE_VERDICT_SCHEMA,
    mode: "publish",
    verdict: "pass",
    tip: T,
    tree: "e".repeat(40),
    files_sha256: filesDigest(
      Object.fromEntries(Object.entries(vFiles).map(([p, c]) => [p, sha256(c)])),
    ),
    gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
  };
  bucket.set(`shadow/shadow-1/${V_RUN}/gate.json`, JSON.stringify(verdict), meta);
  const github = await reader(gh);
  const input = { slot: "shadow-1", run_id: V_RUN, manifest_key: V_KEY, request_slug: "alpha" };
  return {
    gh,
    bucket,
    T,
    input,
    prove: (over: Record<string, unknown> = {}, now = NOW) =>
      proveVerifyProvenance({ bucket, github, now: () => now }, { ...input, ...over }),
  };
}

async function refused(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ProvenanceRefusal) return e.code;
    throw e;
  }
  return "accepted";
}

// ------------------------------------------------------------ tests

describe("#1054: proveVerifyProvenance builds the proof from DO-written records only", () => {
  it("candidate form: the proof names V, A by its pin, the one theme and V's aggregates", async () => {
    const w = await world();
    const r = await w.prove();
    expect(r.provenance.source).toMatchObject({
      form: "candidate",
      run: A_RUN,
      manifest_key: CAND_KEY,
      lane: "quick",
      started_at: A_START,
      slug: "alpha",
    });
    expect(r.provenance.aggregates_match).toBeNull();
    expect(r.provenance.theme_size).toEqual({
      before: { nodes: 2, edges: 1 },
      after: { nodes: 3, edges: 2 },
    });
    expect(r.aggregates_unverified).toEqual([]);
    expect(r.themes).toEqual(["alpha"]);
    expect(r.base_tip).toBe(w.T);
    // read only: no GitHub write, no R2 write
    expect(w.gh.writes().filter((q) => !q.path.includes("access_tokens"))).toEqual([]);
    expect(w.bucket.puts).toBe(0);
  });

  it("release form (#1044): A's release re-read by its pin; the aggregate match re-done", async () => {
    const w = await world({ form: "release" });
    const r = await w.prove();
    expect(r.provenance.source.form).toBe("release");
    expect(r.provenance.aggregates_match).toBe(true);
  });

  it("end to end: the DO registers the proof on an injected prod channel", async () => {
    const w = await world();
    const r = await w.prove();
    const s = emptyPublisherState();
    const c: RuleContext = { now: NOW, newId: () => "id1", channels: ["shadow", "prod"] };
    enqueue(
      s,
      { ...c, now: A_START },
      {
        kind: "publish",
        channel: "prod",
        request_id: "req-1",
        payload: { slug: "alpha", event_time: iso(A_START) },
      },
      { container: true },
    );
    const lease = claim(s, c).body.lease_id as string;
    const reg = registerVersionInternal(s, c, lease, {
      version_id: "v-20261228T020600Z-000001",
      base_tip: r.base_tip,
      will_commit: true,
      themes: r.themes,
      gate: r.gate,
      cursor_from: null,
      aggregates_unverified: r.aggregates_unverified,
      verify_provenance: r.provenance,
      ...prodFresh(s, r.base_tip),
    });
    expect(reg.status).toBe(200);
  });

  it("the input is exact (a channel key or an unknown slot is refused)", () => {
    const ok = { slot: "shadow-1", run_id: V_RUN, manifest_key: V_KEY, request_slug: "alpha" };
    expect(() => parseProvenanceInput({ ...ok, channel: "prod" })).toThrow(ProvenanceRefusal);
    expect(() => parseProvenanceInput({ ...ok, slot: "prod-0" })).toThrow(ProvenanceRefusal);
    expect(() => parseProvenanceInput({ ...ok, manifest_key: CAND_KEY })).toThrow(
      ProvenanceRefusal,
    );
    expect(parseProvenanceInput(ok)).toEqual(ok);
  });

  it("mirrors the pipeline's constants (keys, marker metadata, shadow-only features, file names)", () => {
    expect(PROVENANCE_CANDIDATE_KEY_RE.source).toBe(PIPELINE_CANDIDATE_KEY_RE.source);
    expect(
      PROVENANCE_RELEASE_KEY_RE.source.replace("(v-", "v-").replace(")\\.json", "\\.json"),
    ).toBe(PIPELINE_RELEASE_KEY_RE.source);
    expect([...PROVENANCE_MARKER_META]).toEqual([...VERIFY_META_KEYS]);
    expect(PROVENANCE_SOURCE_META).toBe(VERIFY_SOURCE_META);
    expect([...PROVENANCE_SHADOW_ONLY_FEATURES]).toEqual([...PIPELINE_SHADOW_ONLY_FEATURES]);
    expect([...PROVENANCE_CANDIDATE_FILES]).toEqual([...CANDIDATE_FILE_NAMES]);
  });
});

describe("#1054 CX6: A's own words are never evidence", () => {
  it("A's own release (a theme build, no DO verify marker) is refused as a prod source", async () => {
    const w = await world({ form: "release" });
    expect(await refused(w.prove({ slot: "shadow-0", run_id: A_RUN, manifest_key: A_KEY }))).toBe(
      "verify_marker_missing",
    );
  });

  it("A's run summary claiming another verdict changes nothing (it is never read)", async () => {
    const w = await world({
      form: "release",
      aRun: (m) => {
        m.summary = { gate_verdict: { verdict: "fail" }, aggregates: "forged" };
      },
    });
    expect((await w.prove()).provenance.aggregates_match).toBe(true);
  });
});

describe("#1054 CX7: another run's candidate or bytes that are not A's", () => {
  it("A's manifest rewritten after V's start (sha256 differs from the pin)", async () => {
    const w = await world({
      candAfterPin: (c) => {
        c.lane = "quick ";
      },
    });
    expect(await refused(w.prove())).toBe("verify_source_changed");
  });

  it("the pin names another run's candidate", async () => {
    const w = await world({
      cand: (c) => {
        c.run = "other-run";
      },
    });
    expect(await refused(w.prove())).toBe("verify_source_invalid");
  });

  it("V's served theme bytes differ from A's candidate", async () => {
    const w = await world({
      cand: (c) => {
        const files = c.files as Record<string, { sha256: string }>;
        files[theme("alpha")]!.sha256 = sha256("other bytes");
        c.files_sha256 = filesDigest({ [theme("alpha")]: sha256("other bytes") });
      },
      marker: (m) => {
        m.files_sha256 = filesDigest({ [theme("alpha")]: sha256("other bytes") });
      },
    });
    expect(await refused(w.prove())).toBe("verify_candidate_mismatch");
  });

  it("an object whose bytes are not its name", async () => {
    const w = await world();
    const key = `objects/sha256/${sha256(lineage(3, 2))}`;
    w.bucket.set(key, lineage(4, 2));
    expect(await refused(w.prove())).toBe("object_corrupt");
  });

  it("a changed file whose git blob id is not its bytes'", async () => {
    const w = await world({
      release: (m) => {
        const files = m.files as Record<string, { git_blob: string }>;
        files[theme("alpha")]!.git_blob = "0".repeat(40);
      },
    });
    expect(await refused(w.prove())).toBe("object_corrupt");
  });

  it("release form: A's theme file differs from V's", async () => {
    const w = await world({ form: "release", aAggregates: { [theme("alpha")]: lineage(9, 9) } });
    w.bucket.set(`objects/sha256/${sha256(lineage(9, 9))}`, lineage(9, 9));
    expect(await refused(w.prove())).toBe("verify_candidate_mismatch");
  });
});

describe("#1054 CX8: no marker, half a marker, a marker the records disagree on", () => {
  it("V's release without the verify marker", async () => {
    const w = await world({ release: (m) => void delete m.verify });
    expect(await refused(w.prove())).toBe("verify_marker_missing");
  });

  for (const k of [
    "verify_run",
    "verify_slot",
    "verify_manifest",
    "verify_manifest_sha256",
    "verify_shadow_only",
    "verify_source",
  ]) {
    it(`gate.json without ${k} (half a marker)`, async () => {
      const w = await world({ meta: (m) => void delete m[k] });
      expect(await refused(w.prove())).toBe("verify_marker_half");
    });
  }

  it("V's run manifest names another marker", async () => {
    const w = await world({
      run: (m) => {
        (m.verify as Record<string, unknown>).run = "other-run";
      },
    });
    expect(await refused(w.prove())).toBe("verify_marker_mismatch");
  });

  it("a marker with an unknown key, or naming V itself", async () => {
    const w = await world({
      marker: (m) => {
        m.extra = 1;
      },
    });
    expect(await refused(w.prove())).toBe("verify_marker_invalid");
    const s = await world({
      marker: (m) => {
        m.run = V_RUN;
      },
    });
    expect(await refused(s.prove())).toBe("verify_marker_invalid");
  });

  it("a replay marker on gate.json", async () => {
    const w = await world({
      meta: (m) => {
        m.replay_promoted = "x";
      },
    });
    expect(await refused(w.prove())).toBe("replay_release");
  });
});

describe("#1054 CX9: not the image's code", () => {
  it("no confirmed gate_code (an old image or an unconfirmed record)", async () => {
    const a = await world({ release: (m) => void delete m.gate_code });
    expect(await refused(a.prove())).toBe("verify_not_image");
    const b = await world({ release: (m) => void delete m.gate_code_record });
    expect(await refused(b.prove())).toBe("verify_not_image");
    const c = await world({ run: (m) => void delete m.gate_code_requested });
    expect(await refused(c.prove())).toBe("verify_not_image");
  });
});

describe("#1054 CX10: V did not finish, or finished too late", () => {
  it("no release of V (V failed or never started)", async () => {
    const w = await world({ noRelease: true });
    expect(await refused(w.prove())).toBe("manifest_missing");
  });

  it("past the request's 30 minutes: refused; a V' inside them: accepted", async () => {
    const w = await world();
    expect(await refused(w.prove({}, A_START + 31 * MIN))).toBe("verify_request_expired");
    expect((await w.prove({}, A_START + 29 * MIN)).provenance.verify.run).toBe(V_RUN);
  });
});

describe("#1054: the refusals that close prod to anything but one growing theme", () => {
  it("a shadow-only feature (on A's record or in the marker)", async () => {
    const a = await world({
      cand: (c) => {
        (c.features as Record<string, string>).s2_readahead_early = "on";
      },
    });
    expect(await refused(a.prove())).toBe("verify_shadow_only");
    const b = await world({
      marker: (m) => {
        m.shadow_only = ["s2_readahead_early"];
      },
    });
    expect(await refused(b.prove())).toBe("verify_shadow_only");
  });

  it("a background A (D-57-37)", async () => {
    const w = await world({
      cand: (c) => {
        c.lane = "background";
      },
    });
    expect(await refused(w.prove())).toBe("verify_lane_not_quick");
  });

  it("a deletion: V's release removes, or lacks a served file of T", async () => {
    const a = await world({
      release: (m) => {
        m.removed = [theme("beta")];
      },
    });
    expect(await refused(a.prove())).toBe("verify_removes_files");
    const b = await world({
      tFiles: { [theme("gamma")]: lineage(1, 0) },
      vFiles: { [theme("gamma")]: null },
    });
    expect(await refused(b.prove())).toBe("verify_removes_files");
  });

  it("a shrinking theme", async () => {
    const w = await world({ vFiles: { [theme("alpha")]: lineage(1, 2) } });
    expect(await refused(w.prove())).toBe("verify_theme_shrinks");
  });

  it("not the requested theme; two themes changed", async () => {
    const a = await world();
    expect(await refused(a.prove({ request_slug: "beta" }))).toBe("verify_theme_not_requested");
    const b = await world({ vFiles: { [theme("beta")]: lineage(6, 6) } });
    expect(await refused(b.prove())).toBe("verify_theme_mismatch");
  });

  it("the event time: V's differs from A's, or lies outside A's run", async () => {
    const a = await world({
      cand: (c) => {
        c.event_time = iso(A_START + 2 * MIN);
      },
    });
    expect(await refused(a.prove())).toBe("verify_event_time_mismatch");
    const late = iso(A_START + 20 * MIN);
    const b = await world({
      cand: (c) => {
        c.event_time = late;
      },
      release: (m) => {
        m.as_of_inputs = { event_time: late, tip_as_of: null };
      },
    });
    expect(await refused(b.prove())).toBe("verify_event_time_out_of_range");
  });

  it("A not on x64-vnni", async () => {
    const w = await world({
      cand: (c) => {
        c.int8_kernel = "x64-maddubs";
      },
    });
    expect(await refused(w.prove())).toBe("verify_source_kernel");
  });

  it("release form: aggregates that did not match are refused; a marker claiming a match is re-checked", async () => {
    const other = { [QUALITY]: '{"generated_at":"2026-12-28T02:03:00Z"}\n' };
    const a = await world({ form: "release", aAggregates: other, aggregatesMatch: false });
    expect(await refused(a.prove())).toBe("verify_aggregates_mismatch");
    const b = await world({ form: "release", aAggregates: other, aggregatesMatch: true });
    expect(await refused(b.prove())).toBe("verify_marker_mismatch");
  });

  it("candidate form: a match claim where nothing can be compared", async () => {
    const w = await world({ aggregatesMatch: true });
    expect(await refused(w.prove())).toBe("verify_marker_mismatch");
  });
});
