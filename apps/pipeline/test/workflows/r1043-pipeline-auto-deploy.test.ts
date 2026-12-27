/**
 * #1043 (design 57 §19.6 PR-b, D-57-4): pipeline-deploy.yml also deploys on
 * a develop push that changes what the pipeline image or Worker is built
 * from. Pinned here:
 *  - the push paths = the Dockerfile's COPY sources + what drives the
 *    deploy, proven against the tracked tree, the gate drift set and the
 *    Worker's own files; data-only / docs-only pushes never match;
 *  - the kill switch (repo variable PAPERPILOT_PIPELINE_AUTO_DEPLOY = `on`)
 *    and a concurrency group that never cancels a running deploy, ends on
 *    the newest run and never lets a switched-off push replace a pending
 *    dispatch;
 *  - no secret sync on a push, develop's tip checked out and stamped;
 *  - the wait for live Containers before the deploy (fail closed), the
 *    check of the live version/message/image after it, and the report job.
 * The bash steps run with fake `pnpm` / `gh` / `sleep` on PATH.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { relLayout } from "@paperpilot/core/layout";
import { afterAll, describe, expect, it } from "vitest";
import { readWorkflow, type YamlDoc } from "./helpers.js";

const root = getRepoRoot();
const doc = readWorkflow("pipeline-deploy.yml");
const deploy = doc.jobs.deploy as YamlDoc;
const report = doc.jobs.report as YamlDoc;
const steps = deploy.steps as YamlDoc[];
const stepNamed = (part: string): YamlDoc => {
  const s = steps.find((x) => String(x.name ?? "").includes(part));
  if (!s) throw new Error(`no step named *${part}*`);
  return s;
};
const rel = relLayout("p5");

const scratch = mkdtempSync(join(tmpdir(), "pp-1043-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let seq = 0;
/** A step that loops forever (a removed guard) is killed and fails the test. */
const STEP_TIMEOUT_MS = 20_000;
const freshDir = (name: string): string => {
  seq += 1;
  const d = join(scratch, `${name}-${seq}`);
  mkdirSync(d, { recursive: true });
  return d;
};
function shim(dir: string, name: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/bash\n${body}\n`);
  chmodSync(p, 0o755);
}

// ---------------------------------------------------------------------------
// GitHub `paths` filter semantics: patterns in order, the last match wins,
// `!` negates; `**` crosses `/`, `*` and `?` do not.
function globRe(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
function pathsMatch(patterns: string[], path: string): boolean {
  let included = false;
  for (const p of patterns) {
    if (p.startsWith("!")) {
      if (globRe(p.slice(1)).test(path)) included = false;
    } else if (globRe(p).test(path)) included = true;
  }
  return included;
}

/** The sources of every `COPY` line of the pipeline Dockerfile. */
function dockerCopySources(): string[] {
  const text = readFileSync(join(root, "docker/pipeline/Dockerfile"), "utf8");
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^COPY\s+(.*)$/.exec(line.trim());
    if (!m) continue;
    const args = (m[1] as string).split(/\s+/).filter((a) => !a.startsWith("--"));
    expect(args.length, line).toBeGreaterThanOrEqual(2);
    out.push(...args.slice(0, -1));
  }
  return out;
}

/** What drives the deploy without being copied into the image. */
const DEPLOY_INPUTS = [
  "docker/pipeline/**",
  ".dockerignore",
  ".github/workflows/pipeline-deploy.yml",
  ".github/actions/setup-pnpm/**",
];

const trackedFiles = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter(Boolean);
const isDir = (p: string) => trackedFiles.some((f) => f.startsWith(`${p}/`));

describe("pipeline-deploy.yml push trigger (#1043)", () => {
  const push = doc.on.push as YamlDoc;
  const paths = push.paths as string[];

  it("runs on develop pushes only, with a paths filter and no paths-ignore", () => {
    expect(push.branches).toEqual(["develop"]);
    expect(push["paths-ignore"]).toBeUndefined();
    expect(Array.isArray(paths) && paths.length > 0).toBe(true);
    expect(paths.some((p) => p.startsWith("!"))).toBe(false);
  });

  it("the paths are exactly the Dockerfile's COPY sources plus the deploy's own inputs", () => {
    const sources = dockerCopySources();
    expect(sources).toEqual(expect.arrayContaining(["apps", "packages", "pnpm-lock.yaml"]));
    const expected = new Set<string>(DEPLOY_INPUTS);
    for (const src of sources) {
      // docker/pipeline/* (the entrypoint) is under docker/pipeline/**.
      if (src.startsWith("docker/pipeline/")) continue;
      expected.add(isDir(src) ? `${src}/**` : src);
    }
    expect([...paths].sort()).toEqual([...expected].sort());
  });

  it("matches a tracked file exactly when the image copies it or it drives the deploy", () => {
    const sources = dockerCopySources();
    const inImage = (f: string) =>
      sources.some((src) => f === src || f.startsWith(`${src.replace(/\/$/, "")}/`));
    const drives = (f: string) => pathsMatch(DEPLOY_INPUTS, f);
    const wrong: string[] = [];
    for (const f of trackedFiles) {
      if (pathsMatch(paths, f) !== (inImage(f) || drives(f))) wrong.push(f);
    }
    expect(wrong).toEqual([]);
  });

  it("covers every file of the gate drift set and the pipeline Worker", () => {
    const drift = JSON.parse(
      readFileSync(join(root, "apps/pipeline/src/release/gate/drift-set-v1.json"), "utf8"),
    ) as { files: string[]; entry_points: string[] };
    expect(drift.files.length).toBeGreaterThan(100);
    const missing = [...drift.files, ...drift.entry_points].filter((f) => !pathsMatch(paths, f));
    expect(missing).toEqual([]);
    const worker = [
      "apps/api/wrangler.pipeline.jsonc",
      "apps/api/package.json",
      "apps/api/src/pipeline/worker.ts",
      ...trackedFiles.filter((f) => f.startsWith("apps/api/src/")),
    ];
    expect(worker.filter((f) => !pathsMatch(paths, f))).toEqual([]);
  });

  it("never matches published data, state, inputs, docs or the root docs (bot data commits)", () => {
    const quiet = [rel.published, rel.state, rel.inputs, "docs", "legacy"];
    const hits = trackedFiles.filter(
      (f) => quiet.some((d) => f.startsWith(`${d}/`)) && pathsMatch(paths, f),
    );
    expect(hits).toEqual([]);
    expect(trackedFiles.filter((f) => f.startsWith(`${rel.published}/`)).length).toBeGreaterThan(
      50,
    );
    for (const f of ["CLAUDE.md", "README.md", "CHANGELOG.md", ".github/workflows/tests.yml"]) {
      expect(pathsMatch(paths, f), f).toBe(false);
    }
    // config ships in the image, so a config change does deploy.
    expect(pathsMatch(paths, `${rel.config}/lineage-quality-policy-v1.json`)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// A small evaluator for the GitHub expressions used here: literals, context
// names, ==, !=, &&, ||, parentheses, always() and format(). `==` compares
// strings case-insensitively (as GitHub does); && / || return operands.
type Val = string | boolean | null;
function evaluate(expr: string, ctx: Record<string, Val>): Val {
  const toks = expr.match(/'(?:[^']|'')*'|==|!=|&&|\|\||[(),]|[A-Za-z_][A-Za-z0-9_.-]*|\S/g) ?? [];
  let i = 0;
  const peek = () => toks[i];
  const next = () => toks[i++] as string;
  const truthy = (v: Val) => v !== null && v !== false && v !== "";
  const eq = (a: Val, b: Val) =>
    typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
  function primary(): Val {
    const t = next();
    if (t === "(") {
      const v = or();
      if (next() !== ")") throw new Error(`expected ) in ${expr}`);
      return v;
    }
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (t === "true") return true;
    if (t === "false") return false;
    if (peek() === "(") {
      next();
      const args: Val[] = [];
      while (peek() !== ")") {
        args.push(or());
        if (peek() === ",") next();
      }
      next();
      if (t === "always") return true;
      if (t === "format")
        return String(args[0]).replace(/\{(\d+)\}/g, (_, n) => String(args[Number(n) + 1] ?? ""));
      throw new Error(`unknown function ${t}`);
    }
    if (!/^[A-Za-z_]/.test(t)) throw new Error(`unexpected token ${t} in ${expr}`);
    return t in ctx ? (ctx[t] as Val) : "";
  }
  function comparison(): Val {
    const a = primary();
    if (peek() === "==" || peek() === "!=") {
      const op = next();
      const b = primary();
      return op === "==" ? eq(a, b) : !eq(a, b);
    }
    return a;
  }
  function and(): Val {
    let v = comparison();
    while (peek() === "&&") {
      next();
      const r = comparison();
      v = truthy(v) ? r : v;
    }
    return v;
  }
  function or(): Val {
    let v = and();
    while (peek() === "||") {
      next();
      const r = and();
      v = truthy(v) ? v : r;
    }
    return v;
  }
  const v = or();
  if (i !== toks.length) throw new Error(`trailing tokens in ${expr}`);
  return v;
}
const expr = (s: string) => s.replace(/^\$\{\{\s*|\s*\}\}$/g, "");
const truthy = (v: Val) => v !== null && v !== false && v !== "";

const DEVELOP = { "github.ref": "refs/heads/develop", "github.run_id": "777" };
const pushCtx = (aut: string): Record<string, Val> => ({
  ...DEVELOP,
  "github.event_name": "push",
  "vars.PAPERPILOT_PIPELINE_AUTO_DEPLOY": aut,
});
const dispatchCtx = (aut: string): Record<string, Val> => ({
  ...DEVELOP,
  "github.event_name": "workflow_dispatch",
  "vars.PAPERPILOT_PIPELINE_AUTO_DEPLOY": aut,
  "inputs.sync_secrets": true,
});

describe("kill switch and concurrency (#1043)", () => {
  const ifExpr = String(deploy.if);

  it("a push deploys only while PAPERPILOT_PIPELINE_AUTO_DEPLOY is on; a dispatch always", () => {
    expect(ifExpr).toBe(
      "github.ref == 'refs/heads/develop' && (github.event_name == 'workflow_dispatch' || vars.PAPERPILOT_PIPELINE_AUTO_DEPLOY == 'on')",
    );
    expect(truthy(evaluate(ifExpr, pushCtx("on")))).toBe(true);
    for (const off of ["", "off", "true", "1", "no"]) {
      expect(truthy(evaluate(ifExpr, pushCtx(off))), off).toBe(false);
      expect(truthy(evaluate(ifExpr, dispatchCtx(off))), off).toBe(true);
    }
    expect(truthy(evaluate(ifExpr, { ...pushCtx("on"), "github.ref": "refs/heads/feature" }))).toBe(
      false,
    );
  });

  it("every deploying run shares one never-cancelled group; a switched-off push has its own", () => {
    expect(doc.concurrency["cancel-in-progress"]).toBe(false);
    const group = expr(String(doc.concurrency.group));
    expect(evaluate(group, pushCtx("on"))).toBe("pipeline-deploy");
    expect(evaluate(group, dispatchCtx(""))).toBe("pipeline-deploy");
    expect(evaluate(group, dispatchCtx("on"))).toBe("pipeline-deploy");
    expect(evaluate(group, pushCtx(""))).toBe("pipeline-deploy-off-777");
    expect(evaluate(group, pushCtx("off"))).toBe("pipeline-deploy-off-777");
    // The switch decides the group exactly as it decides the job.
    for (const ctx of [pushCtx("on"), pushCtx(""), dispatchCtx(""), pushCtx("off")]) {
      expect(evaluate(group, ctx) === "pipeline-deploy").toBe(truthy(evaluate(ifExpr, ctx)));
    }
  });

  it("a push never copies secrets (put step and the SYNC_SECRETS checks)", () => {
    const put = stepNamed("Put the Worker secrets");
    expect(truthy(evaluate(String(put.if), pushCtx("on")))).toBe(false);
    expect(truthy(evaluate(String(put.if), dispatchCtx("")))).toBe(true);
    for (const name of ["Check the source secrets", "prove the pipeline is off"]) {
      const v = expr(String(stepNamed(name).env.SYNC_SECRETS));
      expect(evaluate(v, pushCtx("on")), name).toBe(false);
      expect(evaluate(v, dispatchCtx("")), name).toBe(true);
    }
    // No step of the deploy job reads a secret other than the deploy token
    // unless it is the dispatch-only put or the check before it.
    for (const s of steps) {
      const env = JSON.stringify(s.env ?? {});
      const name = String(s.name);
      if (name.includes("Put the Worker secrets") || name.includes("Check the source secrets"))
        continue;
      expect(env.replace(/secrets\.CLOUDFLARE_PIPELINE_DEPLOY_TOKEN/g, ""), name).not.toMatch(
        /secrets\./,
      );
    }
  });

  it("keeps the environment, the read-only token and a timeout that covers the wait", () => {
    expect(deploy.environment).toEqual({ name: "cloudflare-pipeline-deploy" });
    expect(deploy.permissions).toEqual({ contents: "read" });
    expect(doc.permissions).toEqual({});
    const wait = Number(stepNamed("Wait until no pipeline Container").env.IDLE_WAIT_SECONDS);
    // 90-min run ceiling (PIPELINE ceiling alarm) + margin.
    expect(wait).toBeGreaterThanOrEqual(90 * 60);
    expect(deploy["timeout-minutes"]).toBeGreaterThanOrEqual(wait / 60 + 15);
  });
});

describe("develop's tip is what gets deployed and stamped (#1043)", () => {
  it("checks out develop, resolves its sha and feeds it to the stamp, deploy and check", () => {
    expect(stepNamed("Checkout").with).toEqual({ ref: "develop", "persist-credentials": false });
    const tip = stepNamed("Resolve the deployed commit");
    expect(tip.id).toBe("tip");
    expect(deploy.outputs).toEqual({ sha: "${{ steps.tip.outputs.sha }}" });
    expect(stepNamed("Stamp the deployed commit").env.GIT_SHA).toBe("${{ steps.tip.outputs.sha }}");
    for (const n of ["Deploy paperpilot-pipeline", "Verify the deployed version"]) {
      expect(stepNamed(n).env.DEPLOY_SHA, n).toBe("${{ steps.tip.outputs.sha }}");
    }
    expect(String(stepNamed("Deploy paperpilot-pipeline").run)).toContain(
      'pnpm exec wrangler deploy -c wrangler.pipeline.jsonc --message "$DEPLOY_SHA"',
    );
    const order = [
      "Checkout",
      "Resolve the deployed commit",
      "Stamp the deployed commit",
      "Wait until no pipeline Container",
      "Deploy paperpilot-pipeline",
      "Verify the deployed version",
      "Put the Worker secrets",
      "prove the pipeline is off",
    ].map((n) => steps.indexOf(stepNamed(n)));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("the resolve step writes HEAD's 40-hex sha to the step output", () => {
    const repo = freshDir("repo");
    const git = (...a: string[]) =>
      execFileSync("git", a, {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.invalid",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.invalid",
        },
      }).trim();
    git("init", "-q");
    writeFileSync(join(repo, "f"), "x");
    git("add", "f");
    git("commit", "-q", "-m", "x");
    const head = git("rev-parse", "HEAD");
    const out = join(repo, "out.txt");
    writeFileSync(out, "");
    const r = spawnSync("bash", ["-c", String(stepNamed("Resolve the deployed commit").run)], {
      cwd: repo,
      env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: out, EVENT_SHA: "e".repeat(40) },
      encoding: "utf8",
      timeout: STEP_TIMEOUT_MS,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(out, "utf8")).toBe(`sha=${head}\n`);
  });
});

// ---------------------------------------------------------------------------
const APP_ID = "a8306bb0e4874b9180ead25a9fe46de2";
const APP = "paperpilot-pipeline-pipelinecontainer";
const appsJson = (names: string[]) =>
  JSON.stringify(names.map((name, k) => ({ id: k === 0 ? APP_ID : `other${k}`, name })));
const slots = (...states: string[]) =>
  JSON.stringify(states.map((state, k) => ({ id: `do${k}`, name: `shadow-${k}`, state })));

/**
 * A fake pnpm: `containers list` prints $APPS (or fails when $FAIL_LIST),
 * `containers instances` prints the next file of $INST_DIR (then
 * last.json), `deployments status` / `versions view` print $DEP / $VER.
 * Every call is logged to $LOG.
 */
function fakeCloudflare(dir: string): string {
  const bin = join(dir, "bin");
  shim(
    bin,
    "pnpm",
    `echo "$*" >> "$LOG"
case "$*" in
  *"containers list"*) [ -n "\${FAIL_LIST:-}" ] && exit 1; printf '%s' "$APPS" ;;
  *"containers instances"*)
    [ -n "\${FAIL_INST:-}" ] && exit 1
    n=$(cat "$INST_DIR/n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$INST_DIR/n"
    f="$INST_DIR/$n.json"; [ -f "$f" ] || f="$INST_DIR/last.json"
    cat "$f" ;;
  *"deployments status"*) cat "$DEP" ;;
  *"versions view"*) cat "$VER" ;;
  *) echo "unexpected pnpm $*" >&2; exit 9 ;;
esac`,
  );
  shim(bin, "sleep", `echo "sleep $*" >> "$LOG"`);
  return bin;
}

describe("the wait for live Container runs before the deploy (#1043)", () => {
  const wait = stepNamed("Wait until no pipeline Container");

  it("reads the platform's instance list with the deploy token only, in apps/api", () => {
    expect(wait["working-directory"]).toBe("apps/api");
    expect(wait.env).toEqual({
      CLOUDFLARE_API_TOKEN: "${{ secrets.CLOUDFLARE_PIPELINE_DEPLOY_TOKEN }}",
      IDLE_WAIT_SECONDS: "6000",
      IDLE_POLL_SECONDS: "30",
    });
    expect(deploy.env.PIPELINE_APP).toBe(APP);
    expect(String(wait.run)).toContain("containers instances");
    expect(String(wait.run)).not.toMatch(/pipeline\/(status|stop|start)|PIPELINE_TOKEN/);
  });

  const runWait = (o: {
    apps: string;
    instances: string[];
    budget?: string;
    failList?: boolean;
    failInstances?: boolean;
  }) => {
    const dir = freshDir("wait");
    const bin = fakeCloudflare(dir);
    const inst = join(dir, "inst");
    mkdirSync(inst);
    o.instances.forEach((body, k) => {
      writeFileSync(join(inst, `${k + 1}.json`), body);
    });
    if (o.instances.length > 0)
      writeFileSync(join(inst, "last.json"), o.instances.at(-1) as string);
    const log = join(dir, "log");
    writeFileSync(log, "");
    const r = spawnSync("bash", ["-c", String(wait.run)], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        LOG: log,
        APPS: o.apps,
        INST_DIR: inst,
        PIPELINE_APP: APP,
        IDLE_WAIT_SECONDS: o.budget ?? "6000",
        IDLE_POLL_SECONDS: "30",
        ...(o.failList ? { FAIL_LIST: "1" } : {}),
        ...(o.failInstances ? { FAIL_INST: "1" } : {}),
      },
      encoding: "utf8",
      timeout: STEP_TIMEOUT_MS,
    });
    const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
    return { r, calls, out: r.stdout + r.stderr };
  };

  it("goes on at once when every slot is inactive, stopped or failed", () => {
    const { r, calls } = runWait({
      apps: appsJson([APP]),
      instances: [slots("inactive", "stopped", "failed")],
    });
    expect(r.status, r.stderr).toBe(0);
    expect(calls).toEqual([
      "exec wrangler containers list -c wrangler.pipeline.jsonc --json",
      `exec wrangler containers instances ${APP_ID} -c wrangler.pipeline.jsonc --json`,
    ]);
  });

  it("waits while a slot runs (or is provisioning / unknown), then goes on", () => {
    const { r, calls, out } = runWait({
      apps: appsJson([APP, "someone-else"]),
      instances: [
        slots("running", "inactive"),
        slots("provisioning", "inactive"),
        JSON.stringify([{ id: "x", name: "shadow-0" }]),
        slots("stopping", "inactive"),
        JSON.stringify({ instances: JSON.parse(slots("stopped", "inactive")) }),
      ],
    });
    expect(r.status, out).toBe(0);
    expect(calls.filter((c) => c.startsWith("sleep"))).toEqual([
      "sleep 30",
      "sleep 30",
      "sleep 30",
      "sleep 30",
    ]);
    expect(out).toContain("shadow-0=running");
    expect(out).toContain("shadow-0=unknown");
  });

  it("fails without deploying when a run outlives the budget", () => {
    const { r, out } = runWait({
      apps: appsJson([APP]),
      instances: [slots("running", "inactive")],
      budget: "0",
    });
    expect(r.status).not.toBe(0);
    expect(out).toContain("still runs");
  });

  it("fails closed when Cloudflare cannot be read or the answer is not the expected JSON", () => {
    expect(runWait({ apps: appsJson([APP]), instances: [], failList: true }).r.status).not.toBe(0);
    expect(runWait({ apps: "not json", instances: [slots("inactive")] }).r.status).not.toBe(0);
    expect(runWait({ apps: appsJson([APP]), instances: ["<html>"] }).r.status).not.toBe(0);
    // The instance list itself cannot be read, or is no list: never "idle".
    const unreadable = runWait({ apps: appsJson([APP]), instances: [], failInstances: true });
    expect(unreadable.r.status).not.toBe(0);
    expect(unreadable.calls.filter((c) => c.startsWith("sleep"))).toEqual([
      "sleep 10",
      "sleep 10",
      "sleep 10",
    ]);
    for (const body of ["", "{}", "null", '{"instances": null}', '"x"']) {
      expect(runWait({ apps: appsJson([APP]), instances: [body] }).r.status, body).not.toBe(0);
    }
    expect(
      runWait({ apps: appsJson([APP, APP]), instances: [slots("inactive")] }).r.status,
    ).not.toBe(0);
  });

  it("goes on when the Container application does not exist yet (first deploy)", () => {
    const { r, calls } = runWait({ apps: appsJson(["someone-else"]), instances: [] });
    expect(r.status, r.stderr).toBe(0);
    expect(calls).toEqual(["exec wrangler containers list -c wrangler.pipeline.jsonc --json"]);
  });
});

