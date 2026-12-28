/**
 * #1032: the image smoke of the wrapper's image form — the REAL
 * `containerRunCli.ts` `main`, with `PAPERPILOT_RUN_GATE_CODE=image`, the
 * image's own code record and a local stub standing in for the result host
 * (`run-result.paperpilot.internal`). Needs no network and no secrets, so
 * container-image.yml runs it with `--network none` as USER node:
 *
 *   node --import tsx apps/pipeline/src/lineage/theme/containerRunCodeSmokeCli.ts
 *
 * It checks what the Worker's `gate_code: image` release depends on, which
 * the in-process unit tests cannot see in the built image:
 *  - the code report (`POST /v1/code/<sha256 of the record file>`) is RECEIVED
 *    by the host before T's preparation (the first T fetch) starts and before
 *    the gate runs;
 *  - the digest is the record file's own sha256 (computed here, not by the
 *    wrapper);
 *  - the summary the host receives names the same digest (`image_code`);
 *  - the gate gets the image form and the same digest (#1032 item 2).
 * The theme CLI, T's fetch and the gate are stood in (they would need the
 * network); everything else is main itself.
 *
 * Prints one `PAPERPILOT_RUN_CODE_SMOKE {...}` line; exit 0 when every check
 * holds, 1 otherwise.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../../shared/cli/isMain.js";
import { gateVerdictSummary } from "./containerGate.js";
import { IMAGE_CODE_FILE } from "./containerGateCode.js";
import {
  RUN_CODE_PATH_PREFIX,
  RUN_GATE_CODE_ENV,
  RUN_GATE_TIP_ENV,
  RUN_GATE_TREE_ENV,
} from "./containerGateEnv.js";
import { main, RUN_RESULT_URL_ENV } from "./containerRunCli.js";

export const RUN_CODE_SMOKE_LINE_PREFIX = "PAPERPILOT_RUN_CODE_SMOKE ";

type MainFn = typeof main;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");

/** Fixed ids: nothing is fetched, the gate and T's preparation are stand-ins. */
const TIP = "a1".repeat(20);
const TREE = "b2".repeat(20);

export interface CodeSmokeResult {
  ok: boolean;
  problems: string[];
  record_sha256: string;
  /** What the stub host received, in order (`METHOD /path`, summary and outputs included). */
  requests: string[];
}

export async function runCodeSmoke(
  appRoot: string = REPO_ROOT,
  mainFn: MainFn = main,
): Promise<CodeSmokeResult> {
  const problems: string[] = [];
  // the record file's own digest, computed here (not by the wrapper)
  const expected = createHash("sha256")
    .update(readFileSync(join(appRoot, IMAGE_CODE_FILE)))
    .digest("hex");
  const requests: string[] = [];
  const got: { summary: Record<string, unknown> | null } = { summary: null };
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://stub.invalid").pathname;
    requests.push(`${req.method} ${path}`);
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (path === "/v1/summary") {
        try {
          got.summary = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<
            string,
            unknown
          >;
        } catch {
          got.summary = null;
        }
      }
      res.statusCode = path.startsWith("/v1/output/") ? 201 : 204;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const codeReport = (): string | undefined =>
    requests.find((r) => r.startsWith(`POST ${RUN_CODE_PATH_PREFIX}`));
  const gateSeen: Array<{ code: unknown; imageCode: unknown }> = [];
  const before: { t: boolean | null; gate: boolean | null } = { t: null, gate: null };
  try {
    const code = await mainFn([], {
      env: {
        [RUN_RESULT_URL_ENV]: `http://127.0.0.1:${port}/v1/summary`,
        [RUN_GATE_CODE_ENV]: "image",
        [RUN_GATE_TIP_ENV]: TIP,
        [RUN_GATE_TREE_ENV]: TREE,
      },
      appRoot,
      // #1015 3: on another kernel the run would stop before the gate; this
      // smoke checks the image form, whatever CPU the runner has
      kernel: () => ({ kernel: "x64-vnni", cpu: "smoke" }),
      // no theme CLI (it needs the network and keys)
      child: async () => 0,
      // T's first fetch would start here: the host must already hold the report
      prepare: async () => {
        before.t = (before.t ?? true) && codeReport() !== undefined;
        return null;
      },
      gate: async (opts) => {
        before.gate = (before.gate ?? true) && codeReport() !== undefined;
        gateSeen.push({ code: opts.code, imageCode: (opts as { imageCode?: unknown }).imageCode });
        return {
          verdict: null,
          summary: gateVerdictSummary(null, 0, "no_output"),
          release: null,
        } as never;
      },
    });
    if (code !== 0) problems.push(`main exited ${code}`);
  } catch (e) {
    problems.push(`main threw: ${String(e).slice(0, 200)}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const reports = requests.filter((r) => r.startsWith(`POST ${RUN_CODE_PATH_PREFIX}`));
  if (reports.length !== 1) problems.push(`expected one code report, got ${reports.length}`);
  else if (reports[0] !== `POST ${RUN_CODE_PATH_PREFIX}${expected}`)
    problems.push(`the reported digest is not the record file's sha256 (${reports[0]})`);
  if (before.t !== true) problems.push("the code report had not reached the host before T's fetch");
  if (before.gate !== true)
    problems.push("the code report had not reached the host before the gate");
  const s = got.summary;
  if (s === null) problems.push("the host received no summary");
  else if (s.image_code !== expected)
    problems.push(`summary image_code is ${String(s.image_code)}`);
  const g = gateSeen[0];
  if (g === undefined || g.code !== "image" || g.imageCode !== expected)
    problems.push(`the gate was not given the image form and the digest (${JSON.stringify(g)})`);
  const iSummary = requests.indexOf("POST /v1/summary");
  const iReport = requests.findIndex((r) => r.startsWith(`POST ${RUN_CODE_PATH_PREFIX}`));
  if (iReport < 0 || iSummary < 0 || iReport > iSummary)
    problems.push("the summary reached the host before the code report");
  return { ok: problems.length === 0, problems, record_sha256: expected, requests };
}

if (isMain(import.meta.url)) {
  runCodeSmoke().then(
    (r) => {
      process.stdout.write(`${RUN_CODE_SMOKE_LINE_PREFIX}${JSON.stringify(r)}\n`);
      process.exitCode = r.ok ? 0 : 1;
    },
    (e: unknown) => {
      process.stderr.write(`code-smoke: ${String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
