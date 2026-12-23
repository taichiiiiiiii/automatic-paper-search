/**
 * Build-scoped completeness tracking for the lineage builders — TS port of
 * `paperpilot/scripts/_fetch_state.py`.
 *
 * The builders' failure mode this exists to remove: an upstream outage was
 * indistinguishable from "there is genuinely nothing there", so a
 * transient S2/OpenAlex failure could publish an empty or degenerate
 * `lineage.json` over a good one, and the loss survived the outage.
 *
 * Two surfaces, deliberately treated differently:
 *
 * - **Subject resolution** — resolving what the artifact is *about* (the
 *   conference's Oral focus papers, a theme's discovered seeds, a deep
 *   build's single seed). An incomplete subject set means the artifact
 *   would misrepresent its own subject, so this is a hard gate: the build
 *   refuses to replace the published file and exits non-zero.
 * - **Graph expansion** — the references/citations traversal outward from
 *   the resolved subjects. A 300-node graph missing one node's parents is
 *   still worth publishing, so expansion failures are counted and
 *   recorded rather than fatal. They become fatal only when the result is
 *   both known-incomplete and worse than what is already published.
 *
 * State is threaded explicitly through call arguments (a `BuildCompleteness`
 * instance passed around), mirroring the Python original's dataclass. It
 * is deliberately NOT a module-level singleton: `--auto-expand` runs two
 * builds in one process, and tests call the builders repeatedly in the
 * same process, so implicit shared state would leak between runs.
 *
 * Safety contracts: LIN-01 (subject gate), LIN-02 (expansion/supplement
 * gate), LIN-03 (unreadable published artifact is not an absent one),
 * LIN-04 (`meta.completeness` is derived from the counters, never set
 * independently).
 */

import { readFileSync } from "node:fs";
import { titlesDisagreeStrongly } from "@paperpilot/core/abstract-sanity";

/** Base for "this answer is missing data because a request failed".
 *
 * Distinct from a definitive absence (the Work is deleted, the id does
 * not exist), which is a fact about the data and may be recorded as such.
 * Provider-specific transient errors should extend this so a caller can
 * catch the concept rather than each provider's own error class.
 */
export class IncompleteFetchError extends Error {}

/** Raised instead of publishing when a gate refuses the artifact.
 *
 * The builders' CLIs turn this into a non-zero exit with the message on
 * stderr. It must be thrown BEFORE the atomic replace, so the previously
 * published artifact is still in place when it propagates.
 */
export class IncompleteBuildError extends Error {}

/** Something is published at the path but its size cannot be read.
 *
 * Distinct from "nothing is published there", which is a fact and lets a
 * sparse first build through. This one means the gate cannot tell whether
 * it is about to shrink a good artifact.
 */
export class UnreadablePublishedArtifactError extends Error {}

/** Per-build tally. One instance per builder invocation. */
export class BuildCompleteness {
  /** Reasons subject resolution could not be completed. Non-empty means
   * the artifact must not be published at all. */
  readonly subjectFailures: string[];
  expansionsAttempted: number;
  expansionsFailed: number;
  /** Failures of an optional source that tops up an already-resolved
   * subject (the legacy S2 path's OpenAlex seed top-up). Like an
   * expansion failure they thin the artifact without misstating what it
   * is about, so they are recorded and gate only on shrinkage. */
  readonly supplementFailures: string[];
  /** #618: OpenAlex short ids a readable 200 batch page left out during
   * expansion. Never part of {@link asMeta} (the artifact's bytes do not
   * change); read only by {@link leftOutGateBlocks}. */
  readonly leftOutIds: Set<string> = new Set();

  constructor(init?: {
    subjectFailures?: readonly string[];
    expansionsAttempted?: number;
    expansionsFailed?: number;
    supplementFailures?: readonly string[];
  }) {
    this.subjectFailures = init?.subjectFailures ? [...init.subjectFailures] : [];
    this.expansionsAttempted = init?.expansionsAttempted ?? 0;
    this.expansionsFailed = init?.expansionsFailed ?? 0;
    this.supplementFailures = init?.supplementFailures ? [...init.supplementFailures] : [];
  }