describe("the check of the live version after the deploy (#1043)", () => {
  const verify = stepNamed("Verify the deployed version");
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const VID = "b56cd605-8246-4939-9eba-846ac9d4b789";
  const DIGEST = "e".repeat(64);
  const ACCOUNT = "855c20d8575913dd1e55d5c5231df797";
  const IMAGE = `registry.cloudflare.com/${ACCOUNT}/${APP}-base@sha256:${DIGEST}`;
  const okLog = [
    "├ Preparing base for Cloudflare Containers",
    `│   ${IMAGE}`,
    "Uploaded paperpilot-pipeline (64.20 sec)",
    `Current Version ID: ${VID}`,
  ].join("\n");
  const dep = (versions: unknown) => JSON.stringify({ id: "d", versions });
  const ver = (message: string | undefined, image: string) =>
    JSON.stringify({
      id: VID,
      annotations: message === undefined ? {} : { "workers/message": message },
      resources: {
        script_runtime: {
          containers: [{ class_name: "PipelineContainer", images: { base: image } }],
        },
      },
    });

  const runVerify = (o: { log: string; dep: string; ver: string; instances?: string }) => {
    const dir = freshDir("verify");
    const bin = fakeCloudflare(dir);
    const inst = join(dir, "inst");
    mkdirSync(inst);
    writeFileSync(join(inst, "last.json"), o.instances ?? slots("inactive", "inactive"));
    writeFileSync(join(dir, "deploy.log"), o.log);
    writeFileSync(join(dir, "dep.json"), o.dep);
    writeFileSync(join(dir, "ver.json"), o.ver);
    const log = join(dir, "log");
    const summary = join(dir, "summary.md");
    writeFileSync(log, "");
    writeFileSync(summary, "");
    const r = spawnSync("bash", ["-c", String(verify.run)], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        LOG: log,
        APPS: appsJson([APP]),
        INST_DIR: inst,
        DEP: join(dir, "dep.json"),
        VER: join(dir, "ver.json"),
        DEPLOY_SHA: SHA,
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
        PIPELINE_APP: APP,
        PIPELINE_WORKER: "paperpilot-pipeline",
        GITHUB_STEP_SUMMARY: summary,
      },
      encoding: "utf8",
      timeout: STEP_TIMEOUT_MS,
    });
    return {
      r,
      out: r.stdout + r.stderr,
      calls: readFileSync(log, "utf8"),
      summary: readFileSync(summary, "utf8"),
    };
  };
  const good = {
    log: okLog,
    dep: dep([{ version_id: VID, percentage: 100 }]),
    ver: ver(SHA, IMAGE),
  };

  it("passes when the live deployment is 100% of this version, with this commit and image", () => {
    const { r, out, calls, summary } = runVerify(good);
    expect(r.status, out).toBe(0);
    expect(out).toContain(`live: version ${VID} = develop ${SHA}`);
    expect(calls).toContain(
      "exec wrangler deployments status -c wrangler.pipeline.jsonc --name paperpilot-pipeline --json",
    );
    expect(calls).toContain(
      `exec wrangler versions view ${VID} -c wrangler.pipeline.jsonc --name paperpilot-pipeline --json`,
    );
    expect(summary).toContain(SHA);
    expect(out).not.toContain("::warning::");
  });

  it("fails on another live version, a split deployment, a wrong message or another image", () => {
    const other = "c0ffee00-0000-4000-8000-000000000000";
    for (const bad of [
      { ...good, dep: dep([{ version_id: other, percentage: 100 }]) },
      {
        ...good,
        dep: dep([
          { version_id: VID, percentage: 50 },
          { version_id: other, percentage: 50 },
        ]),
      },
      { ...good, dep: dep([{ version_id: VID, percentage: 99 }]) },
      { ...good, ver: ver(undefined, IMAGE) },
      { ...good, ver: ver("f".repeat(40), IMAGE) },
      { ...good, ver: ver(SHA, IMAGE.replace(DIGEST, "d".repeat(64))) },
      { ...good, log: okLog.replace(`Current Version ID: ${VID}`, "") },
      { ...good, log: okLog.replace(IMAGE, "registry.cloudflare.com/x/y@sha256:1") },
    ]) {
      expect(runVerify(bad).r.status).not.toBe(0);
    }
  });

  it("warns (does not fail) when a Container ran during the deploy", () => {
    const { r, out } = runVerify({ ...good, instances: slots("running", "inactive") });
    expect(r.status, out).toBe(0);
    expect(out).toContain(
      "::warning::a pipeline Container ran during the deploy (shadow-0=running)",
    );
  });
});

