/**
 * #1049 CLI contract: dry run by default, deletion only with --delete, the
 * cap, stop-on-failure, a second read before the first deletion, output that
 * is names and digests only, and exit codes.
 */
import { describe, expect, it } from "vitest";
import { main, type PruneIo } from "../../src/containerImages/pruneCli.js";
import { type Calls, type Measured, measured, sourcesOf } from "./helpers.js";
import { standard, tagAt } from "./world.js";

function run(
  argv: string[],
  m: Measured,
  over: Partial<PruneIo> = {},
): Promise<{ code: number; out: string; err: string; deleted: string[]; calls: Calls }> {
  const deleted: string[] = [];
  const calls: Calls = { names: [] };
  const io: PruneIo = {
    ...sourcesOf(m, {}, calls),
    deleteTag: async (t) => {
      deleted.push(t);
    },
    ...over,
  };
  let out = "";
  let err = "";
  return main(
    argv,
    {
      out: (s) => {
        out += s;
      },
      err: (s) => {
        err += s;
      },
    },
    io,
  ).then((code) => ({ code, out, err, deleted, calls }));
}

const SMALL = ["--keep-tags", "3", "--keep-versions", "5"];

describe("prune-images CLI", () => {
  it("is a dry run by default: lists, never deletes (guard: --delete flag)", async () => {
    const r = await run([], measured());
    expect(r.code).toBe(0);
    expect(r.deleted).toEqual([]);
    expect(r.out).toContain("WOULD DELETE 5");
    expect(r.out).toContain("dry run: nothing was deleted");
    expect(r.out).toContain("  delete wrangler-mxyuhvn4 sha256:");
    expect(r.out).toContain("  keep   wrangler-my5x2sfn sha256:");
  });

  it("with --delete removes exactly the planned tags, oldest first, within the cap", async () => {
    const r = await run(["--delete", "--max-delete", "2", ...SMALL], standard());
    expect(r.code).toBe(0);
    expect(r.deleted).toEqual([tagAt(0), tagAt(1)]);
    expect(r.out).toContain("DELETE 2");
    expect(r.out).toContain("DEFERRED (over the per-run cap) 5");
  });

  it("a prefix of --delete works like argparse; --delete=false is a usage error", async () => {
    expect((await run(["--dele", ...SMALL, "--max-delete", "1"], standard())).deleted).toEqual([
      tagAt(0),
    ]);
    expect((await run(["--delete=false"], standard())).code).toBe(2);
  });

  it("exits 2 on unknown flags, positionals, below-floor and above-ceiling values, deleting nothing", async () => {
    for (const argv of [
      ["--nope"],
      ["extra"],
      ["--delete", "--keep-tags", "2"],
      ["--delete", "--keep-versions", "4"],
      ["--delete", "--max-delete", "21"],
      ["--delete", "--max-delete", "0"],
      ["--delete", "--max-delete", "x"],
    ]) {
      const r = await run(argv, standard());
      expect(r.code).toBe(2);
      expect(r.deleted).toEqual([]);
      expect(r.calls.names).toEqual([]);
    }
  });

  it("refused plan: exit 1, nothing deleted, even with --delete (guard: fail closed)", async () => {
    const m = standard({ instances: ["inactive", "running"] });
    const r = await run(["--delete", ...SMALL], m);
    expect(r.code).toBe(1);
    expect(r.deleted).toEqual([]);
    expect(r.out).toContain("refused: an instance is running");
    expect(r.out).toContain("nothing will be deleted");
  });

  it("an unreadable source with --delete: exit 1, nothing deleted", async () => {
    const r = await run(["--delete", ...SMALL], standard(), {
      listVersions: () => Promise.reject(new Error("net")),
    });
    expect(r.code).toBe(1);
    expect(r.deleted).toEqual([]);
  });

  it("reads again before the first deletion and refuses if the decision changed (guard: re-read)", async () => {
    const m = standard();
    let reads = 0;
    const r = await run(["--delete", ...SMALL], m, {
      listInstances: async () => {
        reads++;
        // The second read finds a running instance (a deploy or a run started meanwhile).
        return reads === 1 ? m.instances : [{ name: "shadow-0", state: "running" }];
      },
    });
    expect(r.code).toBe(1);
    expect(r.deleted).toEqual([]);
    expect(r.out).toContain("an instance is running");
  });

  it("refuses when the second read changes the list but stays valid (guard: same decision)", async () => {
    const m = standard();
    let reads = 0;
    const r = await run(["--delete", ...SMALL], m, {
      listImages: async () => {
        reads++;
        if (reads === 1) return m.images;
        const copy = JSON.parse(JSON.stringify(m.images)) as Measured["images"];
        (copy[0] as { tags: string[] }).tags.pop();
        return copy;
      },
    });
    expect(r.code).toBe(1);
    expect(r.deleted).toEqual([]);
    expect(r.out).toContain("the state changed while planning");
  });

  it("stops at the first failed deletion and reports it (guard: stop on failure)", async () => {
    const r = await run(["--delete", "--max-delete", "5", ...SMALL], standard(), {
      deleteTag: async (t) => {
        if (t === tagAt(1)) throw new Error("registry says 500 SECRET-RAW");
      },
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain(`deleted ${tagAt(0)} `);
    expect(r.out).toContain(`failed ${tagAt(1)} `);
    expect(r.out).not.toContain(`deleted ${tagAt(2)}`);
    expect(r.out).not.toContain("SECRET-RAW");
  });

  it("reports an ALERT and exit 1 if a kept tag is gone afterwards", async () => {
    const m = standard();
    const kept = tagAt(9);
    const r = await run(["--delete", ...SMALL], m, {
      deleteTag: async (t) => {
        const tags = (m.images[0] as { tags: string[] }).tags;
        m.images = [
          {
            name: (m.images[0] as { name: string }).name,
            tags: tags.filter((x) => x !== t && x !== kept),
          },
        ];
      },
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain(`ALERT: kept tag(s) missing after the run: ${kept}`);
  });

  it("with nothing to delete it says so and does not read twice or delete", async () => {
    const r = await run(["--delete", "--keep-tags", "12", "--keep-versions", "10"], standard());
    expect(r.code).toBe(0);
    expect(r.out).toContain("nothing to delete");
    expect(r.deleted).toEqual([]);
  });

  it("prints names and digests only: every line is one of the known shapes, raw payload extras never appear", async () => {
    const m = measured();
    (m.images[0] as Record<string, unknown>).secret = "SECRET-IMAGES";
    (m.apps[0] as Record<string, unknown>).token = "SECRET-APPS";
    m.versions = m.versions.map((v) => ({ ...v, author_email: "SECRET-MAIL" }));
    const r = await run(["--delete"], m);
    expect(r.code).toBe(0);
    for (const bad of ["SECRET-IMAGES", "SECRET-APPS", "SECRET-MAIL", "@", "/Users", "Basic "]) {
      expect(r.out).not.toContain(bad);
      expect(r.err).not.toContain(bad);
    }
    const shapes = [
      /^repository paperpilot-pipeline-pipelinecontainer-base$/,
      /^live versions: [\d, ]+; rollback versions: [\d, ]+$/,
      /^(KEEP|DELETE|WOULD DELETE|DEFERRED \(over the per-run cap\)) \d+$/,
      /^ {2}(keep|delete|later) {1,3}wrangler-[0-9a-z]+ sha256:[0-9a-f]{64}( \([a-z0-9 ;]+\))?$/,
      /^deleted wrangler-[0-9a-z]+ sha256:[0-9a-f]{64}$/,
      /^deleted \d+; \d+ tag\(s\) remain$/,
    ];
    for (const line of r.out.split("\n").filter((l) => l !== "")) {
      expect(
        shapes.some((re) => re.test(line)),
        line,
      ).toBe(true);
    }
  });
});
