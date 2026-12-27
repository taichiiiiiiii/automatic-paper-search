/**
 * #1027 review M1 / U1 (design 57 §19.6 PR-a): the wrapper's code form is ONE
 * value. `prepareGateCode` derives it from the env, confirms the image form
 * to the pipeline DO (`POST /v1/code/<sha256 of the record file>`) only when
 * that value is `image` and the image's record is readable, and main passes
 * the same value to all three gate forms (publish / ingest / replay) and the
 * same digest into the summary (`image_code`). The tree form reports and
 * prints nothing new. containerGateCode.ts is loaded by the image form only.
 *
 * Builds its own trees; never reads the published data (stays out of the
 * data-only test selection).
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gateVerdictSummary } from "../../../src/lineage/theme/containerGate.js";
import {
  IMAGE_CODE_FILE,
  IMAGE_CODE_SCHEMA,
} from "../../../src/lineage/theme/containerGateCode.js";
import {
  RUN_CODE_PATH_PREFIX,
  RUN_GATE_CODE_ENV,
  RUN_GATE_CURSOR_ENV,
  RUN_GATE_CURSOR_TREE_ENV,
  RUN_GATE_MODE_ENV,
  RUN_GATE_PROMOTED_ENV,
  RUN_GATE_PROMOTED_TREE_ENV,
  RUN_GATE_TIP_ENV,
  RUN_GATE_TREE_ENV,
  RUN_KERNEL_PATH_PREFIX,
} from "../../../src/lineage/theme/containerGateEnv.js";
import {
  type MainDeps,
  main,
  prepareGateCode,
  RUN_GATE_CODE_LINE_PREFIX,
  RUN_RESULT_URL_ENV,
} from "../../../src/lineage/theme/containerRunCli.js";
import { DRIFT_SET_SCHEMA } from "../../../src/release/gate/driftSet.js";

vi.setConfig({ testTimeout: 60_000 });

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "../../../src/lineage/theme");
const URL_ = "http://run-result.paperpilot.internal/v1/summary";
const A = "a1".repeat(20);
const B = "b2".repeat(20);
const C = "c3".repeat(20);
const D = "d4".repeat(20);
const GATE = { [RUN_GATE_TIP_ENV]: A, [RUN_GATE_TREE_ENV]: B };
const FORMS = {
  publish: GATE,
  ingest: {
    ...GATE,
    [RUN_GATE_MODE_ENV]: "ingest",
    [RUN_GATE_CURSOR_ENV]: C,
    [RUN_GATE_CURSOR_TREE_ENV]: D,
  },
  replay: {
    ...GATE,
    [RUN_GATE_MODE_ENV]: "replay",
    [RUN_GATE_PROMOTED_ENV]: C,
    [RUN_GATE_PROMOTED_TREE_ENV]: D,
  },
} as const;

let dir: string;
let order: string[];
let posted: Array<{ url: string; body: string | null }>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "run-code-1027-"));
  order = [];
  posted = [];
  vi.stubGlobal("fetch", (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    order.push(`fetch ${new URL(u).pathname}`);
    posted.push({ url: u, body: typeof init?.body === "string" ? init.body : null });
    const path = new URL(u).pathname;
    return new Response(null, { status: path.startsWith("/v1/output/") ? 201 : 204 });
  }) as typeof fetch);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** An image root with a structurally valid code record; returns its digest. */
function imageRoot(): { root: string; digest: string } {
  const root = mkdtempSync(join(dir, "image-"));
  const text = `${JSON.stringify(
    {
      schema: IMAGE_CODE_SCHEMA,
      revision: "unknown",
      drift_set: { schema: DRIFT_SET_SCHEMA, entry_points: [], files: [], external_packages: [] },
      sha256: {},
    },
    null,
    2,
  )}\n`;
  writeFileSync(join(root, IMAGE_CODE_FILE), text);
  return { root, digest: createHash("sha256").update(text).digest("hex") };
}

