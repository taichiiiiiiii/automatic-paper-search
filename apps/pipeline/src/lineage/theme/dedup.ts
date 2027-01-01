/**
 * Title/year + DOI duplicate collapse and strong-alias node dedup — TS
 * port of `paperpilot/scripts/build_theme_lineage.py`'s
 * `_normalize_dedup_title`, `_normalize_dedup_doi`, `_dedup_by_title_year`,
 * `_remap_edge_endpoints`, `_dedup_nodes_by_strong_alias`.
 */

import { codepointCompare, PY_WORD_CLASS_SOURCE } from "@paperpilot/core";
import {
  authorNameText,
  authorSurnameKey,
  foldNameWords,
  parseAuthorName,
} from "@paperpilot/core/author-name";
import { makePaperId } from "@paperpilot/core/identity";
import {
  type AliasablePaper,
  CANONICAL_ALIAS_NAMESPACES,
  candidateRank,
  declaredAliasValues,
  type IdentityAliasIndex,
  lookupAlias,
} from "./identity.js";

// `[^\w\s]` with Python's Unicode `\w` semantics.
const TITLE_PUNCT_RE = new RegExp(`[^${PY_WORD_CLASS_SOURCE.slice(1, -1)}\\s]`, "gu");
const DOI_HOSTS: readonly string[] = ["doi.org", "www.doi.org", "dx.doi.org"];

/** Lowercase, strip punctuation, collapse whitespace — the primary
 * dedup key component. */
export function normalizeDedupTitle(title: string | null | undefined): string {
  if (!title) return "";
  const lowered = title.toLowerCase().replace(TITLE_PUNCT_RE, " ");
  return lowered.replace(/\s+/g, " ").trim();
}

export interface DedupDoiLike {
  externalIds?: Record<string, unknown> | null;
  doi?: unknown;
}

/** Secondary dedup key: the paper's DOI lowercased with the URL host
 * stripped (folds the `arxiv.`/`arXiv.` casing variance OpenAlex emits
 * and the doi.org URL-vs-bare-DOI variance). `null` when the paper
 * carries no DOI. */
export function normalizeDedupDoi(paper: DedupDoiLike): string | null {
  const external = paper.externalIds || {};
  const raw = external.DOI ?? external.doi ?? paper.doi;
  if (typeof raw !== "string" || !raw.trim()) return null;
  let doi = raw.trim().toLowerCase();
  for (const host of DOI_HOSTS) {
    const marker = `${host}/`;
    const idx = doi.indexOf(marker);
    if (idx !== -1) {
      doi = doi.slice(idx + marker.length);
      break;
    }
  }
  return doi || null;
}

/** Collapse same-title papers within this many years (preprint <->
 * published version). */
const DEDUP_YEAR_WINDOW = 2;

export interface DedupCiteLike {
  paperId?: unknown;
  id?: unknown;
  title?: unknown;
  year?: unknown;
  citationCount?: unknown;
  citation_count?: unknown;
  externalIds?: Record<string, unknown> | null;
  doi?: unknown;
}

/** Collapse true duplicates by `(normalised-title, year)` primary key, a
 * same-title-within-`DEDUP_YEAR_WINDOW` key, and normalised DOI, keeping
 * the higher-`citationCount` record on each collision (#298).
 *
 * Returns `[dedupedPapers, remap]` where `remap` maps every dropped
 * `paperId` onto the surviving `paperId`. Insertion order of survivors
 * is preserved. */
