import type { NextFunction, Request, Response } from 'express';
import type { Logger } from 'pino';
import { requestIdFrom, withContext } from '../context.js';

/** Give every request an id (echoed in X-Request-Id), put it in the log context, and log one line when it ends. */
export function requestLog(log: Logger) {
  return (req: Request, res: Response, next: NextFunction) => {
    const requestId = requestIdFrom(req.get('x-request-id'));
    res.locals.requestId = requestId;
    res.set('X-Request-Id', requestId);
    const started = process.hrtime.bigint();
    const path = req.path; // never the query string: the OAuth callback carries a code in it
    res.on('finish', () => {
      const quiet = path === '/health' || path === '/ready' || req.method === 'GET';
      const level = res.statusCode >= 500 ? 'error' : quiet ? 'debug' : 'info';
      log[level]({ request_id: requestId, method: req.method, path, status: res.statusCode, duration_ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6), outcome: res.statusCode < 400 ? 'ok' : 'error' }, 'request');
    });
    withContext({ request_id: requestId }, next);
  };
}
