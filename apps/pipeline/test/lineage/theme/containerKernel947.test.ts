// #947 (design 57 D-57-28): the wrapper classifies its int8 kernel at startup
// (localKernel()), reports it before anything else, and never uploads a theme
// build's release from a Container that is not x64-vnni.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RUN_KERNEL_PATH_PREFIX } from "../../../src/lineage/theme/containerGateEnv.js";
import {
  RUN_KERNEL_LINE_PREFIX,
  RUN_RELEASE_REFUSED_LINE_PREFIX,
  releaseKernelRefusal,
  reportKernelAtStartup,
  uploadThemeBuildRelease,
} from "../../../src/lineage/theme/containerRunCli.js";
import { int8KernelClass, localKernel } from "../../../src/lineage/theme/embeddingReferenceCli.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_SRC = readFileSync(join(HERE, "../../../src/lineage/theme/containerRunCli.ts"), "utf8");
const URL_TEXT = "http://run-result.paperpilot.internal/v1/summary";
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function recorder(status = 204) {
  const seen: Array<{ url: string; method: string | undefined; body: unknown }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), method: init?.method, body: init?.body });
    return new Response(null, { status });
  }) as typeof fetch;
  return { seen, fetchImpl };
}

const cpuinfo = (flags: string) => `model name\t: Test CPU\nflags\t\t: ${flags}\n`;

describe("#947: the startup kernel report", () => {
  it("classifies with localKernel()'s rule and POSTs /v1/kernel/<class> with no body", async () => {
    for (const [flags, expected] of [
      ["fpu avx2 avx512f avx512_vnni", "x64-vnni"],
      ["fpu avx2 avx_vnni", "x64-vnni"],
      ["fpu avx2 amx_int8", "x64-vnni"],
      ["fpu avx2 avx512f avx512bw", "x64-maddubs"],
      ["fpu sse4_2", "unknown"],
    ] as const) {
      const { seen, fetchImpl } = recorder();
      const lines: string[] = [];
      const r = await reportKernelAtStartup(URL_TEXT, {
        kernel: () => ({ kernel: int8KernelClass(cpuinfo(flags), "x64"), cpu: "Test CPU" }),
        fetchImpl,
        write: (l) => lines.push(l),
        warn: () => {},
      });
      expect(r, flags).toEqual({ kernel: expected, reported: true });
      expect(seen).toEqual([
        {
          url: `http://run-result.paperpilot.internal${RUN_KERNEL_PATH_PREFIX}${expected}`,
          method: "POST",
          body: undefined,
        },
      ]);
      expect(lines).toEqual([
        `${RUN_KERNEL_LINE_PREFIX}${JSON.stringify({ kernel: expected, cpu: "Test CPU" })}\n`,
      ]);
    }
  });

  it("another architecture / no cpuinfo / a throwing probe is `unknown`, never a guess", async () => {
    for (const probe of [
      () => ({ kernel: int8KernelClass(cpuinfo("avx2 avx512_vnni"), "arm64"), cpu: "arm64" }),
      () => ({ kernel: int8KernelClass(null, "x64"), cpu: "x64" }),
      () => ({ kernel: "x64-amx" as never, cpu: "x" }),
      () => {
        throw new Error("no /proc");
      },
    ]) {
      const { seen, fetchImpl } = recorder();
      const r = await reportKernelAtStartup(URL_TEXT, {
        kernel: probe,
        fetchImpl,
        write: () => {},
        warn: () => {},
      });
      expect(r.kernel).toBe("unknown");
      expect(seen[0]!.url.endsWith(`${RUN_KERNEL_PATH_PREFIX}unknown`)).toBe(true);
    }
  });

  it("a refused or failed report is said on stderr and the run goes on (reported: false)", async () => {
    for (const fetchImpl of [
      recorder(409).fetchImpl,
      (async () => {
        throw new Error("down");
      }) as unknown as typeof fetch,
    ]) {
      const warned: string[] = [];
      const r = await reportKernelAtStartup(URL_TEXT, {
        kernel: () => ({ kernel: "x64-vnni", cpu: "c" }),
        fetchImpl,
        write: () => {},
        warn: (l) => warned.push(l),
      });
      expect(r).toEqual({ kernel: "x64-vnni", reported: false });
      expect(warned.join("")).toMatch(/int8 kernel report not recorded/);
    }
  });

  it("no result URL (outside the Durable Object): the line only, nothing posted", async () => {
    const { seen, fetchImpl } = recorder();
    const r = await reportKernelAtStartup(null, {
      kernel: () => ({ kernel: "x64-maddubs", cpu: "c" }),
      fetchImpl,
      write: () => {},
    });
    expect(r).toEqual({ kernel: "x64-maddubs", reported: null });
    expect(seen).toEqual([]);
  });

  it("localKernel() itself is what main() uses (the existing classifier, not a copy)", () => {
    const k = localKernel();
    expect(k.kernel === null || ["x64-vnni", "x64-maddubs"].includes(k.kernel)).toBe(true);
    expect(CLI_SRC).toMatch(/import \{ localKernel \} from "\.\/embeddingReferenceCli\.js";/);
    expect(CLI_SRC).toMatch(/\(deps\.kernel \?\? localKernel\)\(\)/);
  });
});