export function dedupByTitleYear<T extends DedupCiteLike>(
  papers: readonly T[],
): [T[], Map<string, string>] {
  if (papers.length === 0) return [[], new Map()];

  const keyToSurvivor = new Map<string, string>();
  const titleToSurvivor = new Map<string, string>();
  const survivors = new Map<string, T>();
  const order: string[] = [];
  const remap = new Map<string, string>();

  const cites = (p: T): number => {
    const n = Number(p.citationCount ?? p.citation_count ?? 0);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  };

  const register = (pid: string, normTitle: string, keys: string[]): void => {
    for (const k of keys) keyToSurvivor.set(k, pid);
    if (normTitle) titleToSurvivor.set(normTitle, pid);
  };

  for (const paper of papers) {
    const pid = (paper.paperId as string | undefined) ?? (paper.id as string | undefined);
    if (typeof pid !== "string" || !pid) continue;
    const normTitle = normalizeDedupTitle(paper.title as string | null | undefined);
    const year = paper.year;
    const yearKey = year !== null && year !== undefined ? String(year) : "";
    const doi = normalizeDedupDoi(paper);
    const keys: string[] = [];
    if (normTitle) keys.push(`ty\u0000${normTitle}|${yearKey}`);
    if (doi) keys.push(`doi\u0000${doi}`);
    if (keys.length === 0) {
      if (!survivors.has(pid)) {
        survivors.set(pid, paper);
        order.push(pid);
      }
      continue;
    }
    let existingPid: string | undefined;
    for (const k of keys) {
      const hit = keyToSurvivor.get(k);
      if (hit !== undefined) {
        existingPid = hit;
        break;
      }
    }
    if (
      existingPid === undefined &&
      normTitle &&
      typeof year === "number" &&
      Number.isInteger(year)
    ) {
      const cand = titleToSurvivor.get(normTitle);
      if (cand !== undefined && survivors.has(cand)) {
        const candYear = survivors.get(cand)?.year;
        if (
          typeof candYear === "number" &&
          Number.isInteger(candYear) &&
          Math.abs(year - candYear) <= DEDUP_YEAR_WINDOW
        ) {
          existingPid = cand;
        }
      }
    }
    if (existingPid === undefined) {
      survivors.set(pid, paper);
      order.push(pid);
      register(pid, normTitle, keys);
      continue;
    }
    const existing = survivors.get(existingPid)!;
    if (cites(paper) > cites(existing)) {
      order[order.indexOf(existingPid)] = pid;
      survivors.delete(existingPid);
      survivors.set(pid, paper);
      remap.set(existingPid, pid);
      for (const [dropped, target] of [...remap.entries()]) {
        if (target === existingPid) remap.set(dropped, pid);
      }
      for (const [k, v] of [...keyToSurvivor.entries()]) {
        if (v === existingPid) keyToSurvivor.set(k, pid);
      }
      for (const [t, v] of [...titleToSurvivor.entries()]) {
        if (v === existingPid) titleToSurvivor.set(t, pid);
      }
      register(pid, normTitle, keys);
    } else {
      remap.set(pid, existingPid);
      for (const k of keys) {
        if (!keyToSurvivor.has(k)) keyToSurvivor.set(k, existingPid);
      }
      if (normTitle && !titleToSurvivor.has(normTitle)) titleToSurvivor.set(normTitle, existingPid);
    }
  }
  const deduped = order.map((pid) => survivors.get(pid)!);
  return [deduped, remap];
}

export interface DedupEdgeLike {
  src: string;
  dst: string;
  [key: string]: unknown;
}

/**
 * R2-48: the graceful form of {@link remapEdgeEndpoints}. A depth-2 build of
 * Diffusion Models aborted the whole request ("cannot remap endpoint-bound
 * provenance") because the same work had entered under two ids (e.g. an S2
 * paper id and an OpenAlex id sharing a DOI) and one of them already had
 * edges. The edge evidence hash binds both endpoint ids, so the edge cannot
 * be re-pointed; but losing the whole lineage over it is the worse outcome.
 * Edges that touch a node removed by the merge are dropped (the surviving
 * node keeps its own edges), and the caller logs how many.
 */
export function dropEdgesOfMergedNodes<T extends DedupEdgeLike>(
  edges: readonly T[],
  remap: ReadonlyMap<string, string>,
): { edges: T[]; dropped: T[] } {
  if (remap.size === 0) return { edges: edges as T[], dropped: [] };
  const kept: T[] = [];
  const dropped: T[] = [];
  for (const e of edges) {
    (remap.has(e.src) || remap.has(e.dst) ? dropped : kept).push(e);
  }
  return { edges: kept, dropped };
}

/** Reject endpoint rewrites whose endpoint-bound evidence cannot be
 * rebuilt. An identity collapse is still safe when the removed node is
 * isolated (no edge endpoint changes); otherwise this throws rather
 * than publish a false evidence binding. */
export function remapEdgeEndpoints<T extends DedupEdgeLike>(
  edges: readonly T[],
  remap: ReadonlyMap<string, string>,
): T[] {
  if (remap.size === 0) return edges as T[];
  for (const e of edges) {
    const src = remap.get(e.src) ?? e.src;
    const dst = remap.get(e.dst) ?? e.dst;
    if (src !== e.src || dst !== e.dst) {
      throw new RangeError("cannot remap endpoint-bound provenance after strong-alias dedup");
    }
  }
  return edges as T[];
}

/** Dedup graph nodes by exact normalized alias, never title/year.
 *
 * The deterministic survivor is citation-desc then graph-ID-asc. Focus
 * status and canonical seed identity are propagated to the survivor.
 * Every alias in every component is resolved, so conflicting canonical
 * identities fail the whole artifact (throw) even when only one member
 * was originally a focus. */
