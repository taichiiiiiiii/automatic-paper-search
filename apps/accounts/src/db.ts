/**
 * The part of Cloudflare D1 this package uses, and the only way it builds SQL.
 *
 * Declared here, not taken from @cloudflare/workers-types: a new dependency
 * would change pnpm-lock.yaml, which is part of the pipeline's drift set.
 * A D1Database satisfies `Db` structurally.
 */
export type Value = string | number | null;
export type Row = Record<string, unknown>;

export interface Statement {
  bind(...values: Value[]): Statement;
  all<T = Row>(): Promise<{ results: T[] }>;
}

export interface Db {
  prepare(sql: string): Statement;
  /** One transaction: every statement takes effect, or none does. */
  batch<T = Row>(statements: Statement[]): Promise<Array<{ results: T[] }>>;
}

/**
 * Prepares `sql`, whose parameters are written `:name`. Every value goes
 * through a bound parameter; a missing or unused one is a programming error.
 */
export function q(db: Db, sql: string, values: Record<string, Value> = {}): Statement {
  const names: string[] = [];
  const text = sql.replace(/:([a-z]\w*)/gi, (_all, name: string) => {
    if (!(name in values)) throw new TypeError(`no value for :${name}`);
    if (!names.includes(name)) names.push(name);
    return `?${names.indexOf(name) + 1}`;
  });
  const unused = Object.keys(values).filter((name) => !names.includes(name));
  if (unused.length > 0) throw new TypeError(`unused values: ${unused.join(", ")}`);
  const statement = db.prepare(text);
  return names.length > 0 ? statement.bind(...names.map((n) => values[n] as Value)) : statement;
}

export async function rows<T = Row>(statement: Statement): Promise<T[]> {
  return (await statement.all<T>()).results;
}

export async function first<T = Row>(statement: Statement): Promise<T | null> {
  return (await rows<T>(statement))[0] ?? null;
}

/**
 * Runs one transaction and returns the rows of each statement. Callers decide
 * by `RETURNING` rows, never by a change count: D1's count can include rows
 * that triggers and cascades touched.
 */
export async function batch(db: Db, statements: Statement[]): Promise<Row[][]> {
  return (await db.batch(statements)).map((r) => r.results);
}
