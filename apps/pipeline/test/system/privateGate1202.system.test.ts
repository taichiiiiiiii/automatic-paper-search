/**
 * #1202 (design 58 §8.1): the gate's checks that are real CLIs, in the public
 * and the private form on the same lineage (the in-process checks:
 * test/release/gate/gateBeside1202.test.ts). The sandbox has no data tests, so
 * G8 selects nothing here; the image smoke runs all of them in both forms.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getRepoRoot } from "@paperpilot/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type GateVerdict, runGate } from "../../src/release/gate/gate.js";
import type { Command } from "../../src/release/promoteHooks.js";
import { nodeTsxSpawn, refreshWithoutInstall, type SpawnRecord } from "./support/promoteHarness.js";
import { createSandbox, type Sandbox } from "./support/sandbox.js";

const THEMES = "data/published/themes";
const BASE_THEME = "chain-of-thought-prompting";
const AUDITED = "flash-attention";
const NEW = "private-gate-new-theme";
const realJson = (rel: string) => JSON.parse(readFileSync(join(getRepoRoot(), rel), "utf-8"));
/** T's as_of is the real quality table's (it moves with every publish, #1094). */
const T0: string = realJson("data/published/lineage-quality-v1.json").as_of;
const after = (s: number) =>
  new Date(Date.parse(T0) + s * 1_000).toISOString().replace(/\.\d{3}Z$/, "Z");
/** A paper of the build's denylist (theme/seedFilters.ts). */
const DENIED: string = realJson("data/config/lineage_denylist.json").paper_ids[0];

interface Edge {
  src: string;
  dst: string;
  relation: string;
}
interface Doc {
  root: string;
  nodes: Array<Record<string, unknown> & { id: string }>;
  edges: Edge[];
  meta: Record<string, unknown>;
}
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface Trap {
  name: string;
  gate: string;
  /** The CLI that says it; null = the gate itself. */
  cli: string | null;
  says: RegExp;
  plant: (d: Doc) => void;
}
const TRAPS: Trap[] = [
  {
    name: "focus papers of another topic",
    gate: "G6",
    cli: "auditThemeSeedsCli.ts",
    says: /private-gate-new-theme/,
    plant: (d) => {
      d.meta.canonical_seeds = [];
      for (const n of d.nodes)
        if (n.is_focus === true)
          Object.assign(n, {
            title: `Soil moisture of peat bogs ${n.id}`,
            short_abstract: "",
            tldr: "",
          });
    },
  },
  {
    name: "made after its own event time",
    gate: "G7",
    cli: null,
    says: /timestamp_not_future/,
    plant: (d) => {
      d.meta.generated_at = after(3_600);
    },
  },
];

describe("#1202: the real audits catch the same lineages in both forms", () => {
  let sb: Sandbox;
  let tip: string;
  let n = 0;

  beforeAll(() => {
    sb = createSandbox({
      copyData: [
        `${THEMES}/${BASE_THEME}`,
        `${THEMES}/${AUDITED}`,
        "data/published/identity-aliases-v1.json",
      ],
      files: { "data/published/conferences.json": [] },
    });
    const fx = "data/config/lineage-audit-fixtures-v1.json";
    const doc = JSON.parse(readFileSync(sb.path(fx), "utf-8"));
    doc.collections = doc.collections.filter(
      (c: { collection_id: string }) =>
        !c.collection_id.startsWith("theme:") || c.collection_id === `theme:${AUDITED}`,
    );
    writeFileSync(sb.path(fx), `${JSON.stringify(doc, null, 2)}\n`);
    const log: SpawnRecord[] = [];
    const spawn = nodeTsxSpawn(log);
    for (const cmd of [
      ...refreshWithoutInstall("themes", sb.root, T0),
      ["pnpm", "exec", "tsx", "apps/pipeline/src/release/derived/searchIndexCli.ts"],
    ])
      if (spawn(cmd, { cwd: sb.root }).exitCode !== 0)
        throw new Error(`${cmd.join(" ")}: ${log.at(-1)?.output}`);
    sb.git("add", "-A");
    sb.git("commit", "-q", "-m", "T");
    tip = sb.git("rev-parse", "HEAD");
  });
  afterAll(() => sb?.cleanup());

  const gate = async (
    form: "public" | "private",
    plant: (d: Doc) => void,
  ): Promise<{ v: GateVerdict; log: SpawnRecord[] }> => {
    const candidate = sb.path("..", `candidate-${n++}`);
    const d = sb.readJson<Doc>(THEMES, BASE_THEME, "lineage.json");
    d.meta.slug = NEW;
    plant(d);
    const to = join(candidate, THEMES, NEW, "lineage.json");
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, JSON.stringify(d));
    const log: SpawnRecord[] = [];
    const real = nodeTsxSpawn(log);
    // no-skip-gate reads G8's reports; G8 has no file here
    const spawn = (argv: Command, o: { cwd: string }) =>
      argv.includes("no-skip-gate") ? { exitCode: 0 } : real(argv, o);
    const v = await runGate({
      repo: sb.root,
      tip,
      base: tip,
      candidateDir: candidate,
      allowedPaths: [`${THEMES}/${NEW}`],
      eventTime: after(1),
      spawn,
      refreshCommands: (tree, asOf) => refreshWithoutInstall("themes", tree, asOf),
      workDir: sb.path(".."),
      log: () => {},
      execRoot: (tree) => tree,
      ...(form === "private" ? { besideSpawn: async (a, o) => spawn(a, o) } : {}),
    });
    rmSync(candidate, { recursive: true, force: true });
    return { v, log };
  };

  it("control: the same lineage without a fault passes in both, with the same bytes", async () => {
    const pub = await gate("public", () => {});
    const priv = await gate("private", () => {});
    expect(pub.v.failures).toEqual([]);
    expect(pub.v.verdict).toBe("pass");
    expect(priv.v).toEqual(pub.v);
  });

  it("a denylist paper: no gate looks for it in a theme, in either form", async () => {
    // The denylist is applied while A builds (seeds, references, classics), by the
    // same code for both. Row 6's audit leaves theme lineages out of its targets.
    const plant = (d: Doc) => {
      const old = d.nodes.find((n) => n.is_focus === true && n.id !== d.root)!.id;
      const swapped = JSON.stringify(d).replaceAll(JSON.stringify(old), JSON.stringify(DENIED));
      Object.assign(d, JSON.parse(swapped));
      d.nodes.sort((a, b) => cmp(a.id, b.id));
      d.edges.sort((a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst) || cmp(a.relation, b.relation));
    };
    const pub = await gate("public", plant);
    const priv = await gate("private", plant);
    expect(pub.v.verdict).toBe("pass");
    expect(priv.v).toEqual(pub.v);
  });

  it.each(TRAPS)("$name: $gate in both", async ({ gate: id, cli, says, plant }) => {
    const pub = await gate("public", plant);
    const priv = await gate("private", plant);
    expect(pub.v.failures[0]?.gate, JSON.stringify(pub.v.failures)).toBe(id);
    expect(priv.v).toEqual(pub.v);
    for (const { v, log } of [pub, priv]) {
      const said =
        cli === null
          ? v.failures.map((f) => f.detail).join("\n")
          : log.find((r) => r.exitCode !== 0 && r.argv.join(" ").includes(cli))?.output;
      expect(said).toMatch(says);
    }
  });
});
