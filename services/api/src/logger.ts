import pino from 'pino';
import { currentContext } from './context.js';

/** JSON lines on stdout. Never log tokens, secrets or message bodies (plan §16). */
export const loggerOptions: pino.LoggerOptions = {
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'api' },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (label) => ({ level: label }) },
  mixin: () => ({ ...currentContext() }),
  redact: ['req.headers.authorization', 'headers.authorization', '*.token', '*.secret', '*.password'],
  serializers: {
    // Keep only these: a Postgres error also carries `detail`, which can quote row contents.
    err: (e: unknown) => (e instanceof Error ? { type: e.name, message: e.message, code: (e as { code?: unknown }).code, stack: e.stack } : { message: String(e) }),
  },
};
export const logger = pino(loggerOptions);
