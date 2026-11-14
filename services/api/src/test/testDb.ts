/**
 * Database for integration tests.
 *
 * Integration tests create synthetic users and rows, so they must never run against the real (hosted)
 * database. They read TEST_DATABASE_URL, NOT DATABASE_URL, default to the local Supabase stack
 * (`pnpm db:start`), and refuse any host that is not this machine. When the local stack is not running,
 * the suites skip themselves.
 */
import { sql } from 'kysely';
import { createDb } from '../db/client.js';

const LOCAL_DEFAULT = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLocalDatabase(url: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

const configured = process.env.TEST_DATABASE_URL || LOCAL_DEFAULT;
if (!isLocalDatabase(configured)) {
  throw new Error('TEST_DATABASE_URL must point at a local database (127.0.0.1/localhost); integration tests write test data.');
}
export const TEST_DB_URL = configured;

/** True when the local database is up and has the given table (i.e. migrations are applied). */
export async function testDbAvailable(table: string): Promise<boolean> {
  const { db, close } = createDb(TEST_DB_URL);
  try {
    await sql`select 1 from ${sql.table(table)} limit 1`.execute(db);
    return true;
  } catch {
    return false;
  } finally {
    await close().catch(() => undefined);
  }
}
