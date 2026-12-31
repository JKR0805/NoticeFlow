import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db } from '../../db/client.js';

/** Off unless it says exactly "true". A typo stops the server instead of silently starting the wrong mode. */
export function demoModeEnabled(env: NodeJS.ProcessEnv): boolean {
  const v = (env.DEMO_MODE ?? '').trim().toLowerCase();
  if (v === 'true') return true;
  if (v === '' || v === 'false') return false;
  throw new Error('DEMO_MODE must be "true" or "false"');
}

/** Anything that could reach a real account. The public demo must not even hold these. */
export const FORBIDDEN_IN_DEMO = [
  'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'TOKEN_ENCRYPTION_KEY', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN',
  'TELEGRAM_BOT_TOKEN', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_APP_SECRET', 'SUPABASE_SERVICE_ROLE_KEY', 'ALLOWED_USER_ID',
] as const;

const schema = z.object({
  PORT: z.coerce.number().int().default(4000),
  DATABASE_URL: z.string().min(1),
  /** Reverse proxies in front of this server. Too high and visitors can fake their address; too low and all share one. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  DEMO_SESSION_TTL_MINUTES: z.coerce.number().int().min(5).default(120),
  DEMO_MAX_SESSIONS: z.coerce.number().int().positive().default(200),
  /** New workspaces per address in ten minutes. */
  DEMO_SESSIONS_PER_ADDRESS: z.coerce.number().int().positive().default(20),
  DEMO_PROCESSING_MS: z.coerce.number().int().min(0).default(2500),
  WEB_DIST: z.string().default(fileURLToPath(new URL('../../../../../apps/web/dist', import.meta.url))),
});
export type DemoConfig = z.infer<typeof schema>;

export function loadDemoConfig(env: NodeJS.ProcessEnv = process.env): DemoConfig {
  const present = FORBIDDEN_IN_DEMO.filter((k) => env[k]?.trim());
  if (present.length) throw new Error(`DEMO_MODE=true, but real credentials are set: ${present.join(', ')}. Remove them; the public demo must not hold any.`);
  const parsed = schema.safeParse(env);
  if (!parsed.success) throw new Error(`Invalid demo configuration:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  return parsed.data;
}

export const DEMO_EMAIL_PATTERN = 'demo-%@demo.invalid';

/** The demo deletes users and empties queues, so refuse any database that has ever had a real user in it. */
export async function assertDemoDatabase(db: Db): Promise<void> {
  const r = await sql<{ n: string }>`select count(*) as n from auth.users where email is null or email not like ${DEMO_EMAIL_PATTERN}`.execute(db);
  if (Number(r.rows[0]!.n) > 0) throw new Error('DEMO_MODE=true, but this database has real user accounts. Point DATABASE_URL at a separate, empty demo database.');
}
