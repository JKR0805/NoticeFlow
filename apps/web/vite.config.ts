import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// envDir points at the repo root so the shared .env supplies VITE_* variables.
export default defineConfig({
  plugins: [react()],
  envDir: '../..',
  server: { port: 5173 },
});
