// #1108 PR 5: a rehearsal end to end in memory. Real: the ledger (the
// QuotaCounter class), RoutedRuns' own functions (count, stop marks, answers),
// the preflight against a fake GitHub, the Workflow's code. Fakes: the two
// Container slots, the Publisher's one read, the step engine.

import { generateKeyPairSync } from "node:crypto";
import { SERVED_REPO_PREFIX } from "@paperpilot/core/served-paths";
import { vi } from "vitest";
import {
  productionRehearsalBackend,
  productionThemeRouteBackend,
  QuotaCounter,
} from "../../src/durable/quota-object.js";
import {
  addRoutedStop,
  claimRoutedPair,
  type RoutedDeps,
  type RoutedLedgerEntry,
  type RoutedSlotBackend,
  type RoutedStop,
  routedPairStatus,
  startRoutedPair,
  stopRoutedPair,
  viewRoutedLedger,
} from "../../src/pipeline/routed-runs.js";
import { publisherAppConfig } from "../../src/publisher/app-config.js";
import {
  type DriveDeps,
  driveRequest,
  type RouteParams,
  type StepRunner,
} from "../../src/theme-route/drive.js";
import type { RoutedRunsService } from "../../src/theme-route/pair.js";
import { type PatrolDeps, runPatrol } from "../../src/theme-route/patrol.js";
import { DRIFT_SET_PATH } from "../../src/theme-route/preflight.js";
import { FakeDoState, namespaceOf } from "../helpers/fakeDoState.js";
import { FakeGitHub } from "../publisher/fake-github.js";

