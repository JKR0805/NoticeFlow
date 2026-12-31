/** Pure retry policy for PGMQ consumers (plan §4 "Retry and failure semantics"). */

export type Decision = 'process' | 'dead_letter';

/** read_ct counts every delivery of the message, including this one. */
export function decide(readCount: number, maxAttempts: number): Decision {
  return readCount > maxAttempts ? 'dead_letter' : 'process';
}

/** Exponential backoff with full jitter, capped. `random` is injectable for tests. */
export function backoffSeconds(readCount: number, random: () => number = Math.random, baseSeconds = 5, capSeconds = 600): number {
  const exp = Math.min(capSeconds, baseSeconds * 2 ** Math.max(0, readCount - 1));
  return Math.max(1, Math.floor(random() * exp));
}

/** Wait `ms`, or less if the process is shutting down (the abort signal fires). */
export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
