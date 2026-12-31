/** True in the public demo build: no sign-in, seeded data, simulated Calendar. Fixed at build time. */
export const DEMO = import.meta.env.VITE_DEMO_MODE === 'true';

/** Where the public demo runs; the private site's home page links to it. */
export const DEMO_URL = (import.meta.env.VITE_DEMO_URL as string | undefined) || 'https://noticeflow-demo.onrender.com';

export const DEMO_BANNER = 'Interactive Demo Mode: pre-seeded notices, simulated Calendar sync, resets automatically';

const KEY = 'noticeflow-demo-session';
let creating: Promise<string> | null = null;

/** The visitor's own demo workspace token. Created on first use; one request even if several callers ask at once. */
export function demoToken(baseUrl: string): Promise<string> {
  const saved = sessionStorage.getItem(KEY);
  if (saved) return Promise.resolve(saved);
  creating ??= (async () => {
    const res = await fetch(`${baseUrl}/api/demo/session`, { method: 'POST' });
    const body = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
    if (!res.ok || !body.token) throw new Error(body.error ?? 'The demo could not be started. Please try again in a minute.');
    sessionStorage.setItem(KEY, body.token);
    return body.token;
  })().finally(() => { creating = null; });
  return creating;
}

/** Forget the workspace if it is still the one that failed, so a slower request cannot throw away a newer one. */
export function forgetDemoToken(failed?: string): void {
  if (!failed || sessionStorage.getItem(KEY) === failed) sessionStorage.removeItem(KEY);
}