  // ---- recording ----

  subjectFailed(reason: string): void {
    this.subjectFailures.push(reason);
  }

  expansionAttempted(): void {
    this.expansionsAttempted += 1;
  }

  /** `reason` is accepted for parity with the Python signature (unused
   * there too — the per-failure reason isn't tallied, only the count). */
  expansionFailed(_reason?: string | null): void {
    this.expansionsFailed += 1;
  }

  idsLeftOut(shortIds: readonly string[]): void {
    for (const id of shortIds) this.leftOutIds.add(id);
  }

  supplementFailed(reason: string): void {
    this.supplementFailures.push(reason);
  }

  // ---- querying ----

  get subjectComplete(): boolean {
    return this.subjectFailures.length === 0;
  }

  get expansionComplete(): boolean {
    return this.expansionsFailed === 0;
  }

  /** Nothing optional was lost: no expansion and no supplement failed. */
  get complete(): boolean {
    return this.expansionComplete && this.supplementFailures.length === 0;
  }

  lossSummary(): string {
    const parts: string[] = [];
    if (!this.expansionComplete) {
      parts.push(`${this.expansionsFailed} of ${this.expansionsAttempted} expansion(s) failed`);
    }
    if (this.supplementFailures.length > 0) {
      parts.push(`${this.supplementFailures.length} supplementary source request(s) failed`);
    }
    return parts.join(" and ");
  }

  /** The `meta.completeness` block written into the artifact.
   *
   * `complete` is derived here and never set independently, so it cannot
   * drift from the counters beside it. Note that nothing downstream
   * re-checks the relation after the artifact is written — the guarantee
   * is this method, not a validator. */
  asMeta(): {
    complete: boolean;
    expansions_attempted: number;
    expansions_failed: number;
    supplement_failures: string[];
  } {
    return {
      complete: this.complete,
      expansions_attempted: this.expansionsAttempted,
      expansions_failed: this.expansionsFailed,
      supplement_failures: [...this.supplementFailures],
    };
  }

  subjectGateMessage(): string {
    const head =
      `subject resolution incomplete: ${this.subjectFailures.length} ` +
      "request(s) failed for a reason that does not prove absence";
    const shown = this.subjectFailures.slice(0, 5);
    const more = this.subjectFailures.length - shown.length;
    const body = shown.join("\n  ");
    const tail = more > 0 ? `\n  ... and ${more} more` : "";
    return `${head}:\n  ${body}${tail}`;
  }
}

/** `[nodes, edges]` of the artifact at `path`, read and checked once.
 *
 * Returns `null` only for the one case that is a genuine fact: nothing is
 * published there yet. A file that exists but cannot be parsed, or that
 * carries no `nodes` or `edges` array, throws
 * `UnreadablePublishedArtifactError` — collapsing that into the same
 * `null` would be this module's own bug in miniature, letting a
 * known-incomplete build overwrite an artifact precisely because the
 * artifact could not be inspected.
 */
