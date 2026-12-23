// #876 (stage 3 PR8a): the ONE rollback revert plan shared by the pipeline
// (`planRevert`) and the Publisher DO (`planRollbackRevert`). Invariants over
// generated inputs plus the cases the two pre-#876 copies disagreed on.

import { describe, expect, it } from "vitest";
import {
  planRollbackRevert,
  REVERT_REFUSAL,
  type RevertPlanInput,
  type RevertVersionFiles,
  revertDoneRequest,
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

describe("#877: a stuck plan keeps the themes it holds", () => {
  it("refused paths AND an added file: stuck, with held_slugs in the done body", () => {
    const plan = planRollbackRevert({
      target: { [p("c")]: "c1" },
      bad: [bad({ [p("c")]: "c1" }, { [p("c")]: "c2", [p("g")]: "g-bad" })],
      // a human removed c on develop; g (added by the bad version) is still served
      tip: { [p("g")]: "g-bad" },
      audited_slugs: AUDITED,
    });
    expect(plan.refuse).toEqual([{ path: p("c"), reason: REVERT_REFUSAL.removedOnDevelop }]);
    expect(plan.held_slugs).toEqual(["g"]);
    expect(revertOutcome(plan)).toBe("stuck");
    expect(revertDoneRequest(plan, "c".repeat(40))).toEqual({
      outcome: "stuck",
      refused: plan.refuse,
      held_slugs: ["g"],
    });
  });

  it("an audited lineage.json a bad version added is refused AND held", () => {
    const fa = "flash-attention";
    const plan = planRollbackRevert({
      target: {},
      bad: [bad({}, { [p(fa)]: "bad" })],
      tip: { [p(fa)]: "bad" },
      audited_slugs: AUDITED,
    });
    expect(plan.refuse).toEqual([{ path: p(fa), reason: REVERT_REFUSAL.auditedChanged }]);
    expect(plan.held_slugs).toEqual([fa]);
    expect(revertOutcome(plan)).toBe("stuck");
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

interface Generated {
  input: RevertPlanInput;
  /** Paths some bad version added (absent from its parent). */
  added: Set<string>;
}

/**
 * #877 (review): a chain Vp → v0 … vn, each version randomly bad or later
 * good; the tip is the LAST version's files plus a few random human edits
 * (modify / remove / add), as on develop after the bad versions; a third of
 * the rollbacks are one-theme (`slug`).
 */
function randomInput(seed: number): Generated {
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
  const badVersions: RevertVersionFiles[] = [];
  const laterGood: RevertVersionFiles[] = [];
  const added = new Set<string>();
  let parent = target;
  const n = 1 + Math.floor(r() * 4);
  for (let i = 0; i < n; i += 1) {
    // each version edits a few paths of its parent
    const next: Record<string, string> = { ...parent };
    for (const path of paths) {
      const x = r();
      if (x < 0.15) delete next[path];
      else if (x < 0.4) next[path] = String(Math.floor(r() * 4));
    }
    const v: RevertVersionFiles = {
      version_id: `v${i}`,
      kind: r() < 0.5 ? "publish" : "ingest",
      parent_files: parent,
      files: next,
    };
    // the first version is always bad (the rollback has something to revert)
    if (i === 0 || r() < 0.7) {
      badVersions.push(v);
      for (const path of Object.keys(next)) if (!Object.hasOwn(parent, path)) added.add(path);
    } else laterGood.push(v);
    parent = next;
  }
  const tip: Record<string, string> = { ...parent };
  for (const path of paths) {
    const x = r();
    if (x < 0.1) delete tip[path];
    else if (x < 0.2) tip[path] = `h${Math.floor(r() * 2)}`;
  }
  const slug = r() < 1 / 3 ? slugs[Math.floor(r() * slugs.length)]! : null;
  return {
    input: { target, bad: badVersions, later_good: laterGood, tip, slug, audited_slugs: AUDITED },
    added,
  };
}

const slugOf = (path: string) => path.split("/")[3]!;
const isAggregate = (path: string) => path.endsWith("themes-manifest.json");

describe("planRollbackRevert: invariants over 3,000 generated rollbacks", () => {
  it("never restores into a held theme, never restores a refused path, never deletes, restores only Vp bytes", () => {
    const seen = { stuckHeld: 0, slug: 0, conflicts: 0, held: 0, revert: 0, unchanged: 0 };
    for (let seed = 1; seed <= 3000; seed += 1) {
      const { input, added } = randomInput(seed);
      const plan = planRollbackRevert(input);
      const held = new Set(plan.held_slugs);
      const refused = new Set(plan.refuse.map((x) => x.path));
      for (const [path, sha] of Object.entries(plan.restore)) {
        expect(held.has(slugOf(path)), `seed ${seed}`).toBe(false);
        expect(refused.has(path), `seed ${seed}`).toBe(false);
        expect(input.target[path], `seed ${seed}`).toBe(sha);
        expect(input.tip[path], `seed ${seed}`).not.toBe(sha);
        expect(isAggregate(path), `seed ${seed}`).toBe(false);
      }
      for (const path of plan.would_delete) {
        expect(input.target[path], `seed ${seed}`).toBeUndefined();
        expect(input.tip[path], `seed ${seed}`).toBeDefined();
        expect(held.has(slugOf(path)), `seed ${seed}`).toBe(true);
      }
      // #877: every path a bad version ADDED (absent from Vp) that the tip
      // still serves holds its theme — whatever the outcome, stuck included —
      // so the job's `done` names it and the hold cannot be cleared blind.
      for (const path of added) {
        if (isAggregate(path) || input.target[path] !== undefined) continue;
        if (input.tip[path] === undefined) continue;
        if (input.slug && slugOf(path) !== input.slug) continue;
        expect(held.has(slugOf(path)), `seed ${seed} ${path}`).toBe(true);
      }
      // one-theme rollback: nothing outside the theme
      if (input.slug) {
        seen.slug += 1;
        const named = [
          ...Object.keys(plan.restore),
          ...plan.would_delete,
          ...plan.refuse.map((x) => x.path),
          ...plan.conflicts.map((x) => x.path),
        ];
        for (const path of named) expect(slugOf(path), `seed ${seed}`).toBe(input.slug);
        for (const s of [...plan.held_slugs, ...plan.requeue_slugs]) expect(s).toBe(input.slug);
      }
      // S1: a later good version's change is logged, and Vp's bytes still win
      for (const c of plan.conflicts) {
        seen.conflicts += 1;
        const goodIds = (input.later_good ?? [])
          .filter((v) => v.files[c.path] !== v.parent_files[c.path])
          .map((v) => v.version_id);
        expect(c.version_ids, `seed ${seed}`).toEqual(goodIds);
        if (Object.hasOwn(plan.restore, c.path)) {
          expect(plan.restore[c.path]).toBe(input.target[c.path]);
        }
      }
      const outcome = revertOutcome(plan);
      if (plan.refuse.length > 0) expect(outcome).toBe("stuck");
      else if (plan.held_slugs.length > 0) expect(outcome).toBe("held");
      else expect(outcome).toBe(Object.keys(plan.restore).length === 0 ? "unchanged" : "revert");
      const done = revertDoneRequest(plan, "c".repeat(40));
      if (outcome === "stuck") {
        // #877: a stuck plan keeps its held themes in the done body
        expect(done).toEqual({
          outcome: "stuck",
          refused: plan.refuse,
          held_slugs: plan.held_slugs,
        });
        if (plan.held_slugs.length > 0) seen.stuckHeld += 1;
      } else if (outcome === "held") {
        seen.held += 1;
        expect(done).toEqual({ outcome: "held", held_slugs: plan.held_slugs });
      } else if (outcome === "unchanged") {
        seen.unchanged += 1;
        expect(done).toEqual({ outcome: "unchanged", tip: "c".repeat(40) });
      } else {
        seen.revert += 1;
        expect(done).toBeNull();
      }
      // Applying the plan to the tip (restore, keep held themes) leaves the
      // non-held, non-refused paths the bad versions changed equal to Vp.
      if (outcome === "revert" || outcome === "unchanged") {
        const after = { ...input.tip, ...plan.restore };
        const changed = new Set(
          input.bad.flatMap((v) =>
            [...new Set([...Object.keys(v.files), ...Object.keys(v.parent_files)])].filter(
              (k) =>
                v.files[k] !== v.parent_files[k] &&
                !isAggregate(k) &&
                (!input.slug || slugOf(k) === input.slug),
            ),
          ),
        );
        for (const path of changed) {
          expect(after[path], `seed ${seed} ${path}`).toBe(input.target[path]);
        }
      }
    }
    // the generator reaches every case it is meant to check (not vacuous)
    for (const [k, count] of Object.entries(seen)) expect(count, k).toBeGreaterThan(20);
  });
});