describe("the report job (#1043)", () => {
  it("needs deploy, runs on its end states only, issues: write only, no checkout or secrets", () => {
    expect(report.needs).toBe("deploy");
    expect(report.permissions).toEqual({ issues: "write" });
    expect(report.environment).toBeUndefined();
    const raw = JSON.stringify(report);
    expect(raw).not.toContain("secrets.");
    expect(raw).not.toContain("actions/checkout");
    const cond = String(report.if);
    for (const [result, runs] of [
      ["failure", true],
      ["cancelled", true],
      ["success", true],
      ["skipped", false],
    ] as const) {
      expect(truthy(evaluate(cond, { ...DEVELOP, "needs.deploy.result": result })), result).toBe(
        runs,
      );
    }
  });

  const runReport = (result: string, open: string) => {
    const dir = freshDir("report");
    const bin = join(dir, "bin");
    const log = join(dir, "gh.log");
    writeFileSync(log, "");
    shim(
      bin,
      "gh",
      `echo "$*" >> "${log}"
if [ "$1 $2" = "issue list" ]; then printf '%s' "${open}"; fi`,
    );
    const step = (report.steps as YamlDoc[])[0];
    const r = spawnSync("bash", ["-c", String(step.run)], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: dir,
        RESULT: result,
        EVENT: "push",
        OWNER: "owner",
        DEPLOY_SHA: "a".repeat(40),
        RUN_URL: "https://example.invalid/run/1",
      },
      encoding: "utf8",
      timeout: STEP_TIMEOUT_MS,
    });
    const body = (() => {
      try {
        return readFileSync(join(dir, "pipeline-deploy-body.md"), "utf8");
      } catch {
        return "";
      }
    })();
    return { r, calls: readFileSync(log, "utf8").trim().split("\n"), body };
  };

  it("a failure opens one labelled issue, or comments on the open one, @mentioning the owner", () => {
    const fresh = runReport("failure", "");
    expect(fresh.r.status, fresh.r.stderr).toBe(0);
    expect(fresh.calls.some((c) => c.startsWith("label create pipeline-deploy"))).toBe(true);
    expect(
      fresh.calls.some(
        (c) => c.startsWith("issue create") && c.includes("--label pipeline-deploy"),
      ),
    ).toBe(true);
    expect(fresh.body).toContain("@owner");
    expect(fresh.body).toContain("https://example.invalid/run/1");
    const again = runReport("cancelled", "12");
    expect(again.r.status).toBe(0);
    expect(again.calls.some((c) => c.startsWith("issue comment 12"))).toBe(true);
    expect(again.calls.some((c) => c.startsWith("issue create"))).toBe(false);
  });

  it("a success closes the open issue, and does nothing when none is open", () => {
    const closing = runReport("success", "12");
    expect(closing.r.status).toBe(0);
    expect(closing.calls.some((c) => c.startsWith("issue close 12"))).toBe(true);
    const quiet = runReport("success", "");
    expect(quiet.r.status).toBe(0);
    expect(quiet.calls.filter((c) => !c.startsWith("issue list"))).toEqual([]);
  });
});
