import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

/**
 * Loosely typed for now. TODO(M2): generate a typed schema (kysely-codegen) from the migrations.
 * Node uses a privileged connection, so EVERY query must be scoped by user_id.
 */
export type Db = Kysely<any>;

// A `date` (OID 1082) must stay the plain string "2026-12-12". By default pg builds a JS Date at LOCAL
// midnight, which shifts date-only values by a day depending on the server's timezone and would turn
// a date-only deadline into an invented time (a date-only value never gains a time).
pg.types.setTypeParser(1082, (value: string) => value);

export function createDb(connectionString: string): { db: Db; close: () => Promise<void> } {
  const pool = new pg.Pool({ connectionString, max: 10 });
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool }) });
  return { db, close: () => db.destroy() };
}
