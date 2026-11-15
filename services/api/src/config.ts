import { z } from 'zod';

const optional = z.string().optional().transform((v) => (v && v.trim() !== '' ? v.trim() : undefined));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  // Browser origins allowed to call the API, comma-separated (e.g. the deployed site and the local dev server).
  // The FIRST one is where Google sends the user back after connecting Calendar.
  WEB_ORIGIN: z
    .string()
    .default('http://localhost:5173')
    .transform((v) => v.split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean))
    .refine((list) => list.length > 0 && list.every((o) => z.string().url().safeParse(o).success), 'WEB_ORIGIN must be one or more URLs, comma-separated'),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  DATABASE_URL: z.string().min(1),
  ALLOWED_USER_ID: z.string().uuid(),
  AI_SERVICE_AUTH_TOKEN: z.string().min(16, 'AI_SERVICE_AUTH_TOKEN must be at least 16 characters'),
  STORAGE_BUCKET: z.string().min(1).default('sources'),
  MAX_FILE_SIZE_MB: z.coerce.number().positive().default(20),

  // WhatsApp Business Cloud API (M5). Receive-only. The webhook is not mounted unless explicitly enabled.
  WHATSAPP_WEBHOOK_ENABLED: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['true', 'false', '']).default('false')).transform((v) => v === 'true'),
  WHATSAPP_VERIFY_TOKEN: optional,
  WHATSAPP_APP_SECRET: optional,
  WHATSAPP_ACCESS_TOKEN: optional,
  META_GRAPH_API_VERSION: optional, // e.g. v21.0: pin a currently supported version from Meta's docs

  // Telegram bot (plan §8A). Long polling: no public URL needed. Off unless enabled.
  TELEGRAM_BOT_ENABLED: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.enum(['true', 'false', '']).default('false')).transform((v) => v === 'true'),
  TELEGRAM_BOT_TOKEN: optional,
  TELEGRAM_MAX_VOICE_SECONDS: z.coerce.number().int().positive().default(300),

  // Google Calendar (M4). All optional so the app runs without them; Calendar routes then answer 503.
  // Blank values in .env count as "not set".
  GOOGLE_CLIENT_ID: optional,
  GOOGLE_CLIENT_SECRET: optional,
  GOOGLE_REDIRECT_URI: optional,
  TOKEN_ENCRYPTION_KEY: optional, // base64 of 32 random bytes (AES-256-GCM)
  // Narrowest scope that can create a dedicated calendar and manage events on it only (plan §15).
  GOOGLE_CALENDAR_SCOPE: z.string().min(1).default('https://www.googleapis.com/auth/calendar.app.created'),
  GOOGLE_CALENDAR_NAME: z.string().min(1).default('NoticeFlow'),
});

type Parsed = z.infer<typeof schema>;
/** WEB_ORIGIN is the primary origin (redirect target); WEB_ORIGINS is every allowed browser origin. */
export type Config = Omit<Parsed, 'WEB_ORIGIN'> & { WEB_ORIGIN: string; WEB_ORIGINS: string[] };

/** Validate environment once at startup; fail fast with a readable message. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const c: Config = { ...parsed.data, WEB_ORIGIN: parsed.data.WEB_ORIGIN[0]!, WEB_ORIGINS: parsed.data.WEB_ORIGIN };
  if (c.WHATSAPP_WEBHOOK_ENABLED) {
    const missing = (['WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN', 'META_GRAPH_API_VERSION'] as const).filter((k) => !c[k]);
    if (missing.length) throw new Error(`WHATSAPP_WEBHOOK_ENABLED=true but these are not set: ${missing.join(', ')}`);
  }
  if (c.TELEGRAM_BOT_ENABLED && !c.TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_ENABLED=true but TELEGRAM_BOT_TOKEN is not set');
  return c;
}
