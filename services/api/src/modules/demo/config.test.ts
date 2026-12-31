import { describe, expect, it } from 'vitest';
import { FORBIDDEN_IN_DEMO, demoModeEnabled, loadDemoConfig } from './config.js';

const DB = { DATABASE_URL: 'postgresql://demo@localhost/demo' };

describe('demo configuration', () => {
  it('is off by default and rejects a value it does not know', () => {
    expect(demoModeEnabled({})).toBe(false);
    expect(demoModeEnabled({ DEMO_MODE: 'false' })).toBe(false);
    expect(demoModeEnabled({ DEMO_MODE: ' TRUE ' })).toBe(true);
    expect(() => demoModeEnabled({ DEMO_MODE: '1' })).toThrow(/true.*false/);
  });

  it.each(FORBIDDEN_IN_DEMO)('refuses to start when %s is set, without printing its value', (key) => {
    const run = () => loadDemoConfig({ ...DB, [key]: 'sekret-value' });
    expect(run).toThrow(key);
    try { run(); } catch (e) { expect((e as Error).message).not.toContain('sekret-value'); }
  });

  it('treats blank values as absent', () => {
    expect(loadDemoConfig({ ...DB, GOOGLE_CLIENT_ID: '', CLOUDFLARE_API_TOKEN: '  ' }).PORT).toBe(4000);
  });
});
