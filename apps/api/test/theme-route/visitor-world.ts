// #1108 PR 6: a visitor's request end to end in memory. Real: both Durable
// Objects (ledger and Publisher), RoutedRuns' own functions, the preflight, the
// check, the publish job with its proof, the hand-over, the patrol. Fakes: the
// Container slots, GitHub (git objects and Actions), R2, the site, the engine.

import { createHash } from "node:crypto";
import {
  SERVED_EXACT_PATHS,
  SERVED_REPO_PREFIX,
  servedFilesDigestText,
} from "@paperpilot/core/served-paths";
import { vi } from "vitest";
import { fromRows, Publisher } from "../../src/durable/publisher-object.js";
import { readObjectsOnce } from "../../src/publisher/reads.js";
import { GATE_IDS, GATE_VERDICT_SCHEMA } from "../../src/publisher/rules.js";
import type { ReleaseBucket } from "../../src/publisher/shadow-build.js";
import { tellBreaker } from "../../src/theme-route/breaker-alert.js";
import type { StepRunner } from "../../src/theme-route/drive.js";
import { freshKeeper } from "../../src/theme-route/fresh.js";
import { gitHubHands, patReader, type RouteWorkflow } from "../../src/theme-route/github.js";
import { runPatrol } from "../../src/theme-route/patrol.js";
import {
  driveVisitor,
  type VisitorDeps,
  type VisitorParams,
} from "../../src/theme-route/visitor.js";
import { memoryState } from "../publisher/harness.js";
import { CONFIG, type Cut, createWorld, type Engine, FILES, idOf, MIN, THEMES } from "./world.js";

