/**
 * Postbuild check, run by strip-nojs.ts (#1196): the account screens run on sample data and must not
 * reach the published site. A build without the flag that still produced one
 * of their routes fails here, outside the tests too.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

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