export function dedupNodesByStrongAlias<T extends AliasablePaper & Record<string, unknown>>(
  nodes: ReadonlyMap<string, T>,
  seedByGraphId: ReadonlyMap<string, string>,
  aliasIndex: IdentityAliasIndex = new Map(),
): [Map<string, T>, Map<string, string>, Map<string, string>] {
  const graphIds = [...nodes.keys()].sort(codepointCompare);
  const aliasesById = new Map<string, [string, string][]>();
  for (const graphId of graphIds) {
    aliasesById.set(graphId, declaredAliasValues(nodes.get(graphId)!) as [string, string][]);
  }

  const parent = new Map<string, string>(graphIds.map((id) => [id, id]));
  const find = (graphId: string): string => {
    let id = graphId;
    while (parent.get(id) !== id) {
      parent.set(id, parent.get(parent.get(id)!)!);
      id = parent.get(id)!;
    }
    return id;
  };
  const union = (left: string, right: string): void => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) {
      const cmp = codepointCompare(leftRoot, rightRoot);
      const hi = cmp > 0 ? leftRoot : rightRoot;
      const lo = cmp > 0 ? rightRoot : leftRoot;
      parent.set(hi, lo);
    }
  };

  const aliasOwner = new Map<string, string>();
  for (const graphId of graphIds) {
    for (const [ns, v] of aliasesById.get(graphId) ?? []) {
      const key = `${ns}\u0000${v}`;
      const owner = aliasOwner.get(key);
      if (owner === undefined) {
        aliasOwner.set(key, graphId);
        union(graphId, graphId);
      } else {
        union(graphId, owner);
      }
    }
  }

  const components = new Map<string, string[]>();
  for (const graphId of graphIds) {
    const root = find(graphId);
    const list = components.get(root) ?? [];
    list.push(graphId);
    components.set(root, list);
  }

  const survivors = new Map<string, T>();
  const remap = new Map<string, string>();
  const survivorSeed = new Map<string, string>();

  for (const members of components.values()) {
    let survivorId = members[0]!;
    let survivorKey = candidateRank(nodes.get(survivorId)!);
    for (const graphId of members.slice(1)) {
      const key = candidateRank(nodes.get(graphId)!);
      if (key[0] < survivorKey[0] || (key[0] === survivorKey[0] && key[1] < survivorKey[1])) {
        survivorId = graphId;
        survivorKey = key;
      }
    }
    const resolvedIds = new Set<string>();
    for (const graphId of members) {
      const seed = seedByGraphId.get(graphId);
      if (seed !== undefined) resolvedIds.add(seed);
    }
    for (const graphId of members) {
      for (const alias of aliasesById.get(graphId) ?? []) {
        const matches = lookupAlias(aliasIndex, alias[0], alias[1]);
        if (matches.size > 1) {
          throw new RangeError(`ambiguous identity alias ${alias[0]}:${alias[1]}`);
        }
        if (matches.size > 0) {
          for (const m of matches) resolvedIds.add(m);
        } else if (CANONICAL_ALIAS_NAMESPACES.has(alias[0])) {
          resolvedIds.add(makePaperId(alias[0], alias[1]));
        }
      }
    }
    if (resolvedIds.size > 1) {
      throw new RangeError(`conflicting seed IDs on exact alias for ${JSON.stringify(survivorId)}`);
    }
    const survivor = nodes.get(survivorId)!;
    const mergedAliasesSet = new Map<string, [string, string]>();
    for (const graphId of members) {
      for (const alias of aliasesById.get(graphId) ?? []) {
        mergedAliasesSet.set(`${alias[0]}\u0000${alias[1]}`, alias);
      }
    }
    const mergedAliases = [...mergedAliasesSet.values()].sort(
      (a, b) => codepointCompare(a[0], b[0]) || codepointCompare(a[1], b[1]),
    );
    if (mergedAliases.length > 0) {
      (survivor as Record<string, unknown>).aliases = mergedAliases.map(([ns, v]) => [ns, v]);
    }
    survivors.set(survivorId, survivor);
    const memberSeeds = new Set<string>();
    for (const graphId of members) {
      const seed = seedByGraphId.get(graphId);
      if (seed !== undefined) memberSeeds.add(seed);
    }
    if (memberSeeds.size > 0) {
      survivorSeed.set(survivorId, [...memberSeeds][0]!);
    }
    for (const graphId of members) {
      if (graphId !== survivorId) remap.set(graphId, survivorId);
    }
  }
  return [survivors, remap, survivorSeed];
}

// ---- R2-2d: same-work identity by title (graph nodes) ----

/** A normalised title shorter than this many words / characters is too
 * generic to identify a work ("Introduction", "Cats and dogs"). */
const TITLE_IDENTITY_MIN_WORDS = 4;
const TITLE_IDENTITY_MIN_CHARS = 20;

/** Identity key of a title, or `null` when the title is too generic to
 * identify one work. */
export function titleIdentityKey(title: unknown): string | null {
  if (typeof title !== "string") return null;
  const norm = normalizeDedupTitle(title);
  if (norm.length < TITLE_IDENTITY_MIN_CHARS) return null;
  if (norm.split(" ").length < TITLE_IDENTITY_MIN_WORDS) return null;
  return norm;
}

function yearsCompatible(a: unknown, b: unknown): boolean {
  if (typeof a !== "number" || typeof b !== "number") return true;
  return Math.abs(a - b) <= DEDUP_YEAR_WINDOW;
}

// ---- R2-70 (#498): renamed venue version of a preprint ----

/** Rule name recorded in `meta.version_merges` (rule 17's "explicit
 * fallback rule": no stable ID links the two records). */
export const VERSIONED_TITLE_RULE = "versioned-title-v1";
/** #706: rule name for the short-title fold (exact normalised title too
 * short for `titleIdentityKey`, joined by the same stable-ID/author
 * anchors as the versioned rule). Recorded in `meta.version_merges`. */
export const SHORT_TITLE_RULE = "short-title-anchored-v1";
/** #1081: rule name for the single-author form of the short-title fold
 * ("Fast R-CNN", 2015 arXiv and 2015 ICCV, both by Ross B. Girshick).
 * Recorded in `meta.version_merges`. */
