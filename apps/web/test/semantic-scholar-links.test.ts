import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// #1174: the API licence asks for links to www.semanticscholar.org to carry
// utm_source=api. One module builds them; a literal URL anywhere else would
// ship without the parameter.
const ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("Semantic Scholar links", () => {
  it("are built only by lib/semantic-scholar.ts", () => {
    const offenders = ["app", "components", "lib"]
      .flatMap((dir) =>
        readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" }).map((f) =>
          join(ROOT, dir, f),
        ),
      )
      .filter((f) => /\.tsx?$/.test(f))
      .filter((f) => readFileSync(f, "utf8").includes("www.semanticscholar.org"))
      .map((f) => relative(ROOT, f));
    expect(offenders).toEqual(["lib/semantic-scholar.ts"]);
  });
});
