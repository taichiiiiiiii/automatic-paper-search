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
 * The times of a settled charge, to the day only. A charge carries the
 * person's hash and outlives the account; a time equal to a result's would
 * tell which theme it paid for.
 */
export const SETTLED_AT =
  "created_at = created_at - created_at % 86400, updated_at = :now - :now % 86400";
