import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// envDir points at the repo root so the shared .env supplies VITE_* variables.
export default defineConfig({
  plugins: [react()],
  envDir: '../..',
  server: { port: 5173 },
  test: { include: ['src/**/*.test.ts'] }, // e2e/ belongs to Playwright
});
