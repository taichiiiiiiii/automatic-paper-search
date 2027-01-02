/**
 * #1203: whether the private ledger takes requests. A constant and not a variable:
 * design 58 row 5c opens it in its own PR, with the run form and the private storage
 * that a private build needs. Nothing calls the ledger until then either.
 */
export const PRIVATE_BUILDS_OPEN: boolean = false;
