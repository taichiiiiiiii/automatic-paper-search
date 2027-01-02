/**
 * Postbuild step (#1196): the account screens run on sample data and must not
 * reach the published site. A build without the flag that still produced one
 * of their routes fails here, outside the tests too.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ACCOUNT_ROUTES = ["login", "welcome", "my", "account"];

export function assertNoAccountRoutes(outDir: string, flag: string | undefined): void {
  if (flag === "1") return;
  const found = ACCOUNT_ROUTES.filter(
    (route) => existsSync(join(outDir, route)) || existsSync(join(outDir, `${route}.html`)),
  );
  if (found.length > 0) {
    throw new Error(
      `account routes in ${outDir} without PAPERPILOT_ACCOUNT_SCREENS=1: ${found.join(", ")}`,
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "out");
  assertNoAccountRoutes(outDir, process.env.PAPERPILOT_ACCOUNT_SCREENS);
}
