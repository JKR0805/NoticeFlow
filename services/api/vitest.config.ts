import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { env: { LOG_LEVEL: process.env.LOG_LEVEL ?? 'silent' } } });