/** Fakes for every gate form and the CLI: each records the code it was given. */
function fakes(seen: Array<{ form: string; code: unknown; imageCode?: unknown }>): MainDeps {
  return {
    ingest: async (_r, deps) => {
      order.push("gate ingest");
      seen.push({ form: "ingest", code: deps.code, imageCode: deps.imageCode });
      return 0;
    },
    replay: async (_r, deps) => {
      order.push("gate replay");
      seen.push({ form: "replay", code: deps.code, imageCode: deps.imageCode });
      return 0;
    },
    gate: async (opts) => {
      order.push("gate publish");
      seen.push({ form: "publish", code: opts.code });
      return {
        verdict: null,
        summary: gateVerdictSummary(null, 0, "no_output"),
        release: null,
      } as never;
    },
    child: async () => {
      order.push("child");
      return 0;
    },
    prepare: async () => {
      order.push("prepare");
      return null;
    },
  };
}

const summaryPosted = () => {
  const s = posted.find((p) => new URL(p.url).pathname === "/v1/summary");
  return s?.body ? (JSON.parse(s.body) as Record<string, unknown>) : null;
};

describe("#1027 U1: main passes the one code value to every gate form", () => {
  for (const form of ["publish", "ingest", "replay"] as const) {
    it(`${form}: image → the gate gets "image"; the digest is reported first and named by the summary`, async () => {
      const { root, digest } = imageRoot();
      const seen: Array<{ form: string; code: unknown; imageCode?: unknown }> = [];
      const env = { ...FORMS[form], [RUN_GATE_CODE_ENV]: "image", [RUN_RESULT_URL_ENV]: URL_ };
      expect(await main([], { ...fakes(seen), env, appRoot: root })).toBe(0);
      expect(seen).toEqual([
        form === "publish" ? { form, code: "image" } : { form, code: "image", imageCode: digest },
      ]);
      // kernel, then the code report, before the CLI / T's preparation / the gate
      const report = `fetch ${RUN_CODE_PATH_PREFIX}${digest}`;
      expect(order[0]).toMatch(new RegExp(`^fetch ${RUN_KERNEL_PATH_PREFIX}`));
      expect(order[1]).toBe(report);
      expect(order.filter((o) => o.startsWith(`fetch ${RUN_CODE_PATH_PREFIX}`))).toEqual([report]);
      if (form === "publish") {
        expect(order.slice(2, 4).sort()).toEqual(["child", "prepare"]);
        expect(summaryPosted()).toMatchObject({ image_code: digest });
      }
    });

    it(`${form}: tree (unset) → the gate gets "tree"; nothing is reported, no image_code`, async () => {
      const { root } = imageRoot();
      const seen: Array<{ form: string; code: unknown; imageCode?: unknown }> = [];
      const env = { ...FORMS[form], [RUN_RESULT_URL_ENV]: URL_ };
      expect(await main([], { ...fakes(seen), env, appRoot: root })).toBe(0);
      expect(seen).toEqual([
        form === "publish" ? { form, code: "tree" } : { form, code: "tree", imageCode: null },
      ]);
      expect(order.some((o) => o.startsWith(`fetch ${RUN_CODE_PATH_PREFIX}`))).toBe(false);
      if (form === "publish") expect(summaryPosted()).not.toHaveProperty("image_code");
    });
  }

  it("image without a readable record: the gate still gets image (it refuses, code_drift); nothing is confirmed", async () => {
    const root = mkdtempSync(join(dir, "no-record-"));
    const seen: Array<{ form: string; code: unknown; imageCode?: unknown }> = [];
    const env = { ...FORMS.publish, [RUN_GATE_CODE_ENV]: "image", [RUN_RESULT_URL_ENV]: URL_ };
    await main([], { ...fakes(seen), env, appRoot: root });
    expect(seen).toEqual([{ form: "publish", code: "image" }]);
    expect(order.some((o) => o.startsWith(`fetch ${RUN_CODE_PATH_PREFIX}`))).toBe(false);
    expect(summaryPosted()).not.toHaveProperty("image_code");
  });

  it("an invalid form value is passed on as invalid (usage), never reported", async () => {
    const { root } = imageRoot();
    const seen: Array<{ form: string; code: unknown; imageCode?: unknown }> = [];
    const env = { ...FORMS.ingest, [RUN_GATE_CODE_ENV]: "IMAGE", [RUN_RESULT_URL_ENV]: URL_ };
    await main([], { ...fakes(seen), env, appRoot: root });
    expect(seen).toEqual([{ form: "ingest", code: "invalid", imageCode: null }]);
    expect(order.some((o) => o.startsWith(`fetch ${RUN_CODE_PATH_PREFIX}`))).toBe(false);
  });
});

