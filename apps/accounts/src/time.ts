/** All times are UTC seconds; a month is `YYYY-MM` and a day `YYYY-MM-DD`. */
export function dayOf(now: number): string {
  return new Date(now * 1000).toISOString().slice(0, 10);
}

export function monthOf(now: number): string {
  return dayOf(now).slice(0, 7);
}

/** The month `delta` months away from the one `now` is in. */
export function addMonths(now: number, delta: number): string {
  const d = new Date(now * 1000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + delta, 1))
    .toISOString()
    .slice(0, 7);
}

/** When the next month's count opens: 00:00 UTC on the 1st (09:00 in Japan). */
export function nextMonthStart(now: number): number {
  return Date.parse(`${addMonths(now, 1)}-01T00:00:00Z`) / 1000;
}

/**
 * A settled charge carries no time but its month. It has the person's hash and
 * outlives the account; a time or day equal to a result's would tell which
 * theme it paid for. (The table has no rowid for the same reason.)
 */
export const SETTLED_AT =
  "created_at = unixepoch(month || '-01'), updated_at = min(:now, unixepoch(month || '-01'))";

/** The same by the database's clock, for a caller that has no `now`. */
export const SETTLED_AT_DB = SETTLED_AT.replace(":now", "unixepoch()");
