import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'kysely';
import type { Db } from '../../db/client.js';

/**
 * Telegram chat state lives in integrations.config (kind 'telegram'): who is paired, the hashed one-time
 * pairing code, and the getUpdates offset. All writes are atomic jsonb merges so the poller (offset) and the
 * dashboard (pairing) never overwrite each other. No secrets are stored: the bot token stays in the environment.
 */
export interface TgState {
  telegram_user_id?: number;
  chat_id?: number;
  paired_at?: string;
  pairing?: { hash: string; expires_at: string };
  offset?: number;
}

export async function loadState(db: Db, userId: string): Promise<TgState> {
  const row = await db.selectFrom('integrations').select('config').where('user_id', '=', userId).where('kind', '=', 'telegram').executeTakeFirst();
  return (row?.config as TgState | undefined) ?? {};
}

export async function patchState(db: Db, userId: string, patch: Partial<TgState>, remove: (keyof TgState)[] = []): Promise<void> {
  const json = JSON.stringify(patch);
  await sql`
    insert into integrations (user_id, kind, enabled, config)
    values (${userId}::uuid, 'telegram', true, ${json}::jsonb)
    on conflict (user_id, kind) do update
      set config = ((integrations.config || ${json}::jsonb) - ${remove}::text[]), enabled = true, updated_at = now()`.execute(db);
}

export const isPaired = (s: TgState) => s.telegram_user_id !== undefined && s.chat_id !== undefined;

const hashCode = (code: string) => createHash('sha256').update(code).digest('hex');
export const PAIRING_TTL_MS = 10 * 60 * 1000;

/** New single-use code (replaces any earlier one). Only its hash is stored. */
export async function createPairingCode(db: Db, userId: string, now = Date.now()): Promise<{ code: string; expires_at: string }> {
  const code = randomBytes(16).toString('base64url'); // 22 chars: fits Telegram's /start payload alphabet and 64-char limit
  const expires_at = new Date(now + PAIRING_TTL_MS).toISOString();
  await patchState(db, userId, { pairing: { hash: hashCode(code), expires_at } });
  return { code, expires_at };
}

export function codeMatches(state: TgState, code: string, now = Date.now()): boolean {
  if (!state.pairing || Date.parse(state.pairing.expires_at) <= now) return false;
  const a = Buffer.from(hashCode(code), 'hex');
  const b = Buffer.from(state.pairing.hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
