// #876 (stage 3 PR8a): the ONE rollback revert plan shared by the pipeline
// (`planRevert`) and the Publisher DO (`planRollbackRevert`). Invariants over
// generated inputs plus the cases the two pre-#876 copies disagreed on.

import { describe, expect, it } from "vitest";
import {
  planRollbackRevert,
  REVERT_REFUSAL,
  type RevertPlanInput,
  type RevertVersionFiles,
  revertOutcome,
} from "../../src/rollback-plan/index.js";
import { SERVED_REPO_PREFIX } from "../../src/served-paths/index.js";

// Built from the prefix constant: a literal of the published directory would
// make the data-only test selection (dataOnly.ts) pick this pure test up.
const p = (slug: string, file = "lineage.json") => `${SERVED_REPO_PREFIX}themes/${slug}/${file}`;
const AUDITED = ["flash-attention"];

const bad = (
  parent: Record<string, string>,
  files: Record<string, string>,
  kind: RevertVersionFiles["kind"] = "publish",
): RevertVersionFiles => ({ version_id: "vb", kind, parent_files: parent, files });

describe("planRollbackRevert: the cases the two pre-#876 copies disagreed on", () => {
  it("a path the bad version ADDED that a human PR removed is not a refusal: the retry ends unchanged", () => {
    // D-57-16's way out. The DO's pre-#876 plan refused it ("removed on
    // develop after the bad version"), so a held rollback could never finish.
    const plan = planRollbackRevert({
      target: { [p("a")]: "a1" },
      bad: [bad({ [p("a")]: "a1" }, { [p("a")]: "a1", [p("b")]: "b-bad" })],
      tip: { [p("a")]: "a1" },
      audited_slugs: AUDITED,
    });
    expect(plan.refuse).toEqual([]);
    expect(revertOutcome(plan)).toBe("unchanged");
  });

  it("a path Vp has that a human removed after the bad version is refused (no resurrection)", () => {
    // The pipeline's pre-#876 plan restored it.
    const plan = planRollbackRevert({
      target: { [p("c")]: "c1" },
      bad: [bad({ [p("c")]: "c1" }, { [p("c")]: "c2" }, "ingest")],
      tip: {},
      audited_slugs: AUDITED,
    });
    expect(plan.refuse).toEqual([{ path: p("c"), reason: REVERT_REFUSAL.removedOnDevelop }]);
    expect(revertOutcome(plan)).toBe("stuck");
  });

  it("an audited theme's re-audited lineage.json is refused; its side files restore", () => {
    const fa = "flash-attention";
    const plan = planRollbackRevert({
      target: { [p(fa)]: "1", [p(fa, "feed.xml")]: "f1" },
      bad: [
        bad(
          { [p(fa)]: "1", [p(fa, "feed.xml")]: "f1" },
          { [p(fa)]: "2", [p(fa, "feed.xml")]: "f2" },
        ),
      ],
      tip: { [p(fa)]: "3", [p(fa, "feed.xml")]: "f2" },
      audited_slugs: AUDITED,
    });
    expect(plan.refuse).toEqual([{ path: p(fa), reason: REVERT_REFUSAL.auditedChanged }]);
    expect(plan.restore).toEqual({ [p(fa, "feed.xml")]: "f1" });
    expect(revertOutcome(plan)).toBe("stuck");
  });

  it("#876 (4): a side file added later to an audited directory is held like any added file, never refused", () => {
    // The audit fixture binds lineage.json only (G4(a), #802): a later
    // `code-links.json` in an audited directory is an ordinary added file.
    const fa = "flash-attention";
    const plan = planRollbackRevert({
      target: { [p(fa)]: "1" },
      bad: [bad({ [p(fa)]: "1" }, { [p(fa)]: "1", [p(fa, "code-links.json")]: "c" })],
      tip: { [p(fa)]: "1", [p(fa, "code-links.json")]: "c" },
      audited_slugs: AUDITED,
    });
    expect(plan.refuse).toEqual([]);
    expect(plan.would_delete).toEqual([p(fa, "code-links.json")]);
    expect(plan.held_slugs).toEqual([fa]);
    expect(revertOutcome(plan)).toBe("held");
  });
});

/** A small deterministic generator (no Math.random: reproducible failures). */
function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x1_0000_0000;
  };
}

function randomInput(seed: number): RevertPlanInput {
  const r = rng(seed);
  const slugs = ["a", "b", "flash-attention"];
  const files = ["lineage.json", "feed.xml", "code-links.json"];
  const paths = slugs.flatMap((s) => files.map((f) => p(s, f)));
  paths.push(`${SERVED_REPO_PREFIX}themes/themes-manifest.json`);
  const pick = (): Record<string, string> => {
    const m: Record<string, string> = {};
    for (const path of paths) if (r() < 0.6) m[path] = String(Math.floor(r() * 3));
    return m;
  };
  const target = pick();
  const versions: RevertVersionFiles[] = [];
  let parent = target;
  const n = 1 + Math.floor(r() * 3);
  for (let i = 0; i < n; i += 1) {
    const next = pick();
    versions.push({
      version_id: `v${i}`,
      kind: r() < 0.5 ? "publish" : "ingest",
      parent_files: parent,
      files: next,
    });
    parent = next;
  }
  return { target, bad: versions, tip: pick(), audited_slugs: AUDITED };
}

describe("planRollbackRevert: invariants over 2,000 generated rollbacks", () => {
  it("never restores into a held theme, never restores a refused path, never deletes, restores only Vp bytes", () => {
    for (let seed = 1; seed <= 2000; seed += 1) {
      const input = randomInput(seed);
      const plan = planRollbackRevert(input);
      const held = new Set(plan.held_slugs);
      const refused = new Set(plan.refuse.map((x) => x.path));
      for (const [path, sha] of Object.entries(plan.restore)) {
        const slug = path.split("/")[3]!;
        expect(held.has(slug), `seed ${seed}`).toBe(false);
        expect(refused.has(path), `seed ${seed}`).toBe(false);
        expect(input.target[path], `seed ${seed}`).toBe(sha);
        expect(input.tip[path], `seed ${seed}`).not.toBe(sha);
        expect(path.endsWith("themes-manifest.json"), `seed ${seed}`).toBe(false);
      }
      for (const path of plan.would_delete) {
        expect(input.target[path], `seed ${seed}`).toBeUndefined();
        expect(input.tip[path], `seed ${seed}`).toBeDefined();
      }
      const outcome = revertOutcome(plan);
      if (plan.refuse.length > 0) expect(outcome).toBe("stuck");
      else if (plan.held_slugs.length > 0) expect(outcome).toBe("held");
      else expect(outcome).toBe(Object.keys(plan.restore).length === 0 ? "unchanged" : "revert");
      // Applying the plan to the tip (restore, keep held themes) leaves the
      // non-held, non-refused paths the bad versions changed equal to Vp.
      if (outcome === "revert" || outcome === "unchanged") {
        const after = { ...input.tip, ...plan.restore };
        const changed = new Set(
          input.bad.flatMap((v) =>
            [...new Set([...Object.keys(v.files), ...Object.keys(v.parent_files)])].filter(
              (k) => v.files[k] !== v.parent_files[k] && !k.endsWith("themes-manifest.json"),
            ),
          ),
        );
        for (const path of changed) {
          expect(after[path], `seed ${seed} ${path}`).toBe(input.target[path]);
        }
      }
    }
  });
});