export const SHORT_TITLE_SOLO_RULE = "short-title-solo-author-v1";
/** #1081: rule name for the republication fold ("Generative Adversarial
 * Networks": NeurIPS / arXiv 2014 and Communications of the ACM 2020).
 * Recorded in `meta.version_merges`. */
export const REPRINT_RULE = "reprint-all-authors-v1";
/** The venue version may be dated one year after the preprint. */
const VERSIONED_YEAR_WINDOW = 1;
/** A shared name before the colon shorter than this is too generic. */
const VERSIONED_PREFIX_MIN_CHARS = 3;
/** Boilerplate names before a colon that do not name one work
 * ("Position: …" is required for ICML position papers). */
const GENERIC_PREFIXES: ReadonlySet<string> = new Set([
  "position",
  "survey",
  "review",
  "tutorial",
  "editorial",
  "erratum",
  "correction",
  "comment",
  "reply",
  "perspective",
  "keynote",
  "abstract",
  "invited talk",
  "short paper",
  "extended abstract",
]);
/** One shared surname is a coincidence, not the same team. */
const VERSIONED_MIN_AUTHORS = 2;

/** A trailing version token of the name before the colon ("P-Tuning
 * v2", "PVT V2"), after normalisation. Only `v<digits>`: bare numbers
 * ("Mip-NeRF 360", "YOLO 9000") name different works. */
const VERSION_TOKEN_RE = / v(\d{1,2})$/;

/** Normalised name before the first colon with a trailing version token
 * split off ("P-Tuning v2: …" -> `{prefix: "p tuning", version: 2}`;
 * "GNN-RAG: …" -> `{prefix: "gnn rag", version: null}`), or `null` when
 * the title has no colon or the name is too short or generic. #637: the
 * venue version of "P-Tuning v2" dropped the "v2", so the version token
 * must not keep the pair out of one prefix group. */
export function versionedTitleName(
  title: unknown,
): { prefix: string; version: number | null } | null {
  if (typeof title !== "string") return null;
  const idx = title.indexOf(":");
  if (idx <= 0) return null;
  const name = normalizeDedupTitle(title.slice(0, idx));
  const m = VERSION_TOKEN_RE.exec(name);
  const prefix = m ? name.slice(0, m.index) : name;
  if (prefix.length < VERSIONED_PREFIX_MIN_CHARS || GENERIC_PREFIXES.has(prefix)) return null;
  return { prefix, version: m ? Number(m[1]) : null };
}

/** Normalised name before the first colon, version token removed
 * ("GNN-RAG: Graph …" -> "gnn rag", "P-Tuning v2: …" -> "p tuning"), or
 * `null` when the title has no colon or the name is too short. */
export function versionedTitlePrefix(title: unknown): string | null {
  return versionedTitleName(title)?.prefix ?? null;
}

/** Normalised word set of the title after the first colon. */
export function subtitleTokens(title: unknown): Set<string> {
  if (typeof title !== "string") return new Set();
  const idx = title.indexOf(":");
  if (idx <= 0) return new Set();
  return new Set(
    normalizeDedupTitle(title.slice(idx + 1))
      .split(" ")
      .filter(Boolean),
  );
}

/** DOIs minted for arXiv preprints (DataCite); they always differ from the
 * venue DOI, so they never count as a conflict. */
const ARXIV_DOI_PREFIX = "10.48550/";

/** Surname keys of the authors (shared reader, #638: "Fu, Yicheng" and
 * "Yicheng Fu" both give "fu"). Accepts the S2-shape `{name}` objects and
 * plain strings. */
export function authorSurnames(authors: unknown): Set<string> {
  return new Set(authorSurnameList(authors));
}

/** Surnames in author order (the first one is the first author). */
function authorSurnameList(authors: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(authors)) return out;
  for (const a of authors) {
    const key = authorSurnameKey(a);
    if (key) out.push(key);
  }
  return out;
}

function arxivIdOf(paper: { externalIds?: unknown; arxiv_id?: unknown }): string | null {
  const ext = paper.externalIds;
  if (ext && typeof ext === "object") {
    const v = (ext as Record<string, unknown>).ArXiv;
    if (typeof v === "string" && v.trim()) return v.trim().toLowerCase();
  }
  return typeof paper.arxiv_id === "string" && paper.arxiv_id.trim()
    ? paper.arxiv_id.trim().toLowerCase()
    : null;
}

interface VersionedEntry {
  id: string;
  year: unknown;
  /** Version token of the name before the colon (`2` for "P-Tuning
   * v2"), or `null`. */
  version: number | null;
  surnames: Set<string>;
  firstAuthor: string | null;
  /** #1081: the whole author entry when the record lists exactly one. */
  soloAuthor: unknown;
  subtitle: Set<string>;
  arxiv: string | null;
  doi: string | null;
}

export interface VersionedTitlePaper {
  title?: unknown;
  year?: unknown;
  authors?: unknown;
  externalIds?: unknown;
  arxiv_id?: unknown;
  doi?: unknown;
}

