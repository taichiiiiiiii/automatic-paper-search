/**
 * #1032 item 4: the image smoke's logic (`containerRunCodeSmokeCli.ts`) runs
 * the real containerRunCli `main` with the image form against a local stub
 * result host. In the image CI runs it for real (container-image.yml); here
 * it is checked against a built record, and against a `main` that breaks
 * each property it guards. Builds its own root; never reads published data.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IMAGE_CODE_FILE,
  IMAGE_CODE_SCHEMA,
} from "../../../src/lineage/theme/containerGateCode.js";
import { RUN_CODE_PATH_PREFIX } from "../../../src/lineage/theme/containerGateEnv.js";
import { main } from "../../../src/lineage/theme/containerRunCli.js";
import { runCodeSmoke } from "../../../src/lineage/theme/containerRunCodeSmokeCli.js";
import { DRIFT_SET_SCHEMA } from "../../../src/release/gate/driftSet.js";

vi.setConfig({ testTimeout: 60_000 });

let root: string;
let digest: string;
beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  root = mkdtempSync(join(tmpdir(), "run-code-smoke-1032-"));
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
  digest = createHash("sha256").update(text).digest("hex");
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("#1032: the image smoke of the real wrapper entry", () => {
  it("passes with the real main: one report of the record's digest, before T's fetch, same digest in the summary", async () => {
    const r = await runCodeSmoke(root);
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.record_sha256).toBe(digest);
    const codeAt = r.requests.indexOf(`POST ${RUN_CODE_PATH_PREFIX}${digest}`);
    expect(codeAt).toBeGreaterThanOrEqual(0);
    expect(r.requests.indexOf("POST /v1/summary")).toBeGreaterThan(codeAt);
  });

  it("fails when main does not run the image form (no report, no image_code)", async () => {
    const tree: typeof main = (argv, deps = {}) =>
      main(argv, { ...deps, env: { ...deps.env, PAPERPILOT_RUN_GATE_CODE: "tree" } });
    const r = await runCodeSmoke(root, tree);
    expect(r.ok).toBe(false);
    expect(r.problems.join("|")).toMatch(/one code report/);
    expect(r.problems.join("|")).toMatch(/image_code/);
  });

  it("fails when the report reaches the host only after T's preparation starts", async () => {
    // a main that starts T's preparation before reporting
    const late: typeof main = async (argv, deps = {}) => {
      await deps.prepare?.(null, root);
      return main(argv, deps);
    };
    const r = await runCodeSmoke(root, late);
    expect(r.ok).toBe(false);
    expect(r.problems.join("|")).toMatch(/before T's fetch/);
  });

  it("fails when the summary names another digest, or the record is missing", async () => {
    const other: typeof main = (argv, deps = {}) => {
      const orig = globalThis.fetch;
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/v1/summary") && typeof init?.body === "string")
          return orig(url, {
            ...init,
            body: JSON.stringify({ ...JSON.parse(init.body), image_code: "0".repeat(64) }),
          });
        return orig(url, init);
      }) as typeof fetch;
      return main(argv, deps).finally(() => {
        globalThis.fetch = orig;
      });
    };
    const r = await runCodeSmoke(root, other);
    expect(r.ok).toBe(false);
    expect(r.problems.join("|")).toMatch(/summary image_code is 0{64}/);
    rmSync(join(root, IMAGE_CODE_FILE));
    await expect(runCodeSmoke(root)).rejects.toThrow();
  });
});