describe("#1027 review M1: prepareGateCode", () => {
  it("reports exactly once, POST without a body, and prints one line with the digest", async () => {
    const { root, digest } = imageRoot();
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const lines: string[] = [];
    const r = await prepareGateCode({ [RUN_GATE_CODE_ENV]: "image" }, URL_, {
      appRoot: root,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), ...(init ? { init } : {}) });
        return new Response(null, { status: 204 });
      }) as typeof fetch,
      write: (l) => lines.push(l),
      warn: () => {},
    });
    expect(r).toEqual({ code: "image", imageCode: digest });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).pathname).toBe(`${RUN_CODE_PATH_PREFIX}${digest}`);
    expect(calls[0]!.init?.method).toBe("POST");
    expect(calls[0]!.init?.body).toBeUndefined();
    expect(lines).toEqual([
      `${RUN_GATE_CODE_LINE_PREFIX}${JSON.stringify({ code: "image", record_sha256: digest })}\n`,
    ]);
    expect(digest).toBe(
      createHash("sha256")
        .update(readFileSync(join(root, IMAGE_CODE_FILE)))
        .digest("hex"),
    );
  });

  it("a refused or lost report is said on stderr; the digest still goes in the summary (the DO decides)", async () => {
    const { root, digest } = imageRoot();
    for (const fetchImpl of [
      (async () => new Response(null, { status: 409 })) as unknown as typeof fetch,
      (async () => {
        throw new Error("reset");
      }) as unknown as typeof fetch,
    ]) {
      const warned: string[] = [];
      const r = await prepareGateCode({ [RUN_GATE_CODE_ENV]: "image" }, URL_, {
        appRoot: root,
        fetchImpl,
        write: () => {},
        warn: (l) => warned.push(l),
      });
      expect(r).toEqual({ code: "image", imageCode: digest });
      expect(warned.join()).toMatch(/image code report not recorded/);
    }
  });

  it("the tree form and an invalid value read nothing and say nothing", async () => {
    for (const env of [{}, { [RUN_GATE_CODE_ENV]: "tree" }]) {
      const said: string[] = [];
      const r = await prepareGateCode(env, URL_, {
        read: () => {
          throw new Error("must not read");
        },
        fetchImpl: (async () => {
          throw new Error("must not fetch");
        }) as unknown as typeof fetch,
        write: (l) => said.push(l),
        warn: (l) => said.push(l),
      });
      expect(r.imageCode).toBeNull();
      expect(r.code).toBe(env === undefined || !(RUN_GATE_CODE_ENV in env) ? "tree" : "invalid");
      expect(said).toEqual([]);
    }
  });
});

describe("#1027 S4: containerGateCode.ts is loaded by the image form only", () => {
  it("no static value import of it in the gate or the wrapper (type imports and import() only)", () => {
    for (const f of ["containerGate.ts", "containerRunCli.ts"]) {
      const src = readFileSync(join(SRC, f), "utf-8");
      const statics = [
        ...src.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"\.\/containerGateCode\.js";/gms),
      ];
      for (const m of statics) expect(m[1], `${f}: ${m[0]}`).toBe("type ");
      expect(src, f).toContain('await import("./containerGateCode.js")');
    }
  });

  it("at run time: a tree-form gate never loads it; an image-form one does", async () => {
    vi.resetModules();
    let loaded = 0;
    vi.doMock("../../../src/lineage/theme/containerGateCode.js", async (orig) => {
      loaded += 1;
      return await orig();
    });
    const g = await import("../../../src/lineage/theme/containerGate.js");
    const base = {
      request: { tip: A, tree: B },
      writtenLineage: null,
      slug: null,
      appRoot: dir,
      workParent: dir,
      lockEgress: null,
      log: () => {},
    };
    const tree = await g.runContainerGate({ ...base, code: "tree" });
    expect(tree.summary.reason).toBe("no_output");
    expect(loaded).toBe(0);
    await g.runContainerGate({ ...base, code: "image" });
    expect(loaded).toBe(1);
    vi.doUnmock("../../../src/lineage/theme/containerGateCode.js");
  });
});
