// #1158 (design 57 §19.10.4): writes the "show first" record of a theme this
// route has published, keeps it while the site lacks the theme, and ends it when
// develop does not have the theme any more. Called from watchSite only, so after
// the ref update and for rows in `committed`; a rehearsal never gets here.
//
// The record is written last, in one conditional put, after the four objects in
// the prod bucket were read and found to be, byte for byte, the blobs of the
// commit. What can not be read writes nothing.
//
// `manifest_key` of a row is V's manifest in the shadow bucket (the prod one is
// known to the Publisher only). It is used to find the objects, and not trusted:
// the commit's own tree says which bytes are right.

import type { FlagsKv } from "../lib/kv-flags.js";
import {
  FRESH_MAX_MS,
  FRESH_NAMES,
  type FreshBucket,
  type FreshFile,
  type FreshName,
  type FreshRecord,
  freshBytes,
  freshKey,
  freshPaths,
  isFreshFile,
  isLive,
  readFreshRecord,
} from "../lib/theme-fresh.js";
import { readFreshMode } from "../lib/theme-fresh-mode.js";
import { withTimeout } from "../lib/theme-route.js";
import type { GitHubReader } from "../publisher/commit-client.js";
import { type DevelopTheme, themeAtCommit, themeQualityAt } from "../publisher/prod-new-theme.js";
import { inParallel, together } from "../publisher/reads.js";
import { gitBlobId, isAncestorOn, type ReleaseBucket } from "../publisher/shadow-build.js";
import type { Own, RouteRowView } from "./handoff.js";

/** watchSite waits this long for all of it, and no write starts later. One that is
 * under way then may still land: it holds checked bytes, and its condition lets an
 * operator's drop win. */
export const FRESH_WAIT_MS = 10_000;
/** A record nobody extends ends by itself. */
export const FRESH_TTL_MS = 30 * 60_000;
/** Once the site lists the theme: the deploy may reach some places later. */
export const FRESH_AFTER_SITE_MS = 10 * 60_000;
/** How old the last look at develop may be. */
export const FRESH_RECHECK_MS = 4 * 60_000;
/** Every look at the site tries to write the first record this long, then every fourth. */
export const FRESH_EAGER_MS = 3 * 60_000;
const MAX_MANIFEST_BYTES = 1024 * 1024;
/** Each is held twice while it is checked; the Worker has 128 MB. */
const FILES_AT_ONCE = 2;

export interface FreshKeeper {
  /** The row is `committed` and the site does not list the theme. */
  keep(own: Own, row: RouteRowView, pages: boolean): Promise<void>;
  /** The site lists it now. */
  settle(own: Own, row: RouteRowView): Promise<void>;
}
export interface FreshKeeperDeps {
  kv: FlagsKv;
  /** V's manifests, reads only. */
  shadow: Pick<ReleaseBucket, "get">;
  prod: FreshBucket;
  /** A new client per look: develop's objects are read once in it. */
  reader: () => GitHubReader;
  now: () => number;
  log: (line: string) => void;
}

/** Runs one part of the keeper beside the route: it can neither fail nor hold a look. */
export async function beside(
  deps: { fresh?: FreshKeeper; log: (line: string) => void },
  own: Own,
  part: (keeper: FreshKeeper) => Promise<void>,
): Promise<void> {
  const { fresh } = deps;
  if (fresh === undefined) return;
  try {
    await withTimeout(
      Promise.resolve().then(() => part(fresh)),
      FRESH_WAIT_MS,
    );
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    deps.log(`theme-route ${own.request_id}: show first failed (${name}), the site decides`);
  }
}

