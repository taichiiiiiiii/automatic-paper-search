/**
 * design 57 D-57-15・§5.7 (#951, #958): the Publisher's GitHub App identity.
 *
 * The App's commits are authored (and committed) by its bot user
 * `<slug>[bot]`; git records the name and a noreply address of the form
 * `<bot user id>+<slug>[bot]@users.noreply.github.com`. The daily check
 * (apps/api) finds App commits on develop and cf/shadow by this login, and
 * the gate's `removed_by` (apps/pipeline) marks a deletion the App made.
 * One constant for both sides, so they cannot drift apart.
 */

/** The App's slug (github.com/apps/<slug>). */
export const PUBLISHER_APP_SLUG = "paperpilot-publisher-taichiiiiiiii";
/** The App's bot login: the author/committer name of every App commit. */
export const PUBLISHER_APP_BOT_LOGIN = `${PUBLISHER_APP_SLUG}[bot]`;

const BOT_NOREPLY = `${PUBLISHER_APP_BOT_LOGIN}@users.noreply.github.com`;

/**
 * True when a git identity (name, email) is the Publisher App's bot: the
 * name is exactly the bot login, or the email is its noreply address.
 */
export function isPublisherAppIdentity(name: string | null, email: string | null): boolean {
  if (name === PUBLISHER_APP_BOT_LOGIN) return true;
  if (typeof email !== "string") return false;
  // `<bot user id>+<login>@users.noreply.github.com` (or the old form without the id).
  const plus = /^[0-9]+\+/.exec(email);
  return (plus ? email.slice(plus[0].length) : email).toLowerCase() === BOT_NOREPLY.toLowerCase();
}

/**
 * #964 (design 57 §5.6, stage 3 PR8e-3b): the ingest-shadow notice a GitHub
 * writer posts to the Publisher (apps/pipeline `ingestShadowCli.ts` →
 * apps/api `POST /api/publisher-jobs/ingest`). Shared so both sides agree.
 */
export const INGEST_SHADOW_SCHEMA = "paperpilot-ingest-shadow-v1";
/**
 * The writers that post ingest shadows (one per workflow file). #992: the
 * promote commits P of theme-on-demand and the conference promotes post the
 * same notice (repo variable `PAPERPILOT_REPLAY_SHADOW`), so every P is
 * listed; theme-on-demand's P is then replayed through the Container gate
 * (apps/api `replay-verdict`).
 */
export const INGEST_SHADOW_SOURCES = [
  "regen-themes",
  "theme-feeds",
  "collect-weekly",
  "theme-on-demand",
  "conference-on-demand",
  "conference-lineage-regen",
] as const;
/** The Worker route of the notice. */
export const INGEST_SHADOW_ROUTE = "/api/publisher-jobs/ingest";
