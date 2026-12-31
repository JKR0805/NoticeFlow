import { defineConfig, devices } from '@playwright/test';

// Runs against a demo server that is already up (see docs/demo.md), never against the private instance.
export default defineConfig({
  testDir: 'e2e',
  timeout: 45_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  workers: 2,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:4100', trace: 'retain-on-failure', locale: 'en-IN' },
  projects: [
    { name: 'chromium', testIgnore: 'mobile.spec.ts', use: { ...devices['Desktop Chrome'] } },
    { name: 'phone', testMatch: 'mobile.spec.ts', use: { ...devices['Pixel 7'] } },
  ],
});
