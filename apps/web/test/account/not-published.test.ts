// #1196: the account screens must not be part of the published site.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const WEB = join(__dirname, "..", "..");
const OUT = join(WEB, "out");
const ROUTES = ["login", "welcome", "my", "account"];

const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).map((f) => f.split("\\").join("/"));

async function config(flag: string | undefined) {
  vi.resetModules();
  vi.stubEnv("PAPERPILOT_ACCOUNT_SCREENS", flag);
  return (await import("../../next.config")).default;
}

afterEach(() => vi.unstubAllEnvs());

describe("account screens stay out of the published site", () => {
  it("are routes only with the flag, which is off by default", async () => {
    for (const off of [undefined, "", "0", "true"]) {
      expect((await config(off)).pageExtensions).toBeUndefined();
    }
    expect((await config("1")).pageExtensions).toContain("account.tsx");
  });

  it("have no route file that a default build would pick up", () => {
    const routes = files(join(WEB, "app", "(account)")).filter((f) => f.endsWith(".tsx"));
    expect(routes.length).toBeGreaterThan(0);
    for (const file of routes) expect(file).toMatch(/(^|\/)(page|layout)\.account\.tsx$/);
  });

  it("are not imported or linked by any published page or component", () => {
    for (const dir of ["app", "components", "lib"]) {
      for (const file of files(join(WEB, dir))) {
        if (!/\.tsx?$/.test(file) || /(^|\/)(\(account\)|account)\//.test(file)) continue;
        const source = readFileSync(join(WEB, dir, file), "utf8");
        expect(source, `${dir}/${file}`).not.toMatch(/\/account\/|\(account\)/);
        expect(source, `${dir}/${file}`).not.toMatch(/["'`]\/(login|welcome|my)\//);
      }
    }
  });

  it("are switched on by no workflow", () => {
    const root = join(WEB, "..", "..", ".github");
    for (const file of files(root)) {
      if (!/\.ya?ml$/.test(file)) continue;
      expect(readFileSync(join(root, file), "utf8"), file).not.toContain(
        "PAPERPILOT_ACCOUNT_SCREENS",
      );
    }
  });

  it("fail a flag-off build that produced one of them", async () => {
    const { assertNoAccountRoutes } = await import("../../scripts/account-guard");
    const dir = mkdtempSync(join(tmpdir(), "account-guard-"));
    expect(() => assertNoAccountRoutes(dir, undefined)).not.toThrow();
    mkdirSync(join(dir, "my"));
    expect(() => assertNoAccountRoutes(dir, undefined)).toThrow(/: my$/);
    expect(() => assertNoAccountRoutes(dir, "true")).toThrow();
    expect(() => assertNoAccountRoutes(dir, "1")).not.toThrow();
    rmSync(dir, { recursive: true });
  });

  // tests.yml builds the site (flag off) before the tests run.
  it.skipIf(!existsSync(OUT))("are not in the build output", () => {
    for (const route of ROUTES) expect(existsSync(join(OUT, route)), route).toBe(false);
    const built = files(OUT).filter((f) => /\.(html|js|txt|xml|css)$/.test(f));
    expect(built).toContain("index.html");
    for (const file of built) {
      const body = readFileSync(join(OUT, file), "utf8");
      // Strings only the account screens carry: their storage key, their
      // headings and the fake account number.
      for (const marker of ["pp-account-", "自分の家系図", "7K3M-92QD", "data-account-screens"]) {
        expect(body.includes(marker), `${file} contains ${marker}`).toBe(false);
      }
      expect(body, file).not.toMatch(/href="\/(login|welcome|my|account)\//);
    }
  });
});
