import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const base = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'k',
  DATABASE_URL: 'postgresql://x',
  ALLOWED_USER_ID: '00000000-0000-4000-8000-000000000000',
  AI_SERVICE_AUTH_TOKEN: 'x'.repeat(20),
};

describe('WEB_ORIGIN', () => {
  it('defaults to the local dev server', () => {
    const c = loadConfig(base);
    expect(c.WEB_ORIGIN).toBe('http://localhost:5173');
    expect(c.WEB_ORIGINS).toEqual(['http://localhost:5173']);
  });

  it('accepts a comma-separated list; the first is the primary origin', () => {
    const c = loadConfig({ ...base, WEB_ORIGIN: 'https://site.vercel.app/, http://localhost:5173' });
    expect(c.WEB_ORIGIN).toBe('https://site.vercel.app');
    expect(c.WEB_ORIGINS).toEqual(['https://site.vercel.app', 'http://localhost:5173']);
  });

  it('rejects entries that are not URLs', () => {
    expect(() => loadConfig({ ...base, WEB_ORIGIN: 'https://ok.example, not a url' })).toThrow(/WEB_ORIGIN/);
  });
});

describe('Telegram settings', () => {
  it('is off by default and does not need a token', () => {
    expect(loadConfig(base).TELEGRAM_BOT_ENABLED).toBe(false);
  });
  it('refuses to start enabled without a token', () => {
    expect(() => loadConfig({ ...base, TELEGRAM_BOT_ENABLED: 'true' })).toThrow(/TELEGRAM_BOT_TOKEN/);
    expect(loadConfig({ ...base, TELEGRAM_BOT_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 't' }).TELEGRAM_BOT_ENABLED).toBe(true);
  });
});