export const SLUG = "alpha-net";
export const THEME = "Alpha Net";
export const ID = idOf(1, "theme");
const PAT = "pat-x";
const V_KEY = "releases/shadow/20270201T090500Z-v-20270201T090100Z-abcdef.json";
const CAND_KEY = "candidates/shadow/20270201T090400Z-c-20270201T090000Z-123456.json";
export const LINEAGE = `${SERVED_REPO_PREFIX}themes/${SLUG}/lineage.json`;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const gitBlob = (s: string) =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(s)}\0`)
    .update(s)
    .digest("hex");

/** A private R2 bucket: get / head / put with `onlyIf` (create-only, or the etag read). */
export class Bucket implements ReleaseBucket {
  data = new Map<string, string>();
  meta = new Map<string, Record<string, string>>();
  puts: string[] = [];
  etag = (key: string) => sha256(this.data.get(key) ?? "");
  async get(key: string) {
    const t = this.data.get(key);
    if (t === undefined) return null;
    const b = new TextEncoder().encode(t);
    return {
      customMetadata: this.meta.get(key),
      etag: this.etag(key),
      size: b.byteLength,
      text: async () => t,
      arrayBuffer: async () => b.slice().buffer as ArrayBuffer,
    };
  }
  async head(key: string) {
    return this.data.has(key) ? { key } : null;
  }
  async put(
    key: string,
    value: string,
    options?: { onlyIf?: Headers | { etagMatches: string } },
  ): Promise<unknown | null> {
    const only = options?.onlyIf;
    if (only instanceof Headers) {
      if (only.get("if-none-match") === "*" && this.data.has(key)) return null;
    } else if (only && !(this.data.has(key) && this.etag(key) === only.etagMatches)) return null;
    this.puts.push(key);
    this.data.set(key, value);
    return { key };
  }
}

export interface ActionsRun {
  id: number;
  file: RouteWorkflow;
  title: string;
  head_sha: string;
  created_at: number;
  updated_at: number;
  conclusion: string | null;
  inputs: Record<string, string>;
}
const DURATION: Record<string, number> = {
  "pages.yml": 7 * MIN,
  "tests.yml": 4 * MIN,
  "theme-on-demand.yml": 8 * MIN,
  "alert.yml": 0,
};

export function createVisitorWorld(opts: { nodes?: number; truncated?: boolean } = {}) {
  const base = createWorld();
  const { gh } = base;
  const shadow = new Bucket();
  const prod = new Bucket();
  const storage = memoryState();
  const w = {
    ...base,
    shadow,
    prod,
    storage,
    /** PUBLISHER_ENABLED as the Durable Object has it. */
    doEnabled: true,
    ops: [] as string[],
    /** Loses the call before it arrives, or its answer. Return true to lose. */
    losePublisher: null as null | ((op: string) => "before" | "after" | null),
    loseLedger: null as null | ((op: string, body: unknown) => "before" | "after" | null),
    runs1: [] as ActionsRun[],
    site: new Set<string>(["beta"]),
    /** The run list answers 500 / leaves these ids out. */
    searchDown: false,
    hidden: new Set<number>(),
    /** What the next runs of a workflow end with; default success. `stale`: a
     * pages.yml run that is green and deployed nothing. */
    results: { "pages.yml": [], "tests.yml": [], "theme-on-demand.yml": [] } as Record<
      string,
      string[]
    >,
    pagesOnPush: true,
    loseDispatch: false,
    /** The KV key `theme_fresh` (#1158); missing = off. */
    themeFresh: null as string | null,
    /** Runs before that key is read. */
    beforeFreshKey: async (): Promise<void> => {},
    /** A GitHub build looks at develop here, and again at its promote. */
    checkout: new Map<number, boolean>(),
    /** What happens as time goes by; a test may put its own around it. */
    settle: async (): Promise<void> => {},
  };

  // ---------------------------------------------------------- develop
  const files: Record<string, string> = {
    ...FILES,
    [SERVED_EXACT_PATHS[0]!]: '[{"slug":"beta"}]\n',
    [SERVED_EXACT_PATHS[1]!]: '{"generated_at":"2027-01-31T00:00:00Z"}\n',
    [SERVED_EXACT_PATHS[2]!]: '{"rows":[]}\n',
    [`${THEMES}beta/lineage.json`]: '{"nodes":[],"edges":[]}\n',
  };
  const root = gh.seedCommit([], files, { date: iso(Date.now() - 10 * MIN) });
  gh.refs.set("heads/develop", root);
  w.imageCommit = root;
  base.imageCommit = root;
  gh.tokens.set(PAT, { permissions: { contents: "read" }, login: "owner", revoked: false });
  const develop = () => gh.refs.get("heads/develop")!;
  const has = (commit: string, slug = SLUG) =>
    [...gh.flat(gh.commits.get(commit)!.tree).keys()].some((p) =>
      p.startsWith(`${THEMES}${slug}/`),
    );

  // ---------------------------------------------------------- Actions
  let seq = 100;
  const startRun = (file: RouteWorkflow, inputs: Record<string, string> = {}): ActionsRun => {
    seq += 1;
    const run: ActionsRun = {
      id: seq,
      file,
      title: `theme-on-demand: ${inputs.theme ?? "manual"} / ${inputs.request_id ?? "manual"}`,
      head_sha: develop(),
      created_at: Date.now(),
      updated_at: Date.now(),
      conclusion: null,
      inputs,
    };
    w.runs1.unshift(run);
    if (file === "theme-on-demand.yml") w.checkout.set(seq, has(develop()));
    return run;
  };
  /** Every push to develop: pages.yml starts by itself. */
  let pushed = root;
  const onPush = () => {
    if (develop() === pushed) return;
    pushed = develop();
    if (w.pagesOnPush) startRun("pages.yml");
  };
  const push = (changes: Record<string, string>) => {
    gh.refs.set("heads/develop", gh.seedCommit([develop()], changes));
    onPush();
  };
  /** GitHub's own build: `new_only` looks at the checkout and at the tip (#1108 PR 1). */
  const build = (run: ActionsRun): string => {
    const wanted = w.results["theme-on-demand.yml"]!.shift() ?? "success";
    if (wanted !== "success") return wanted === "nothing" ? "success" : wanted;
    const known = w.checkout.get(run.id) || has(develop());
    if (run.inputs.new_only === "true" && known) return "success";
    push({
      [LINEAGE]: `{"by":"github","run":${run.id},"nodes":[],"edges":[]}\n`,
      [SERVED_EXACT_PATHS[0]!]: `[{"slug":"beta"},{"slug":"${SLUG}"}]\n`,
    });
    return "success";
  };
  const finish = (run: ActionsRun) => {
    run.updated_at = Date.now();
    if (run.file === "theme-on-demand.yml") run.conclusion = build(run);
    else run.conclusion = w.results[run.file]?.shift() ?? "success";
    if (run.conclusion === "stale") run.conclusion = "success";
    else if (run.file === "pages.yml" && run.conclusion === "success" && has(run.head_sha))
      w.site.add(SLUG);
  };

  const actions = async (method: string, url: URL, body: unknown): Promise<Response> => {
    const [, file, what] = /\/actions\/workflows\/([^/]+)\/(runs|dispatches)$/.exec(url.pathname)!;
    if (what === "dispatches" && method === "POST") {
      const { ref, inputs } = body as { ref: string; inputs: Record<string, string> };
      if (ref !== "develop") return new Response(null, { status: 422 });
      startRun(file as RouteWorkflow, inputs);
      if (w.loseDispatch) {
        w.loseDispatch = false;
        throw new Error("connection lost");
      }
      return new Response(null, { status: 204 });
    }
    if (w.searchDown) return new Response("{}", { status: 500 });
    const page = Number(url.searchParams.get("page") ?? "1");
    const list = page > 1 ? [] : w.runs1.filter((r) => r.file === file && !w.hidden.has(r.id));
    return Response.json({
      workflow_runs: list.map((r) => ({
        id: r.id,
        display_title: r.title,
        head_sha: r.head_sha,
        created_at: new Date(r.created_at).toISOString(),
        updated_at: new Date(r.updated_at).toISOString(),
        status: r.conclusion === null ? "in_progress" : "completed",
        conclusion: r.conclusion,
      })),
    });
  };
  const fetchImpl = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    if (url.pathname.includes("/actions/"))
      return actions(init.method ?? "GET", url, init.body ? JSON.parse(String(init.body)) : null);
    const res = await gh.fetch(input, init);
    onPush();
    return res;
  };

  // ---------------------------------------------------------- the Publisher
  let pub: Publisher;
  const boot = () => {
    pub = new Publisher(
      storage.state,
      {
        RELEASES_BUCKET: shadow,
        PROD_RELEASES_BUCKET: prod,
        ...(w.doEnabled ? { PUBLISHER_ENABLED: "1" } : {}),
      } as never,
      { now: Date.now },
    );
  };
  boot();
  const publisher = async (op: string, body?: unknown) => {
    w.ops.push(op);
    const lose = w.losePublisher?.(op) ?? null;
    if (lose === "before") throw new Error("connection lost");
    const res = await pub.fetch(
      new Request(`https://publisher.internal/${op}`, {
        method: op === "state" ? "GET" : "POST",
        headers: { "content-type": "application/json" },
        ...(op === "state" ? {} : { body: JSON.stringify(body) }),
      }),
    );
    if (lose === "after") throw new Error("connection lost");
    return res;
  };
  const ledger: typeof base.ledger = async (op, body) => {
    const lose = w.loseLedger?.(op, body) ?? null;
    if (lose === "before") throw new Error("ledger lost");
    const r = await base.ledger(op, body);
    if (lose === "after") throw new Error("ledger lost");
    return r;
  };

  // ---------------------------------------------------------- A and V
  /** What the pipeline leaves behind when V passed, for the T the pair was built on. */
  const seedRelease = (at: number, tip: string) => {
    const nodes = opts.nodes ?? 40;
    const lineage = `${JSON.stringify({
      meta: { depth: 1 },
      nodes: Array.from({ length: nodes }, (_, i) => ({ id: `n${i}` })),
      edges: Array.from({ length: 9 }, (_, i) => ({ id: `e${i}` })),
    })}\n`;
    const a = `a-${ID}`;
    const v = `v-${ID}`;
    const put = (key: string, value: unknown, meta?: Record<string, string>) => {
      shadow.data.set(
        key,
        typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`,
      );
      if (meta) shadow.meta.set(key, meta);
    };
    const entry = (c: string) => ({
      sha256: sha256(c),
      size: Buffer.byteLength(c),
      git_blob: gitBlob(c),
    });
    const served = [...gh.flat(gh.commits.get(tip)!.tree).keys()].filter((p) =>
      p.startsWith(SERVED_REPO_PREFIX),
    );
    const vFiles: Record<string, string> = {
      ...Object.fromEntries(served.map((p) => [p, gh.fileAt(tip, p)!])),
      [LINEAGE]: lineage,
      [SERVED_EXACT_PATHS[0]!]: `[{"slug":"beta"},{"slug":"${SLUG}"}]\n`,
      [SERVED_EXACT_PATHS[1]!]: '{"generated_at":"2027-02-01T09:04:00Z"}\n',
    };
    for (const c of Object.values(vFiles)) put(`objects/sha256/${sha256(c)}`, c);
    const digest = (f: Record<string, string>) =>
      sha256(
        servedFilesDigestText(
          Object.fromEntries(Object.entries(f).map(([p, c]) => [p, sha256(c)])),
        ),
      );
    const event_time = iso(at + 3 * MIN);
    const features = { arxiv_html: "on", arxiv_html_max_fetches: "10" };
    const candidate = {
      schema: "paperpilot-candidate-v1",
      kind: "ungated_candidate",
      gated: false,
      channel: "shadow",
      candidate_id: "c-20270201T090000Z-123456",
      run: a,
      slot: "shadow-0",
      lane: "quick",
      started_at: at,
      base_tip: tip,
      base_tree: gh.commits.get(tip)!.tree,
      slug: SLUG,
      event_time,
      files: { [LINEAGE]: entry(lineage) },
      files_sha256: digest({ [LINEAGE]: lineage }),
      removed: [],
      int8_kernel: "x64-vnni",
      features,
      created_at: iso(at + 4 * MIN),
    };
    const pinned = `${JSON.stringify(candidate, null, 2)}\n`;
    put(CAND_KEY, pinned);
    const marker = {
      run: a,
      slot: "shadow-0",
      manifest_key: CAND_KEY,
      manifest_sha256: sha256(pinned),
      files_sha256: candidate.files_sha256,
      features,
      shadow_only: [],
      int8_kernel: "x64-vnni",
      source: "candidate",
    };
    put(V_KEY, {
      schema: "paperpilot-release-v1",
      channel: "shadow",
      version_id: "v-20270201T090100Z-abcdef",
      parent_version_id: null,
      kind: "publish",
      queue_item_id: `shadow-run-${v}`,
      request_id: `shadow-run-${v}`,
      base_tip: tip,
      data_commit: tip,
      publisher_commit: null,
      build_epoch: 0,
      image: null,
      inputs: {},
      as_of: event_time,
      as_of_inputs: { event_time, tip_as_of: null },
      files: Object.fromEntries(
        Object.entries(vFiles).map(([p, c]) => [
          p,
          { ...entry(c), content_type: "application/json" },
        ]),
      ),
      removed: [],
      gates: GATE_IDS.map((id) => ({ id, result: "passed", ms: 0 })),
      held_themes: [],
      created_at: iso(at + 5 * MIN),
      gate_code: "image",
      gate_code_record: "d".repeat(64),
      verify: { ...marker, aggregates_match: null },
    });
    put(`shadow/shadow-1/${v}/manifest.json`, {
      schema: "pipeline-shadow-manifest-v1",
      slot: "shadow-1",
      runId: v,
      lane: "background",
      startedAt: at,
      features: {},
      summary: null,
      files: [],
      notStored: [],
      gate_code_requested: "image",
      verify: marker,
    });
    const flat = gh.flat(gh.commits.get(tip)!.tree);
    for (const [p, c] of Object.entries(vFiles))
      flat.set(p, { mode: "100644", sha: gh.putBlob(c) });
    put(
      `shadow/shadow-1/${v}/gate.json`,
      {
        schema: GATE_VERDICT_SCHEMA,
        mode: "publish",
        verdict: "pass",
        tip,
        tree: gh.build(flat),
        files_sha256: digest(vFiles),
        gates: GATE_IDS.map((id) => ({ id, status: "passed" })),
      },
      {
        runId: v,
        verify_run: a,
        verify_slot: "shadow-0",
        verify_manifest: CAND_KEY,
        verify_manifest_sha256: marker.manifest_sha256,
        verify_shadow_only: "[]",
        verify_source: "candidate",
      },
    );
    put(`shadow/shadow-0/${a}/lineage.json`, lineage);
    put(`shadow/shadow-0/${a}/result.json`, { arxiv_html_truncated: opts.truncated === true });
  };

  /** Time has moved: Containers, workflows and the Publisher's alarm. */
  const settle = async () => {
    const now = Date.now();
    const { a, v } = base;
    if (a.run && !a.run.endedAt && now - a.run.startedAt >= 4 * MIN)
      a.end("exited", { candidate: { state: "written" } });
    if (v.run && !v.run.endedAt && now - v.run.startedAt >= 5 * MIN) {
      const t = String((await row())?.t);
      seedRelease(a.run!.startedAt, t);
      v.end("exited", {
        release: { state: "written", version_id: "v-20270201T090100Z-abcdef", key: V_KEY },
      });
    }
    for (const run of [...w.runs1].reverse())
      if (run.conclusion === null && now - run.created_at >= DURATION[run.file]!) finish(run);
    if ((storage.alarmAt() ?? Number.POSITIVE_INFINITY) <= now) await pub.alarm();
  };
  w.settle = settle;
  const later = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    await w.settle();
  };

  // ---------------------------------------------------------- the hands
  const env = {
    GH_OWNER: CONFIG.repo.owner,
    GH_REPO: CONFIG.repo.repo,
    GH_REF: "develop",
    GH_DISPATCH_PAT: PAT,
    DISPATCH_MODE: "live",
  };
  const log = (line: string) => void base.logs.push(line);
  const alert = base.patrolDeps.alert;
  const hands = {
    ledger,
    publisher: publisher as never,
    github: gitHubHands(env, CONFIG, fetchImpl, Date.now),
    config: CONFIG,
    bucket: shadow,
    prodBucket: prod,
    fetch: fetchImpl,
    now: Date.now,
    onSite: async (slug: string) => w.site.has(slug),
    fresh: freshKeeper({
      kv: {
        get: async (key) => {
          await w.beforeFreshKey();
          return key === "theme_fresh" ? w.themeFresh : null;
        },
      },
      shadow,
      prod,
      reader: () => readObjectsOnce(patReader(env, fetchImpl)),
      // Not `Date.now` itself: a test may start another fake clock.
      now: () => Date.now(),
      log,
    }),
    tell: () => tellBreaker({ ledger, alert: (...a) => alert(...a), kv: base.patrolDeps.kv, log }),
    alert,
    log,
  };
  const deps: VisitorDeps = {
    ...hands,
    build: {
      ...base.deps,
      ledger,
      publisher: publisher as never,
      bucket: shadow,
      fetch: fetchImpl,
    },
  };
  const params: VisitorParams = {
    request_id: ID,
    theme: THEME,
    slug: SLUG,
    epoch: 1,
    publish: true,
  };
  const take = async (n = 1, setting: unknown = { v: 1, mode: "cloudflare" }) => {
    base.instances.set(idOf(n, "theme"), { status: "running" });
    return (
      await base.ledger("take", { request_id: idOf(n, "theme"), theme: THEME, slug: SLUG, setting })
    ).body;
  };
  const row = async () =>
    (await base.ledger("lookup", { request_id: ID })).body.row as
      | Record<string, unknown>
      | undefined;

  const patrol = () =>
    runPatrol({
      ...base.patrolDeps,
      ledger,
      visitors: () => ({
        ...hands,
        runs: base.runs,
        terminate: async (id) => {
          const i = base.instances.get(id);
          if (!i) return false;
          i.status = "terminated";
          return true;
        },
      }),
    });

  /** Every change of the theme's bytes on develop's first-parent line. */
  const publishes = () => {
    let n = 0;
    for (let at: string | undefined = develop(); at; at = gh.commits.get(at)!.parents[0]) {
      const parent = gh.commits.get(at)!.parents[0];
      const now = gh.fileAt(at, LINEAGE);
      if (now !== null && now !== (parent ? gh.fileAt(parent, LINEAGE) : null)) n += 1;
    }
    return n;
  };
  return Object.assign(w, {
    take,
    row,
    deps,
    hands,
    params,
    later,
    patrol,
    push,
    has,
    develop,
    publishes,
    startRun,
    boot,
    fetchImpl,
    publisherState: () => fromRows(new Map(storage.data)),
    /** Builds asked for, newest last: the inputs GitHub got. */
    builds: () =>
      [...w.runs1]
        .reverse()
        .filter((r) => r.file === "theme-on-demand.yml")
        .map((r) => r.inputs),
    /** GitHub's list shows a run only this long after its start. */
    lagging: (ms: number) => {
      deps.github = {
        ...hands.github,
        runs: (file, since) => {
          w.hidden = new Set(
            w.runs1.filter((r) => Date.now() - r.created_at < ms).map((r) => r.id),
          );
          return hands.github.runs(file, since);
        },
      };
    },
    started: (file: RouteWorkflow) => w.runs1.filter((r) => r.file === file).length,
    drive: (engine: Engine, cut?: Cut) => {
      engine.onSleep = () => w.settle();
      return engine.run((step: StepRunner) => driveVisitor(step, deps, params), cut);
    },
    /** Patrol rounds, 5 minutes apart, until nothing is open. */
    patrolUntilDone: async (rounds = 60) => {
      for (let i = 0; i < rounds; i += 1) {
        const r = await row();
        if (r === undefined || ENDED.includes(String(r.state))) return r;
        await later(5 * MIN);
        await patrol();
      }
      return row();
    },
  });
}
export const ENDED = ["visible", "alias", "suppressed", "failed", "closed"];
export type VisitorWorld = ReturnType<typeof createVisitorWorld>;