describe("#947: a theme build's release is uploaded only from x64-vnni", () => {
  const a = Buffer.from('{"a":1}\n');
  const bundle = {
    objects: [{ sha256: sha256(a), bytes: a }],
    draft: { schema: "pipeline-release-draft-v1" },
  } as unknown as Parameters<typeof uploadThemeBuildRelease>[1];

  it("releaseKernelRefusal: only x64-vnni passes", () => {
    expect(releaseKernelRefusal("x64-vnni")).toBeNull();
    expect(releaseKernelRefusal("x64-maddubs")).toBe("int8_kernel_not_vnni");
    expect(releaseKernelRefusal("unknown")).toBe("int8_kernel_unknown");
  });

  it("maddubs / unknown: nothing is sent, one refusal line and a stderr line say why", async () => {
    for (const [kernel, reason] of [
      ["x64-maddubs", "int8_kernel_not_vnni"],
      ["unknown", "int8_kernel_unknown"],
    ] as const) {
      const { seen, fetchImpl } = recorder(201);
      const lines: string[] = [];
      const warned: string[] = [];
      const r = await uploadThemeBuildRelease(URL_TEXT, bundle, kernel, {
        fetchImpl,
        write: (l) => lines.push(l),
        warn: (l) => warned.push(l),
      });
      expect(r).toBe(reason);
      expect(seen).toEqual([]);
      expect(lines).toEqual([
        `${RUN_RELEASE_REFUSED_LINE_PREFIX}${JSON.stringify({ reason, kernel })}\n`,
      ]);
      expect(warned.join("")).toMatch(new RegExp(`int8 kernel ${kernel} is not x64-vnni`));
    }
  });

  it("x64-vnni: every object, then the draft", async () => {
    const { seen, fetchImpl } = recorder(201);
    const r = await uploadThemeBuildRelease(URL_TEXT, bundle, "x64-vnni", {
      fetchImpl,
      write: () => {},
    });
    expect(r).toBe("uploaded");
    expect(seen.map((s) => new URL(s.url).pathname)).toEqual([
      `/v1/release/object/${sha256(a)}`,
      "/v1/release/draft",
    ]);
  });
});

describe("#947: main() reports first and guards the theme build's upload", () => {
  const body = CLI_SRC.slice(CLI_SRC.indexOf("export async function main("));

  it("the report is the first statement: before the temp dir, ingest / replay, the CLI and the gate", () => {
    const at = (needle: string) => {
      const i = body.indexOf(needle);
      expect(i, needle).toBeGreaterThan(0);
      return i;
    };
    const report = at("await reportKernelAtStartup(url)");
    // #1027 (review M1): the image-code report follows it, still before anything runs
    const code = at("await prepareGateCode(env, url, { appRoot })");
    expect(at("const url = resultUrl(env)")).toBeLessThan(report);
    expect(report).toBeLessThan(code);
    for (const later of [
      "mkdtempSync(",
      "ingestGateRequest(env)",
      "replayGateRequest(env)",
      "runChild)(",
      "beginTipPreparation(",
      ").runContainerGate",
    ])
      expect(code, later).toBeLessThan(at(later));
  });

  it("the theme build's release goes through the kernel guard only (no direct uploadRelease in main)", () => {
    expect(body).toContain("await uploadThemeBuildRelease(url, release, kernel)");
    expect(body).not.toMatch(/\buploadRelease\(/);
  });
});
