/**
 * Hard maximums (design 58 §5.7, §7.2). They live in code, not in a table
 * CHECK, so that changing one never rebuilds `users`. A stored value above
 * its maximum refuses the request; it is not clamped.
 */
export const USER_MONTH_MAX = 10;
/** Requests per person and month in any state, given back ones too: each one that
 * reached the cost step stays in the month's cost ledger, which has a last row. */
export const USER_MONTH_ATTEMPTS_MAX = 30;
export const MAX_LINEAGES_PER_USER = 50;
/** Failed builds whose count is given back, per person and month. */
export const REFUNDS_PER_MONTH = 3;

export const MINUTE = 60;
export const HOUR = 3600;
export const DAY = 86_400;

export const SESSION_IDLE_DAYS = 30;
export const SESSION_MAX_DAYS = 90;
export const FLOW_TTL = 10 * MINUTE;
