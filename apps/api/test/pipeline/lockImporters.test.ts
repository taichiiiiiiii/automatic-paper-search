import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// A workspace package with no importer in pnpm-lock.yaml makes every
// `pnpm install --frozen-lockfile` write the lockfile back. The promotion on
// GitHub and the Container gate then refuse the dirty tree (#1199, #1198).
const root = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

describe("pnpm-lock.yaml", () => {
  it("has an importer for every workspace package", () => {
    const packages = ["apps", "packages"].flatMap((dir) =>
      readdirSync(join(root, dir))
        .map((name) => `${dir}/${name}`)
        .filter((path) => existsSync(join(root, path, "package.json"))),
    );
    expect(packages).toContain("apps/api");

    const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");
    const importers = lock.slice(lock.indexOf("\nimporters:\n"), lock.indexOf("\npackages:\n"));
    const missing = packages.filter((path) => !new RegExp(`^  ${path}:`, "m").test(importers));
    expect(missing).toEqual([]);
  });
});