export function freshKeeper(deps: FreshKeeperDeps): FreshKeeper {
  const { kv, prod, now, log } = deps;

  async function write(record: FreshRecord, etag: string | null, until: number): Promise<boolean> {
    if (now() >= until) throw new Error("too late");
    const written = await prod.put(freshKey(record.slug), `${JSON.stringify(record)}\n`, {
      httpMetadata: { contentType: "application/json" },
      onlyIf: etag === null ? new Headers({ "if-none-match": "*" }) : { etagMatches: etag },
    });
    return written !== null;
  }

  return {
    async keep(own, row, pages) {
      const { slug, request_id } = own;
      const { commit } = row;
      if (row.published_by !== "self" || commit === undefined) return;
      // Before the first read: the clock of `beside` runs already.
      const at = now();
      const until = at + FRESH_WAIT_MS;
      if ((await readFreshMode(kv)).mode === "off") return;
      const found = await readFreshRecord(prod, slug);
      const old = found?.record ?? null;
      if (old !== null && "dropped_at" in old) return;
      const mine = old?.commit === commit ? old : null;
      if (mine !== null) {
        if (!pages || at - mine.checked_at < FRESH_RECHECK_MS) return;
        if (at >= mine.first_at + FRESH_MAX_MS) return;
      } else if (!pages && at - (row.moved_at ?? row.accepted_at) >= FRESH_EAGER_MS) return;

      const etag = found?.etag ?? null;
      const seen = await onDevelop(deps.reader(), commit, slug);
      if ("problem" in seen) {
        log(`theme-route ${request_id}: not shown first, ${seen.problem}`);
        if (old !== null && isLive(old, at))
          await write({ ...old, checked_at: at, expires_at: at }, etag, until);
        return;
      }
      const files = mine?.files ?? (await filesOf(deps, row, slug, seen.blobs));
      const first_at = mine?.first_at ?? at;
      const record: FreshRecord = {
        v: 1,
        slug,
        commit,
        first_at,
        checked_at: at,
        expires_at: Math.min(at + FRESH_TTL_MS, first_at + FRESH_MAX_MS),
        files,
      };
      if ((await write(record, etag, until)) && mine === null)
        log(
          `theme-route ${request_id}: show first, recorded ${now() - (row.moved_at ?? at)} ms after committed`,
        );
    },

    async settle(own, row) {
      if (row.published_by !== "self") return;
      const at = now();
      if ((await readFreshMode(kv)).mode === "off") return;
      const found = await readFreshRecord(prod, own.slug);
      if (found === null || !isLive(found.record, at)) return;
      const expires_at = Math.min(found.record.expires_at, at + FRESH_AFTER_SITE_MS);
      await write({ ...found.record, expires_at }, found.etag, at + FRESH_WAIT_MS);
    },
  };
}

/** The commit's blobs, when develop's tip has the commit and the same theme, and
 * does not block it. Throws when something could not be read. */
async function onDevelop(
  client: GitHubReader,
  commit: string,
  slug: string,
): Promise<{ blobs: Record<FreshName, string> } | { problem: string }> {
  const tip = await client.branchTip("develop");
  if (tip === null) throw new Error("develop has no tip");
  const [contained, mine, latest] = await together<[boolean, DevelopTheme, DevelopTheme]>(
    () => isAncestorOn(client, commit, tip),
    () => themeAtCommit(client, commit, slug),
    () => themeAtCommit(client, tip, slug),
  );
  if (!contained) return { problem: "not_on_develop" };
  const paths = freshPaths(slug);
  const blobs = {} as Record<FreshName, string>;
  for (const name of FRESH_NAMES) {
    const blob = mine.blobs[paths[name]];
    if (blob === undefined) return { problem: "not_in_commit" };
    blobs[name] = blob;
  }
  if (!latest.listed) return { problem: "taken_down" };
  // Corrected on develop, or gone: the older bytes must not be the ones that are shown.
  if (latest.blobs[paths.lineage] !== blobs.lineage) return { problem: "changed" };
  if (latest.suppressed) return { problem: "suppressed" };
  // Hidden or demoted by the quality table alone: the commit's own table, which
  // is what readers would get, still lets the page show it.
  const table = latest.blobs[paths.quality];
  if (table !== blobs.quality) {
    if (table === undefined) return { problem: "demoted" };
    const [then, today] = await together(
      () => themeQualityAt(client, blobs.quality, slug),
      () => themeQualityAt(client, table, slug),
    );
    if (today === null || today !== then) return { problem: "demoted" };
  }
  return { blobs };
}

async function filesOf(
  { shadow, prod }: Pick<FreshKeeperDeps, "shadow" | "prod">,
  row: RouteRowView,
  slug: string,
  blobs: Record<FreshName, string>,
): Promise<Record<FreshName, FreshFile>> {
  const o = await shadow.get(String(row.manifest_key));
  if (o === null || o.size === undefined || o.size > MAX_MANIFEST_BYTES)
    throw new Error("fresh manifest");
  const listed = (JSON.parse(await o.text()) as { files?: Record<string, unknown> }).files ?? {};
  const paths = freshPaths(slug);
  const files = await inParallel(
    FRESH_NAMES,
    async (name) => {
      const { sha256, size, git_blob } = (listed[paths[name]] ?? {}) as FreshFile;
      const file = { sha256, size, git_blob };
      if (!isFreshFile(file)) throw new Error("fresh manifest: entry");
      if ((await gitBlobId(await freshBytes(prod, file))) !== blobs[name])
        throw new Error("fresh file: not the commit's");
      return { ...file, git_blob: blobs[name] };
    },
    FILES_AT_ONCE,
  );
  return Object.fromEntries(FRESH_NAMES.map((n, i) => [n, files[i]])) as Record<
    FreshName,
    FreshFile
  >;
}
