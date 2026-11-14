import pino from 'pino';

// Never log tokens, secrets or full message bodies (plan §16).
export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: ['req.headers.authorization', 'headers.authorization', '*.token', '*.secret', '*.password'],
});
