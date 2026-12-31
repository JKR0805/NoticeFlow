import type { Server } from 'node:http';
import type { Logger } from 'pino';

/** Stop accepting connections and wait for requests in progress, but never longer than `ms`. */
export function closeServer(server: Server, ms: number): Promise<'drained' | 'forced'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { server.closeAllConnections(); resolve('forced'); }, ms);
    server.close(() => { clearTimeout(timer); resolve('drained'); });
    server.closeIdleConnections(); // keep-alive sockets with no request would otherwise hold the server open
  });
}

/** Resolve when all are settled or after `ms`, whichever comes first. True = everything finished in time. */
export async function settleWithin(tasks: Promise<unknown>[], ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<false>((r) => { timer = setTimeout(() => r(false), ms); });
  const all = Promise.allSettled(tasks).then(() => true as const);
  return Promise.race([all, timeout]).finally(() => clearTimeout(timer));
}

// Platforms send SIGKILL about 30 s after SIGTERM: finish (or give up) before that.
const HTTP_DRAIN_MS = 10_000;
const JOBS_DRAIN_MS = 20_000;

/**
 * On SIGTERM or SIGINT: stop taking work, let requests and the current job of each queue finish, then exit. A job that
 * does not finish in time keeps its message: PGMQ hands it out again after the visibility timeout, and every handler
 * is idempotent.
 */
export function stopOnSignal(o: { server: Server; abort: AbortController; tasks: Promise<unknown>[]; close: () => Promise<void>; log: Logger }): void {
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    const started = Date.now();
    o.log.info({ signal }, 'shutting down');
    o.abort.abort();
    const [http, jobsDone] = await Promise.all([closeServer(o.server, HTTP_DRAIN_MS), settleWithin(o.tasks, JOBS_DRAIN_MS)]);
    await settleWithin([o.close()], 2000);
    o.log.info({ http, jobs: jobsDone ? 'drained' : 'left for redelivery', duration_ms: Date.now() - started }, 'stopped');
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}