function versionedEntry(id: string, paper: VersionedTitlePaper): VersionedEntry {
  const surnames = authorSurnameList(paper.authors);
  return {
    id,
    year: paper.year,
    version: versionedTitleName(paper.title)?.version ?? null,
    surnames: new Set(surnames),
    firstAuthor: surnames[0] ?? null,
    soloAuthor:
      Array.isArray(paper.authors) && paper.authors.length === 1 ? paper.authors[0] : null,
    subtitle: subtitleTokens(paper.title),
    arxiv: arxivIdOf(paper),
    doi: normalizeDedupDoi(paper as DedupDoiLike),
  };
}

/** The DOI of a record's publisher (`null` for none or an arXiv DOI). */
function venueDoi(e: VersionedEntry): string | null {
  return e.doi !== null && !e.doi.startsWith(ARXIV_DOI_PREFIX) ? e.doi : null;
}

/** The anchors that do not look at the authors: both years known and at
 * most one apart; version tokens compatible (a token may only be dropped,
 * never changed, and a `v<n>=2` record must not be later than the plain
 * one); exactly one record carrying an arXiv id; and not two different
 * non-arXiv DOIs (a journal extension has its own publisher DOI). */
function recordAnchors(a: VersionedEntry, b: VersionedEntry): boolean {
  if (typeof a.year !== "number" || typeof b.year !== "number") return false;
  if (Math.abs(a.year - b.year) > VERSIONED_YEAR_WINDOW) return false;
  if (a.version !== b.version) {
    if (a.version !== null && b.version !== null) return false;
    const [tagged, plain] = a.version !== null ? [a, b] : [b, a];
    if ((tagged.version as number) >= 2 && (tagged.year as number) > (plain.year as number)) {
      return false;
    }
  }
  if ((a.arxiv === null) === (b.arxiv === null)) return false;
  const [da, db] = [venueDoi(a), venueDoi(b)];
  return da === null || db === null || da === db;
}

/** #706: the stable-ID/author anchors shared by the versioned-title rule
 * and the short-title rule (everything `isVersionedPair` checks except
 * the subtitle containment): {@link recordAnchors}, the same first author,
 * and the smaller author-surname set (>= 2) contained in the larger. */
function sameWorkAnchors(a: VersionedEntry, b: VersionedEntry): boolean {
  if (!recordAnchors(a, b)) return false;
  if (a.firstAuthor === null || a.firstAuthor !== b.firstAuthor) return false;
  const [small, large] = a.surnames.size <= b.surnames.size ? [a, b] : [b, a];
  if (small.surnames.size < VERSIONED_MIN_AUTHORS) return false;
  for (const s of small.surnames) if (!large.surnames.has(s)) return false;
  return true;
}

/** #1081: the same person by full name, not by surname: equal surnames, an
 * equal first given name written out on both sides ("R. Girshick" is not
 * enough), and no conflicting middle initials ("Ross B." agrees with
 * "Ross", not with "Ross C."). */
function sameFullName(a: unknown, b: unknown): boolean {
  if (authorNameText(a) === "" || authorNameText(b) === "") return false;
  const surname = authorSurnameKey(a);
  if (surname === "" || surname !== authorSurnameKey(b)) return false;
  const given = (x: unknown) => foldNameWords(parseAuthorName(x)?.given ?? "");
  const [ga, gb] = [given(a), given(b)];
  if (ga[0] === undefined || ga[0].length < 2 || ga[0] !== gb[0]) return false;
  for (let i = 1; i < Math.min(ga.length, gb.length); i += 1) {
    if ((ga[i] as string)[0] !== (gb[i] as string)[0]) return false;
  }
  return true;
}

/** #1081: anchors for a work with ONE author, which {@link sameWorkAnchors}
 * always rejects (one shared surname is a coincidence). Only for an exactly
 * equal title, and stricter on the rest: both records list exactly one
 * author with the same full name ({@link sameFullName}), and the record
 * without the arXiv id has a publisher DOI (so the pair is a preprint and a
 * registered publication, not two loose records). */
function soloAuthorAnchors(a: VersionedEntry, b: VersionedEntry): boolean {
  if (!recordAnchors(a, b)) return false;
  if (venueDoi(a.arxiv === null ? a : b) === null) return false;
  return sameFullName(a.soloAuthor, b.soloAuthor);
}

/** #1081: a title shorter than this is too generic for the republication
 * rule, which accepts any distance in years. */
const REPRINT_MIN_WORDS = 3;
const REPRINT_MIN_CHARS = 20;

/** Exact title key of the republication rule, or `null` when too short.
 * `+` and `#` count ("Sparse Point Networks++" is another paper);
 * {@link normalizeDedupTitle} drops them. */
function reprintTitleKey(title: unknown): string | null {
  if (typeof title !== "string") return null;
  const norm = normalizeDedupTitle(title);
  if (norm.length < REPRINT_MIN_CHARS || norm.split(" ").length < REPRINT_MIN_WORDS) return null;
  return `${norm}|${(title.match(/[+#]/g) ?? []).join("")}`;
}

/** #1081: `a` and `b` are one work published again years later. The years
 * are farther apart than {@link recordAnchors} takes, so everything else is
 * stricter. All of: the exact title (not a short one); the same authors, all
 * of them (>= 2) by full name and in order; both years known; exactly one
 * record with an arXiv id; and at most one publisher DOI between the two (a
 * journal extension has its own beside the conference's).
 * `authors` must be the complete lists: graph nodes keep only the first 5. */