export const T0 = Date.parse("2027-02-01T09:00:00Z");
export const MIN = 60_000;
export const idOf = (n: number, kind = "rehearsal") =>
  `${kind}-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;
export const CONFIG = publisherAppConfig({
  PUBLISHER_ENABLED: "1",
  GITHUB_APP_PRIVATE_KEY: KEY,
  GITHUB_APP_ID: "1",
  GITHUB_APP_INSTALLATION_ID: "2",
})!;

// ------------------------------------------------------------ the slots

type Outcome = "exited" | "failed" | "stopped" | "timed_out" | "unknown";
export interface FakeRun {
  runId: string;
  startedAt: number;
  endedAt?: number;
  outcome?: Outcome;
  exitCode?: number;
  candidate?: unknown;
  release?: unknown;
  verifyWait?: unknown;
  summary?: unknown;
}
export class FakeSlot implements RoutedSlotBackend {
  run: FakeRun | null = null;
  starts: string[] = [];
  starting: string | null = null;
  startErrors: string[] = [];
  stopErrors = 0;
  private entries: RoutedLedgerEntry[] = [];
  private stops: RoutedStop[] = [];
  constructor(readonly name: "shadow-0" | "shadow-1") {}

  get busy() {
    return this.starting !== null || (this.run !== null && this.run.endedAt === undefined);
  }
  end(outcome: Outcome, over: Partial<FakeRun> = {}) {
    Object.assign(this.run!, { outcome, endedAt: Date.now(), ...over });
  }
  routedView: RoutedSlotBackend["routedView"] = async (runId) => {
    const holds = this.run === null ? "none" : this.run.runId === runId ? "this" : "other";
    return {
      holds,
      starting: this.starting === null ? "none" : this.starting === runId ? "this" : "other",
      busy: this.busy,
      status:
        holds === "this"
          ? {
              running: this.run!.endedAt === undefined,
              exitCode: this.run!.exitCode ?? null,
              run: this.run,
              summary: this.run!.summary ?? null,
              candidate: this.run!.candidate ?? { state: "pending" },
              release: this.run!.release ?? { state: "pending" },
            }
          : null,
    } as never;
  };
  startRouted: RoutedSlotBackend["startRouted"] = async (spec, claim) => {
    if (claim !== null) {
      const c = claimRoutedPair(this.entries, this.stops, claim, Date.now());
      if (!c.ok) return c;
      this.entries = c.entries ?? this.entries;
    }
    const error = this.startErrors.shift();
    if (error) return { ok: false, error };
    if (this.run?.runId === spec.runId)
      return { ok: true, started: false, startedAt: this.run.startedAt };
    if (this.busy) return { ok: false, error: "busy" };
    this.run = { runId: spec.runId, startedAt: Date.now() };
    this.starts.push(spec.runId);
    return { ok: true, started: true, startedAt: Date.now() };
  };
  stopRun: RoutedSlotBackend["stopRun"] = async (runId) => {
    if (this.stopErrors > 0) {
      this.stopErrors -= 1;
      return { ok: false, error: "starting" };
    }
    if (this.run?.runId !== runId) return { ok: true, wasRunning: false, held: false };
    const wasRunning = this.run.endedAt === undefined;
    if (wasRunning) this.end("stopped");
    return { ok: true, wasRunning };
  };
  routedLedger: RoutedSlotBackend["routedLedger"] = async (id) =>
    viewRoutedLedger(this.entries, this.stops, id, Date.now());
  stopRoutedRequest: RoutedSlotBackend["stopRoutedRequest"] = async (id) => {
    const entry = this.entries.find((e) => e.request_id === id);
    if (entry) entry.stopped_at ??= Date.now();
    else this.stops = addRoutedStop(this.stops, id, Date.now());
  };
}

// ------------------------------------------------------------ the step engine

/** Where the Worker dies: before the step's work, or after it, unsaved. */
export type Cut = { step: string; when: "before" | "after" };

/**
 * A step that ended is not run again: its result is read by name. `cut` ends the
 * invocation the way a redeploy would: nothing after it runs, no `catch` either.
 */
export class Engine {
  readonly saved = new Map<string, unknown>();
  readonly ran: string[] = [];
  onSleep: (() => void | Promise<void>) | null = null;
  terminated = false;
  /** This step's next try throws: an engine that counts the cut as a failed try. */
  refuse: string | null = null;

  run<R>(drive: (step: StepRunner) => Promise<R>, cut?: Cut): Promise<R | "cut"> {
    return new Promise((resolve, reject) => {
      const never = new Promise<never>(() => {});
      const step: StepRunner = {
        do: async <T>(
          name: string,
          config: { retries: { limit: number; delay: number } },
          work: () => Promise<T>,
        ) => {
          if (this.saved.has(name)) return this.saved.get(name) as T;
          const die = () => {
            resolve("cut");
            return never;
          };
          if (this.terminated) return die();
          if (cut?.step === name && cut.when === "before") return die();
          if (this.refuse === name) {
            this.refuse = null;
            throw new Error("the attempt was used up");
          }
          for (let attempt = 0; ; attempt += 1) {
            this.ran.push(name);
            try {
              const value = await work();
              if (cut?.step === name) return die();
              // Results are stored as JSON-like data.
              this.saved.set(name, structuredClone(value));
              return value;
            } catch (error) {
              if (attempt === config.retries.limit) throw error;
              vi.setSystemTime(Date.now() + config.retries.delay);
            }
          }
        },
        sleep: async (name, ms) => {
          if (this.saved.has(name)) return;
          vi.setSystemTime(Date.now() + ms);
          await this.onSleep?.();
          this.saved.set(name, true);
        },
      };
      drive(step).then(resolve, reject);
    });
  }
}

// ------------------------------------------------------------ the world

/** Built from the shared constant: these tests read no repo file. */
export const THEMES = `${SERVED_REPO_PREFIX}themes/`;
const BLOCK_LIST = "data/config/theme_suppressions.json";
export const FILES: Record<string, string> = {
  [`${THEMES}themes-manifest.json`]: '[{"slug":"beta"}]\n',
  [`${THEMES}beta/lineage.json`]: "{}\n",
  "data/config/theme_aliases.json": "{}\n",
  [BLOCK_LIST]: '{"schema":"paperpilot-theme-suppressions-v1","suppressions":[]}\n',
  [DRIFT_SET_PATH]: JSON.stringify({
    schema: "paperpilot-gate-drift-set-v1",
    files: ["apps/pipeline/src/gate.ts"],
  }),
  "apps/pipeline/src/gate.ts": "1",
  "README.md": "1",
};

export function createWorld() {
  const state = new FakeDoState();
  const ns = namespaceOf(new QuotaCounter(state.asState(), {}));
  const gh = new FakeGitHub({ owner: CONFIG.repo.owner, repo: CONFIG.repo.repo });
  const image = gh.seedCommit([], FILES);
  gh.refs.set("heads/develop", image);
  const a = new FakeSlot("shadow-0");
  const v = new FakeSlot("shadow-1");
  const inspect: Record<string, unknown> = {
    lease: null,
    in_flight: false,
    holds: [],
    unattributable_since: null,
    reverted_tip: null,
  };
  const w = {
    state,
    gh,
    a,
    v,
    inspect,
    imageCommit: image as string | null,
    ledger: productionThemeRouteBackend(ns),
    rehearsals: productionRehearsalBackend(ns),
    calls: [] as string[],
    logs: [] as string[],
    /** A pipeline Worker from before #1187: no `startSource`. */
    oldPipeline: false,
    /** Throws after the real call of this name: the answer is lost. */
    loseAnswer: null as "start" | "stop" | null,
  };
  const pairDeps = (): RoutedDeps => ({
    slot: (name) => (name === "shadow-0" ? a : v),
    imageCommit: w.imageCommit,
    now: Date.now,
  });
  const lose = <T>(name: "start" | "stop", value: T): T => {
    if (w.loseAnswer !== name) return value;
    w.loseAnswer = null;
    throw new Error("connection lost");
  };
  const runs: RoutedRunsService = {
    start: async (r) => {
      w.calls.push("start");
      return lose("start", await startRoutedPair(pairDeps(), r));
    },
    startSource: async (r) => {
      if (w.oldPipeline) throw new TypeError('no method "startSource"');
      w.calls.push("startSource");
      return lose("start", await startRoutedPair(pairDeps(), r, "source"));
    },
    status: (r) => routedPairStatus(pairDeps(), r),
    stop: async (r) => {
      w.calls.push("stop");
      return lose("stop", await stopRoutedPair(pairDeps(), r));
    },
  };
  const deps: DriveDeps = {
    ledger: w.rehearsals,
    runs,
    config: CONFIG,
    publisher: async (op) => {
      w.calls.push(op);
      return Response.json(inspect);
    },
    bucket: {} as never,
    fetch: gh.fetch,
    now: Date.now,
    log: (line) => w.logs.push(line),
  };
  const take = async (n: number, theme = "Alpha Net", slug = "alpha-net") =>
    (
      await w.rehearsals("take", {
        request_id: idOf(n),
        theme,
        slug,
        setting: { v: 1, mode: "cloudflare" },
      })
    ).body;
  const params = (n: number, over: Partial<RouteParams> = {}): RouteParams => ({
    request_id: idOf(n),
    theme: "Alpha Net",
    slug: "alpha-net",
    epoch: 1,
    publish: false,
    ...over,
  });
  const row = async (n: number) =>
    (await w.rehearsals("lookup", { request_id: idOf(n) })).body.row as Record<string, unknown>;

  /** A finishes after 4 minutes, V a minute later with a release. */
  const goodPair = () => {
    if (a.run && !a.run.endedAt && Date.now() - a.run.startedAt >= 4 * MIN)
      a.end("exited", { candidate: { state: "written" } });
    if (v.run && !v.run.endedAt && Date.now() - v.run.startedAt >= 5 * MIN)
      v.end("exited", {
        release: { state: "written", version_id: "v-1", key: "releases/shadow/x.json" },
      });
  };
  const alerts: string[] = [];
  const alertKinds: string[] = [];
  const kv = new Map<string, string>();
  const instances = new Map<string, { status: string; terminate?: () => void }>();
  const patrolDeps: PatrolDeps = {
    ledger: w.ledger,
    rehearsals: w.rehearsals,
    runs,
    workflow: {
      get: async (id) => {
        const i = instances.get(id);
        if (!i) throw new Error("instance.not_found");
        return {
          status: async () => ({ status: i.status }),
          terminate: async () => {
            w.calls.push("terminate");
            i.terminate?.();
            i.status = "terminated";
          },
        };
      },
    },
    alert: async (summary, status = "problem") => {
      alerts.push(summary);
      alertKinds.push(status);
      return true;
    },
    kv: {
      get: async (key) => kv.get(key) ?? null,
      put: async (key, value) => void kv.set(key, value),
    },
    sleep: async (ms) => {
      vi.setSystemTime(Date.now() + ms);
    },
    log: (line) => w.logs.push(line),
    visitors: () => {
      throw new Error("no visitor's row here");
    },
  };
  return Object.assign(w, {
    runs,
    deps,
    take,
    params,
    row,
    goodPair,
    alerts,
    alertKinds,
    kv,
    instances,
    patrolDeps,
    patrol: () => runPatrol(patrolDeps),
    drive: (engine: Engine, n = 1, cut?: Cut) =>
      engine.run((step) => driveRequest(step, deps, params(n)), cut),
    running: () => [a, v].filter((s) => s.busy).length,
  });
}
export type World = ReturnType<typeof createWorld>;