function publishedGraph(path: string): [unknown[], unknown[]] | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (exc) {
    const err = exc as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      return null;
    }
    throw new UnreadablePublishedArtifactError(`${path} could not be read: ${String(exc)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (exc) {
    throw new UnreadablePublishedArtifactError(`${path} is not valid JSON: ${String(exc)}`);
  }
  const nodes =
    data !== null && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>).nodes
      : undefined;
  if (!Array.isArray(nodes)) {
    throw new UnreadablePublishedArtifactError(`${path} carries no nodes array`);
  }
  // Edges are counted too: an expansion failure that loses citations
  // without losing papers leaves the node count untouched, so a
  // node-only comparison let a 10-node/5-edge result replace a
  // 10-node/20-edge one while reporting no regression.
  const edges = (data as Record<string, unknown>).edges;
  if (!Array.isArray(edges)) {
    // Same rule as `nodes`, and the lineage contract requires both: an
    // absent key means this is not one of our artifacts, so the
    // comparison baseline would silently become zero and every edge
    // regression would read as "no regression".
    throw new UnreadablePublishedArtifactError(`${path} carries no edges array`);
  }
  return [nodes, edges];
}

/** `[node count, edge count]` of the artifact at `path`; see
 * `publishedGraph` for the error contract. */
export function publishedGraphSize(path: string): [number, number] | null {
  const graph = publishedGraph(path);
  if (graph === null) {
    return null;
  }
  const [nodes, edges] = graph;
  return [nodes.length, edges.length];
}

/** Ids of the `is_focus` nodes — the papers the artifact is about. */
export function focusIds(nodes: readonly unknown[]): Set<string> {
  const out = new Set<string>();
  for (const node of nodes) {
    if (
      node !== null &&
      typeof node === "object" &&
      (node as Record<string, unknown>).is_focus === true &&
      typeof (node as Record<string, unknown>).id === "string"
    ) {
      out.add((node as Record<string, unknown>).id as string);
    }
  }
  return out;
}

function nodeIds(nodes: readonly unknown[]): Set<string> {
  const out = new Set<string>();
  for (const n of nodes) {
    if (
      n !== null &&
      typeof n === "object" &&
      typeof (n as Record<string, unknown>).id === "string"
    ) {
      out.add((n as Record<string, unknown>).id as string);
    }
  }
  return out;
}

function edgeKeys(edges: readonly unknown[]): Set<string> {
  // Keyed by endpoints only: a re-classification may legitimately change
  // an edge's relation, which is not a lost edge. Python keys by the
  // tuple (src, dst); we join with a separator that cannot appear in a
  // valid paper id (both are checked to be strings beforehand) to get an
  // equivalent hashable key.
  const out = new Set<string>();
  for (const e of edges) {
    if (
      e !== null &&
      typeof e === "object" &&
      typeof (e as Record<string, unknown>).src === "string" &&
      typeof (e as Record<string, unknown>).dst === "string"
    ) {
      out.add(`${(e as Record<string, unknown>).src}\u0000${(e as Record<string, unknown>).dst}`);
    }
  }
  return out;
}

function setDifference<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): Set<T> {
  const out = new Set<T>();
  for (const x of a) {
    if (!b.has(x)) out.add(x);
  }
  return out;
}

function dropped(kind: string, missing: ReadonlySet<string>): string {
  const sorted = [...missing].map(String).sort();
  const shown = sorted.slice(0, 3).join(", ");
  const more = missing.size > 3 ? ", ..." : "";
  return `${missing.size} published ${kind} missing from the result (${shown}${more})`;
}

function normDoi(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw
    .trim()
    .toLowerCase()
    .replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//, "")
    .replace(/^doi:\s*/, "");
  return v.startsWith("10.") ? v : null;
}

function normArxiv(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw
    .trim()
    .toLowerCase()
    .replace(/^(?:https?:\/\/)?(?:export\.)?arxiv\.org\/(?:abs|pdf)\//, "")
    .replace(/^arxiv:/, "")
    .replace(/\.pdf$/, "")
    .replace(/v\d+$/, "");
  return v.length > 0 ? v : null;
}

/** Stable identity keys of a node: its DOI and arXiv id, from the
 * `doi` / `arxiv_id` fields and the `[kind, value]` `aliases` pairs.
 * Titles are deliberately not keys (absolute rule 17). */
function stableKeys(n: unknown): Set<string> {
  const out = new Set<string>();
  if (n === null || typeof n !== "object") return out;
  const r = n as Record<string, unknown>;
  const doi = normDoi(r.doi);
  if (doi) out.add(`doi:${doi}`);
  const ax = normArxiv(r.arxiv_id);
  if (ax) out.add(`arxiv:${ax}`);
  if (Array.isArray(r.aliases)) {
    for (const a of r.aliases) {
      if (!Array.isArray(a) || a.length < 2) continue;
      if (a[0] === "doi") {
        const d = normDoi(a[1]);
        if (d) out.add(`doi:${d}`);
      } else if (a[0] === "arxiv") {
        const x = normArxiv(a[1]);
        if (x) out.add(`arxiv:${x}`);
      }
    }
  }
  return out;
}

function nodeId(n: unknown): string | null {
  return n !== null &&
    typeof n === "object" &&
    typeof (n as Record<string, unknown>).id === "string"
    ? ((n as Record<string, unknown>).id as string)
    : null;
}

function nodeTitle(n: unknown): string {
  const t = n !== null && typeof n === "object" ? (n as Record<string, unknown>).title : undefined;
  return typeof t === "string" ? t : "";
}

export interface MergedIdMatches {
  /** `[published id, new id]` pairs sharing a DOI/arXiv id with
   * compatible titles — OpenAlex most likely merged the Work. */
  likelyMerges: [string, string][];
  /** `[published id, new id]` pairs sharing a DOI/arXiv id whose titles
   * disagree strongly (a conference→journal retitle, or a preprint
   * merged into a different paper) — reported, never assumed the same. */
  titleMismatches: [string, string][];
}

/** #504: for each `missing` published id, find a new node (under a
 * different id) that shares a DOI or arXiv id with it. Counting only —
 * the gate never remaps ids on this basis, so no title guard is needed
 * for safety; titles only split the report into likely merges and
 * suspicious id matches. Pairs are sorted by the published id. */
export function mergedIdMatches(
  publishedNodes: readonly unknown[],
  newNodes: readonly unknown[],
  missing: ReadonlySet<string>,
): MergedIdMatches {
  const byKey = new Map<string, unknown[]>();
  for (const n of newNodes) {
    const id = nodeId(n);
    if (id === null || missing.has(id)) continue;
    for (const k of stableKeys(n)) {
      const list = byKey.get(k);
      if (list) list.push(n);
      else byKey.set(k, [n]);
    }
  }
  const likelyMerges: [string, string][] = [];
  const titleMismatches: [string, string][] = [];
  const olds = publishedNodes
    .filter((n) => {
      const id = nodeId(n);
      return id !== null && missing.has(id);
    })
    .sort((a, b) => ((nodeId(a) as string) < (nodeId(b) as string) ? -1 : 1));
  const seen = new Set<string>();
  for (const old of olds) {
    const oldId = nodeId(old) as string;
    if (seen.has(oldId)) continue;
    seen.add(oldId);
    const candidates: unknown[] = [];
    for (const k of [...stableKeys(old)].sort()) {
      for (const c of byKey.get(k) ?? []) if (!candidates.includes(c)) candidates.push(c);
    }
    if (candidates.length === 0) continue;
    const agreeing = candidates.find((c) => !titlesDisagreeStrongly(nodeTitle(old), nodeTitle(c)));
    if (agreeing !== undefined) likelyMerges.push([oldId, nodeId(agreeing) as string]);
    else titleMismatches.push([oldId, nodeId(candidates[0]) as string]);
  }
  return { likelyMerges, titleMismatches };
}

function pairList(pairs: readonly [string, string][]): string {
  const shown = pairs
    .slice(0, 3)
    .map(([a, b]) => `${a} -> ${b}`)
    .join(", ");
  return `${shown}${pairs.length > 3 ? ", ..." : ""}`;
}

/** The #504 breakdown appended to a focus/node refusal; "" when no
 * missing node shares a stable id with a new one. */
function mergedIdBreakdown(
  publishedNodes: readonly unknown[],
  publishedEdges: readonly unknown[],
  newNodes: readonly unknown[],
  newEdges: readonly unknown[],
  missing: ReadonlySet<string>,
): string {
  const { likelyMerges, titleMismatches } = mergedIdMatches(publishedNodes, newNodes, missing);
  const parts: string[] = [];
  if (likelyMerges.length > 0) {
    parts.push(
      `${likelyMerges.length} of them share a DOI/arXiv id with a new node ` +
        `(likely an OpenAlex merge: ${pairList(likelyMerges)})`,
    );
    const rename = new Map(likelyMerges);
    const missingEdges = setDifference(edgeKeys(publishedEdges), edgeKeys(newEdges));
    const nextEdges = edgeKeys(newEdges);
    let reappear = 0;
    for (const key of missingEdges) {
      const [src, dst] = key.split("\u0000") as [string, string];
      const moved = `${rename.get(src) ?? src}\u0000${rename.get(dst) ?? dst}`;
      if (moved !== key && nextEdges.has(moved)) reappear += 1;
    }
    if (missingEdges.size > 0) {
      parts.push(
        `${reappear} of ${missingEdges.size} missing published edge(s) reappear ` +
          "when those ids are rewritten",
      );
    }
  }
  if (titleMismatches.length > 0) {
    parts.push(
      `${titleMismatches.length} share a DOI/arXiv id but the titles disagree ` +
        `(${pairList(titleMismatches)})`,
    );
  }
  return parts.length > 0 ? `; ${parts.join("; ")}` : "";
}

export interface ExpansionGateInput {
  newNodeCount: number;
  newEdgeCount: number;
  publishedPath: string;
  newNodes?: readonly unknown[] | null;
  newEdges?: readonly unknown[] | null;
  /** R2-76: a published node the build removes ON PURPOSE (a dataset /
   * benchmark paper, `theme/datasetPapers.ts`) — judged on the published
   * node itself, so the answer does not depend on what this (incomplete)
   * build fetched. Such nodes, their edges, and non-focus nodes whose
   * every published edge touches one are not counted as lost. */
  isIntentionalExclusion?: ((publishedNode: unknown) => boolean) | null;
}

/** R2-76: published ids / edge keys a build drops on purpose (see
 * {@link ExpansionGateInput.isIntentionalExclusion}). */
export function intentionalLosses(
  publishedNodes: readonly unknown[],
  publishedEdges: readonly unknown[],
  isIntentionalExclusion: (publishedNode: unknown) => boolean,
): { nodes: Set<string>; orphaned: Set<string>; edges: Set<string> } {
  const excluded = new Set<string>();
  for (const n of publishedNodes) {
    const id = nodeId(n);
    if (id !== null && !focusIds([n]).has(id) && isIntentionalExclusion(n)) excluded.add(id);
  }
  const edges = new Set<string>();
  const survivingDegree = new Map<string, number>();
  for (const key of edgeKeys(publishedEdges)) {
    const [src, dst] = key.split("\u0000") as [string, string];
    if (excluded.has(src) || excluded.has(dst)) {
      edges.add(key);
      continue;
    }
    survivingDegree.set(src, (survivingDegree.get(src) ?? 0) + 1);
    survivingDegree.set(dst, (survivingDegree.get(dst) ?? 0) + 1);
  }
  const orphaned = new Set<string>();
  if (excluded.size > 0) {
    const focus = focusIds(publishedNodes);
    for (const id of nodeIds(publishedNodes)) {
      if (!excluded.has(id) && !focus.has(id) && !survivingDegree.has(id)) orphaned.add(id);
    }
  }
  return { nodes: excluded, orphaned, edges };
}

/** Return a reason to refuse publication, or `null` to allow it.
 *
 * Only fires when an expansion or a supplementary source actually
 * failed. A build whose every expansion succeeded publishes whatever it
 * produced, including a genuinely smaller graph — that is real data, not
 * an outage.
 */
export function expansionGateBlocks(
  completeness: BuildCompleteness,
  {
    newNodeCount,
    newEdgeCount,
    publishedPath,
    newNodes,
    newEdges,
    isIntentionalExclusion,
  }: ExpansionGateInput,
): string | null {
  if (completeness.complete) {
    return null;
  }
  const lost = completeness.lossSummary();
  let graph: [unknown[], unknown[]] | null;
  try {
    graph = publishedGraph(publishedPath);
  } catch (exc) {
    if (exc instanceof UnreadablePublishedArtifactError) {
      return (
        `${lost} and the published artifact cannot be inspected to tell ` +
        `whether this would shrink it (${exc.message}). Refusing to ` +
        "publish a known-incomplete build over something unreadable; " +
        "re-run when the upstream recovers, or pass --allow-incomplete."
      );
    }
    throw exc;
  }
  if (graph === null) {
    // Nothing published yet: there is nothing to regress, so a sparse
    // first build is better than none.
    return null;
  }
  // R2-76: what the build removes on purpose is not an upstream loss.
  const intended = isIntentionalExclusion
    ? intentionalLosses(graph[0], graph[1], isIntentionalExclusion)
    : null;
  const intendedNodes = new Set([...(intended?.nodes ?? []), ...(intended?.orphaned ?? [])]);
  const intendedNote =
    intendedNodes.size > 0
      ? ` (not counted: ${intended!.nodes.size} dataset/benchmark paper(s) excluded on purpose, ` +
        `${intended!.orphaned.size} node(s) linked only to them)`
      : "";
  const [prevNodes, prevEdges] = [
    graph[0].length - intendedNodes.size,
    graph[1].length - (intended?.edges.size ?? 0),
  ];
  if (newNodes != null && newEdges != null) {
    // Totals alone let a known-incomplete build trade content for
    // content: one surviving seed can expand into as many nodes as five
    // did, a same-size focus swap reads as "no regression", and a branch
    // lost to a failed expansion can be offset by growth elsewhere.
    // Everything already published must survive.
    const checks: [string, Set<string>][] = [
      ["focus paper(s)", setDifference(focusIds(graph[0]), focusIds(newNodes))],
      [
        "node(s)",
        setDifference(setDifference(nodeIds(graph[0]), intendedNodes), nodeIds(newNodes)),
      ],
      [
        "edge(s)",
        setDifference(
          setDifference(edgeKeys(graph[1]), intended?.edges ?? new Set()),
          edgeKeys(newEdges),
        ),
      ],
    ];
    for (const [kind, missing] of checks) {
      if (missing.size > 0) {
        // #504: name the missing papers that only changed id (counted,
        // never remapped — the refusal itself is unchanged).
        const merged =
          kind === "edge(s)"
            ? ""
            : mergedIdBreakdown(graph[0], graph[1], newNodes, newEdges, missing);
        return (
          `${lost} and ${dropped(kind, missing)}${merged}${intendedNote}. Refusing to replace ` +
          "published content on a known-incomplete fetch; re-run when the " +
          "upstream recovers, or pass --allow-incomplete."
        );
      }
    }
  }
  if (newNodeCount < prevNodes || newEdgeCount < prevEdges) {
    return (
      `${lost} and the result has ${newNodeCount} node(s)/${newEdgeCount} ` +
      `edge(s) against the published ${prevNodes}/${prevEdges}${intendedNote}. Refusing ` +
      "to replace a larger artifact with a smaller one produced by a " +
      "known-incomplete fetch; re-run when the upstream recovers, or pass " +
      "--allow-incomplete."
    );
  }
  return null;
}

/** #618/#914: every {@link leftOutGateBlocks} refusal starts with this, so
 * regen-themes.yml can tell it from the other exit-4 refusals in the
 * `--result-json` message (and raise it as an `::error::`). */
export const LEFT_OUT_REFUSAL_PREFIX = "OpenAlex's batch answer left out";

/** #618: published content that is gone because OpenAlex's batch answer
 * left the work out. `filter=openalex:W1|W2…` answers 200 without the works
 * its list view omits (merged ids, expansion works, pulled works since
 * 2026-11-19), and that is not a failed expansion, so
 * {@link expansionGateBlocks} never looks — a published node could vanish
 * on a "complete" build. Returns a refusal when a published node
 * `openalex:<left-out id>` (or a published edge touching one) is missing
 * from the new build; `null` otherwise, and always `null` when nothing was
 * left out or nothing is published yet. A missing node that shares a
 * DOI/arXiv id with a new node under another id (a likely merge, #504) and
 * R2-76's intentional exclusions are not counted. */
export function leftOutGateBlocks(
  completeness: Pick<BuildCompleteness, "leftOutIds">,
  {
    publishedPath,
    newNodes,
    newEdges,
    isIntentionalExclusion,
  }: Pick<ExpansionGateInput, "publishedPath" | "isIntentionalExclusion"> & {
    newNodes: readonly unknown[];
    newEdges: readonly unknown[];
  },
): string | null {
  if (completeness.leftOutIds.size === 0) return null;
  let graph: [unknown[], unknown[]] | null;
  try {
    graph = publishedGraph(publishedPath);
  } catch (exc) {
    // The publish guard owns an unreadable published artifact.
    if (exc instanceof UnreadablePublishedArtifactError) return null;
    throw exc;
  }
  if (graph === null) return null;
  const [pubNodes, pubEdges] = graph;
  const leftOut = new Set<string>();
  for (const id of nodeIds(pubNodes)) {
    if (id.startsWith("openalex:") && completeness.leftOutIds.has(id.slice("openalex:".length))) {
      leftOut.add(id);
    }
  }
  if (leftOut.size === 0) return null;
  const intended = isIntentionalExclusion
    ? intentionalLosses(pubNodes, pubEdges, isIntentionalExclusion)
    : null;
  const intendedNodes = new Set([...(intended?.nodes ?? []), ...(intended?.orphaned ?? [])]);
  const newIds = nodeIds(newNodes);
  const goneNodes = new Set([...leftOut].filter((id) => !newIds.has(id) && !intendedNodes.has(id)));
  const merged = new Set(
    mergedIdMatches(pubNodes, newNodes, goneNodes).likelyMerges.map(([o]) => o),
  );
  for (const id of merged) goneNodes.delete(id);
  // An edge touching a left-out published node that the new build lacks
  // (the node itself may have survived through another path).
  const newEdgeKeys = edgeKeys(newEdges);
  const goneEdges = new Set<string>();
  for (const key of edgeKeys(pubEdges)) {
    if (intended?.edges.has(key) || newEdgeKeys.has(key)) continue;
    const ends = key.split("\u0000") as [string, string];
    if (ends.some((id) => leftOut.has(id) && !merged.has(id) && !intendedNodes.has(id))) {
      goneEdges.add(key);
    }
  }
  if (goneNodes.size === 0 && goneEdges.size === 0) return null;
  const parts: string[] = [];
  if (goneNodes.size > 0) parts.push(dropped("node(s)", goneNodes));
  if (goneEdges.size > 0) {
    parts.push(dropped("edge(s)", new Set([...goneEdges].map((k) => k.replace("\u0000", " -> ")))));
  }
  // #914: name what a human has to look at (the regen-themes summary shows
  // this message). Titles are only shown, never matched (absolute rule 17).
  const review = pubNodes
    .filter((n) => {
      const id = nodeId(n);
      return id !== null && goneNodes.has(id);
    })
    .map((n) => `${nodeId(n)} "${nodeTitle(n).replace(/\s+/g, " ").slice(0, 80)}"`)
    .sort()
    .slice(0, 3);
  return (
    `${LEFT_OUT_REFUSAL_PREFIX} ${completeness.leftOutIds.size} requested id(s) ` +
    `(merged, expansion or pulled works its list view omits) and ${parts.join(" and ")}. ` +
    "Refusing to drop published content without a recorded failure (#618); check those " +
    "works, or pass --allow-left-out" +
    (review.length > 0
      ? ` (to review: ${review.join(", ")}${goneNodes.size > 3 ? ", ..." : ""}).`
      : ".")
  );
}

/** #916: the theme build's two exit-4 gates in order. `allowIncomplete`
 * (CLI `--allow-incomplete`, manual local use) skips both;
 * `allowLeftOut` (CLI `--allow-left-out`, regen-themes' `allow_left_out`
 * input after a human checked a #618 refusal) skips ONLY
 * {@link leftOutGateBlocks}, so a published node/edge lost to a fresh
 * failed expansion in that same rerun is still refused. */
export function themeIncompleteGateBlocks(
  completeness: BuildCompleteness,
  input: ExpansionGateInput & { newNodes: readonly unknown[]; newEdges: readonly unknown[] },
  {
    allowIncomplete = false,
    allowLeftOut = false,
  }: { allowIncomplete?: boolean; allowLeftOut?: boolean } = {},
): string | null {
  if (allowIncomplete) return null;
  const blocked = expansionGateBlocks(completeness, input);
  if (blocked) return blocked;
  // #618: a published node OpenAlex's batch answer left out is gone
  // without a failed expansion, so the gate above never looked.
  if (allowLeftOut) return null;
  return leftOutGateBlocks(completeness, input);
}