export function isReprintPair(a: VersionedTitlePaper, b: VersionedTitlePaper): boolean {
  const key = reprintTitleKey(a.title);
  if (key === null || key !== reprintTitleKey(b.title)) return false;
  if (typeof a.year !== "number" || typeof b.year !== "number") return false;
  if (Math.abs(a.year - b.year) <= VERSIONED_YEAR_WINDOW) return false;
  if ((arxivIdOf(a) === null) === (arxivIdOf(b) === null)) return false;
  const [da, db] = [venueDoi(versionedEntry("", a)), venueDoi(versionedEntry("", b))];
  if (da !== null && db !== null && da !== db) return false;
  const [xs, ys] = [a.authors, b.authors];
  if (!Array.isArray(xs) || !Array.isArray(ys)) return false;
  if (xs.length < VERSIONED_MIN_AUTHORS || xs.length !== ys.length) return false;
  return xs.every((x, i) => sameFullName(x, ys[i]));
}

export interface ReprintFold {
  survivor: string;
  merged: string;
}

/**
 * #1081: the republications among the graph's nodes, as folds of the later
 * record into the earlier one. Unlike the folds of {@link TitleIdentity}
 * (first record admitted wins) the survivor is always the EARLIER version:
 * with six years between the two, the later year would put the work after
 * the papers that build on it.
 *
 * `kept` lists pairs left apart: the later record is a seed (seeds are never
 * removed). A record with two possible partners folds into neither.
 */
export function findReprintFolds(
  papers: ReadonlyMap<string, VersionedTitlePaper>,
  seedIds: ReadonlySet<string>,
): { folds: ReprintFold[]; kept: ReprintFold[] } {
  const groups = new Map<string, string[]>();
  for (const [id, p] of papers) {
    const key = reprintTitleKey(p.title);
    if (key !== null) groups.set(key, [...(groups.get(key) ?? []), id]);
  }
  const folds: ReprintFold[] = [];
  const kept: ReprintFold[] = [];
  for (const ids of groups.values()) {
    const partners = (id: string) =>
      ids.filter((o) => o !== id && isReprintPair(papers.get(id)!, papers.get(o)!));
    for (const id of ids) {
      const [other, ...more] = partners(id);
      if (other === undefined || more.length > 0 || partners(other).length !== 1) continue;
      if ((papers.get(id)!.year as number) >= (papers.get(other)!.year as number)) continue;
      (seedIds.has(other) ? kept : folds).push({ survivor: id, merged: other });
    }
  }
  return { folds, kept };
}

/** R2-70: `a` and `b` are the preprint and the renamed venue version of
 * one work. All of: same non-generic name before the colon (checked by
 * the caller); every word after the colon in the shorter subtitle also
 * in the longer one (a renamed version adds words, a sequel or survey
 * changes them); and the shared stable-ID/author anchors
 * ({@link sameWorkAnchors}).
 *
 * #637: the name is compared without a trailing `v<n>` token ("P-Tuning
 * v2" arXiv vs "P-Tuning" ACL). A version token may only be dropped, never
 * changed: two different tokens ("X v2" vs "X v3") are different works,
 * and the record carrying `v<n>` (n >= 2) must not be later than the one
 * without it (a sequel "X v2" always follows "X"; a venue version that
 * drops the token follows its preprint). */
export function isVersionedPair(a: VersionedEntry, b: VersionedEntry): boolean {
  const [shortSub, longSub] = a.subtitle.size <= b.subtitle.size ? [a, b] : [b, a];
  if (shortSub.subtitle.size === 0) return false;
  for (const t of shortSub.subtitle) if (!longSub.subtitle.has(t)) return false;
  return sameWorkAnchors(a, b);
}

/** #706: normalised title for the short-title index — only titles too
 * short/generic for {@link titleIdentityKey} ("Deep Mutual Learning":
 * 3 words) and of at least 2 words (a one-word "Introduction" is too
 * generic even with anchors). The exact title only SELECTS the candidate
 * pair; {@link sameWorkAnchors} decides (rule 17: never title alone). */
function shortTitleKey(title: unknown): string | null {
  if (typeof title !== "string") return null;
  if (titleIdentityKey(title) !== null) return null;
  const norm = normalizeDedupTitle(title);
  if (norm.split(" ").length < 2) return null;
  return norm;
}

/**
 * Same-work index for graph nodes. The same paper often has two IDs —
 * the arXiv preprint and the venue version ("An Image is Worth 16x16
 * Words", 2020 arXiv vs 2021 ICLR) carry different OpenAlex/S2 IDs and
 * no shared strong alias, so `dedupNodesByStrongAlias` cannot join them.
 * The BFS registers every node it admits (seeds first) and resolves each
 * new candidate through {@link resolve}; a hit makes the candidate BE the
 * registered node, so edges are created with the survivor's ID directly
 * (no endpoint rewrite of provenance-bound edges afterwards).
 */
