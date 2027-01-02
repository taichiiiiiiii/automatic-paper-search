import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import * as api from "../src/index.js";
import * as hashKeys from "../src/operator/hash-keys.js";
import * as restore from "../src/operator/restore.js";
import * as role from "../src/operator/role.js";
import { ACCOUNTS_ROOT, apiRequire, REPO_ROOT, statementsOf } from "./support/db.js";

/** Nothing that runs in production contains this package (#1195). */
const tracked = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  },
)
  .split("\0")
  .filter(Boolean);
const read = (file: string) => readFileSync(join(REPO_ROOT, file), "utf8");
const ours = tracked.filter((f) => f.startsWith("apps/accounts/"));
const withoutComments = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

type Esbuild = {
  build(options: object): Promise<{ metafile: { inputs: Record<string, unknown> } }>;
};
const esbuild = createRequire(apiRequire.resolve("wrangler/package.json"))("esbuild") as Esbuild;

async function inputsOf(entry: string): Promise<string[]> {
  const { metafile } = await esbuild.build({
    entryPoints: [entry],
    absWorkingDir: REPO_ROOT,
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    platform: "node",
    external: ["cloudflare:*", "node:*"],
    logLevel: "silent",
  });
  return Object.keys(metafile.inputs);
}

describe("the accounts package is in nothing that is live", () => {
  const configs = tracked.filter((f) => /(^|\/)wrangler[^/]*\.(jsonc?|toml)$/.test(f));
  const mains = configs.flatMap((f) => {
    const main = /"main"\s*:\s*"([^"]+)"/.exec(withoutComments(read(f)))?.[1];
    return main ? [join(dirname(f), main)] : [];
  });
  const entries = [...new Set([...mains, "apps/api/src/pages-function/entry.ts"])];

  it("no Worker or Pages Function bundle contains it", async () => {
    expect(entries).toEqual(
      expect.arrayContaining(["apps/api/src/index.ts", "apps/api/src/pipeline/worker.ts"]),
    );
    for (const entry of entries) {
      const inputs = await inputsOf(entry);
      expect(inputs, entry).toContain(entry);
      expect(
        inputs.filter((i) => i.includes("apps/accounts")),
        entry,
      ).toEqual([]);
    }
  }, 60_000);

  it("the same check finds it in a bundle that does import it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "accounts-import-"));
    try {
      const entry = join(dir, "entry.ts");
      writeFileSync(entry, `export * from ${JSON.stringify(join(ACCOUNTS_ROOT, "src/index.ts"))};`);
      const inputs = await inputsOf(entry);
      expect(inputs.filter((i) => i.includes("apps/accounts")).length).toBeGreaterThan(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("no other source, config or deploy workflow names it", () => {
    const hits = tracked.filter(
      (f) =>
        !f.startsWith("apps/accounts/") &&
        (/^(apps|packages)\/.*\.(ts|tsx|mts|js|mjs|jsonc?)$/.test(f) ||
          /^(\.github|docker)\//.test(f) ||
          f === "package.json") &&
        /@paperpilot\/accounts|(?:apps|\.\.)\/accounts\/(?:src|migrations)/.test(read(f)),
    );
    expect(hits).toEqual([".github/workflows/tests.yml"]);
    for (const line of read(".github/workflows/tests.yml").split("\n")) {
      if (line.includes("@paperpilot/accounts")) {
        // Only these two: `practice:*` empties a real database.
        expect(line).toMatch(/run: pnpm --filter @paperpilot\/accounts test:accounts(-d1)?$/);
      }
    }
  });

  it("there is no Worker for it, and no live config has a D1 database", () => {
    expect(ours.filter((f) => /wrangler|functions\//.test(f))).toEqual([]);
    for (const f of configs) expect(withoutComments(read(f)), f).not.toMatch(/d1_databases/);
  });
});

describe("rules for the code here", () => {
  const sources = ours.filter((f) => f.startsWith("apps/accounts/src/"));

  it("never uses REPLACE, and sets a role in the operator's files only", () => {
    expect(sources.length).toBeGreaterThan(10);
    for (const f of sources) expect(withoutComments(read(f)), f).not.toMatch(/\bREPLACE\b/);
    expect(sources.filter((f) => /SET\s+role\b/i.test(read(f)))).toEqual([
      "apps/accounts/src/operator/restore.ts",
      "apps/accounts/src/operator/role.ts",
    ]);
  });

  it("never uses PRAGMA: on D1 it stays on for everybody, and one turns the CHECKs off", () => {
    const migrations = ours.filter((f) => f.startsWith("apps/accounts/migrations/"));
    expect(migrations.length).toBeGreaterThan(1);
    for (const f of [...sources, ...migrations]) expect(read(f), f).not.toMatch(/\bPRAGMA\b/i);
  });

  it("nothing but tests imports the operator's command, the generation side or a log", () => {
    for (const f of sources) {
      const text = withoutComments(read(f));
      expect(text, f).not.toMatch(/operator\//);
      expect(text, f).not.toMatch(/\bconsole\./);
      expect(text, f).not.toMatch(/\b(github|publisher)\b/i);
    }
  });

  it("the index has no unguarded move of a person and nothing of the operator's", () => {
    const names = Object.keys(api);
    expect(names).toContain("resolveSubject");
    const operators = [hashKeys, restore, role].flatMap((m) => Object.keys(m));
    expect(operators.length).toBeGreaterThan(6);
    for (const name of ["moveSubject", ...operators]) expect(names).not.toContain(name);
  });

  it("the splitter of the tests keeps a trigger in one piece", () => {
    const two =
      "CREATE TABLE t (a); -- x\nCREATE TRIGGER g AFTER DELETE ON t\nBEGIN SELECT 1; SELECT 2; END;\n";
    expect(statementsOf(two)).toHaveLength(2);
  });
});