export class TitleIdentity {
  private readonly byKey = new Map<string, { id: string; year: unknown }[]>();
  private readonly byPrefix = new Map<string, VersionedEntry[]>();
  /** #706: exact normalised titles too short for `titleIdentityKey`
   * (>= 2 words), joined only through {@link sameWorkAnchors} or, for a
   * single author, {@link soloAuthorAnchors} (#1081). */
  private readonly byShortTitle = new Map<string, VersionedEntry[]>();

  register(id: string, paper: VersionedTitlePaper): void {
    const key = titleIdentityKey(paper.title);
    if (key !== null) {
      const list = this.byKey.get(key) ?? [];
      if (!list.some((e) => e.id === id)) list.push({ id, year: paper.year });
      this.byKey.set(key, list);
    } else {
      const short = shortTitleKey(paper.title);
      if (short !== null) {
        const list = this.byShortTitle.get(short) ?? [];
        if (!list.some((e) => e.id === id)) list.push(versionedEntry(id, paper));
        this.byShortTitle.set(short, list);
      }
    }
    const prefix = versionedTitlePrefix(paper.title);
    if (prefix !== null) {
      const list = this.byPrefix.get(prefix) ?? [];
      if (!list.some((e) => e.id === id)) list.push(versionedEntry(id, paper));
      this.byPrefix.set(prefix, list);
    }
  }

  /** The registered node that is the same work as `paper` (same
   * normalised title, years within the preprint window), other than
   * `paper` itself; `null` when there is none. Title rule only: the R2-70
   * fallback is used only through {@link resolveWithRule}, by the BFS
   * candidate fold, which records every such merge. */
  resolve(paper: { paperId?: unknown; title?: unknown; year?: unknown }): string | null {
    const key = titleIdentityKey(paper.title);
    if (key === null) return null;
    for (const e of this.byKey.get(key) ?? []) {
      if (e.id !== paper.paperId && yearsCompatible(e.year, paper.year)) return e.id;
    }
    return null;
  }

  /** {@link resolve}, plus which rule matched: `"title"` (same
   * normalised title), {@link VERSIONED_TITLE_RULE} (R2-70) or
   * {@link SHORT_TITLE_RULE} (#706: exact short title + the same
   * stable-ID/author anchors; {@link SHORT_TITLE_SOLO_RULE} is its
   * single-author form, #1081). The fallback rules only answer when
   * exactly one registered node qualifies (an ambiguous match merges
   * nothing: with both a bare "X: …" and an "X v2: …" preprint
   * registered, a venue "X: …" hits both and stays its own node, #637).
   * Order: title → versioned → short. */
  resolveWithRule(paper: { paperId?: unknown } & VersionedTitlePaper): {
    id: string;
    rule:
      | "title"
      | typeof VERSIONED_TITLE_RULE
      | typeof SHORT_TITLE_RULE
      | typeof SHORT_TITLE_SOLO_RULE;
  } | null {
    const exact = this.resolve(paper);
    if (exact !== null) return { id: exact, rule: "title" };
    const self = versionedEntry(String(paper.paperId ?? ""), paper);
    const prefix = versionedTitlePrefix(paper.title);
    if (prefix !== null) {
      const hits = (this.byPrefix.get(prefix) ?? []).filter(
        (e) => e.id !== paper.paperId && isVersionedPair(self, e),
      );
      if (hits.length === 1) return { id: hits[0]!.id, rule: VERSIONED_TITLE_RULE };
      // #706 review: an ambiguous versioned group must not be bypassed by
      // the short-title rule (a colon title can be short enough for the
      // short index: with "X: …" and "X v2: …" both registered, a venue
      // "X: …" hits both and stays its own node — fail closed across rules).
      if (hits.length > 1) return null;
    }
    const short = shortTitleKey(paper.title);
    if (short !== null) {
      const hits = (this.byShortTitle.get(short) ?? []).filter(
        (e) => e.id !== paper.paperId && (sameWorkAnchors(self, e) || soloAuthorAnchors(self, e)),
      );
      if (hits.length === 1) {
        const hit = hits[0]!;
        const rule = sameWorkAnchors(self, hit) ? SHORT_TITLE_RULE : SHORT_TITLE_SOLO_RULE;
        return { id: hit.id, rule };
      }
    }
    return null;
  }
}

/** Two nodes of one lineage that look like the same paper (#1081). */
export interface SamePaperPair {
  a: string;
  b: string;
  title: string;
  /** Why: a shared arXiv id / DOI, the exact title plus the record and
   * author anchors, the exact title alone, a renamed version, or the same title
   * and authors years apart ({@link isReprintPair}). */
  evidence: "shared-id" | "title-and-authors" | "title-only" | "renamed-version" | "reprint";
}

/**
 * #1081: same-paper pairs left in a finished lineage.
 *
 *  - `certain`: a shared arXiv id or DOI, or the exact normalised title (of
 *    any length) with the anchors the build itself merges on. The release
 *    refuses these: two such nodes are one paper, whatever the reason the
 *    fold missed them (both seeds, a later path that adds nodes).
 *  - `possible`: the exact title (>= 2 words) without those anchors, years
 *    within {@link DEDUP_YEAR_WINDOW} or unknown, or a renamed version
 *    (R2-70), which the build leaves apart on purpose when it is ambiguous
 *    (#637), or a republication years later, left when the later record is a
 *    seed ({@link findReprintFolds}; nodes list at most 5 authors, so this is
 *    weaker than the fold). Different works do share a title, so these are
 *    only reported.
 */
export function findSamePaperPairs(nodes: readonly ({ id: string } & VersionedTitlePaper)[]): {
  certain: SamePaperPair[];
  possible: SamePaperPair[];
} {
  const certain: SamePaperPair[] = [];
  const possible: SamePaperPair[] = [];
  const rows = nodes.map((n) => ({
    entry: versionedEntry(n.id, n),
    arxiv: arxivIdOf(n)?.replace(/v\d+$/, "") ?? null,
    title: typeof n.title === "string" ? n.title : "",
    norm: typeof n.title === "string" ? normalizeDedupTitle(n.title) : "",
    prefix: versionedTitlePrefix(n.title),
  }));
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const [x, y] = [rows[i]!, rows[j]!];
      const pair = (evidence: SamePaperPair["evidence"]): SamePaperPair => ({
        a: x.entry.id,
        b: y.entry.id,
        title: x.title,
        evidence,
      });
      if (
        (x.arxiv !== null && x.arxiv === y.arxiv) ||
        (x.entry.doi !== null && x.entry.doi === y.entry.doi)
      ) {
        certain.push(pair("shared-id"));
      } else if (x.norm === y.norm && x.norm.includes(" ")) {
        if (sameWorkAnchors(x.entry, y.entry) || soloAuthorAnchors(x.entry, y.entry)) {
          certain.push(pair("title-and-authors"));
        } else if (yearsCompatible(x.entry.year, y.entry.year)) {
          possible.push(pair("title-only"));
        } else if (isReprintPair(nodes[i]!, nodes[j]!)) {
          possible.push(pair("reprint"));
        }
      } else if (x.prefix !== null && x.prefix === y.prefix && isVersionedPair(x.entry, y.entry)) {
        possible.push(pair("renamed-version"));
      }
    }
  }
  return { certain, possible };
}

export interface TitleMergeNode {
  id: string;
  title?: unknown;
  year?: unknown;
  is_focus?: boolean;
}

export interface TitleMergeResult<
  N extends TitleMergeNode,
  E extends { src: string; dst: string },
> {
  nodes: N[];
  edges: E[];
  merged: { survivor: string; dropped: string; title: string }[];
}

/**
 * Offline counterpart of {@link TitleIdentity} for an already-built
 * artifact (eval only): collapse same-title works, keeping the focus node,
 * else the earliest year, else the smallest ID; remap edges onto the
 * survivor, drop self-loops and keep one edge per (src, dst) — the
 * survivor's own edge wins over a remapped one. The live build does not
 * call this: the BFS folds duplicates with {@link TitleIdentity} before
 * creating edges, both across lists and inside one fetched list (#506).
 * Builds published before #506 can still hold same-list duplicates.
 */
export function mergeDuplicateTitleNodes<
  N extends TitleMergeNode,
  E extends { src: string; dst: string },
>(nodes: readonly N[], edges: readonly E[]): TitleMergeResult<N, E> {
  const rank = (n: N): [number, number, string] => [
    n.is_focus === true ? 0 : 1,
    typeof n.year === "number" ? n.year : Number.MAX_SAFE_INTEGER,
    n.id,
  ];
  const better = (a: N, b: N): boolean => {
    const [ra, rb] = [rank(a), rank(b)];
    if (ra[0] !== rb[0]) return ra[0] < rb[0];
    if (ra[1] !== rb[1]) return ra[1] < rb[1];
    return codepointCompare(ra[2], rb[2]) < 0;
  };
  const groups = new Map<string, N[]>();
  for (const n of nodes) {
    const key = titleIdentityKey(n.title);
    if (key === null) continue;
    const list = groups.get(key) ?? [];
    list.push(n);
    groups.set(key, list);
  }
  const remap = new Map<string, string>();
  const merged: TitleMergeResult<N, E>["merged"] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    let survivor = members[0]!;
    for (const m of members.slice(1)) if (better(m, survivor)) survivor = m;
    for (const m of members) {
      if (m === survivor || !yearsCompatible(m.year, survivor.year)) continue;
      remap.set(m.id, survivor.id);
      merged.push({ survivor: survivor.id, dropped: m.id, title: String(m.title ?? "") });
    }
  }
  if (remap.size === 0) return { nodes: [...nodes], edges: [...edges], merged };
  const keptNodes = nodes.filter((n) => !remap.has(n.id));
  const own: E[] = [];
  const moved: E[] = [];
  for (const e of edges) {
    const src = remap.get(e.src) ?? e.src;
    const dst = remap.get(e.dst) ?? e.dst;
    if (src === dst) continue;
    if (src === e.src && dst === e.dst) own.push(e);
    else moved.push({ ...e, src, dst });
  }
  const seen = new Set<string>();
  const out: E[] = [];
  for (const e of [...own, ...moved]) {
    const k = `${e.src}\u0000${e.dst}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return { nodes: keptNodes, edges: out, merged };
}
