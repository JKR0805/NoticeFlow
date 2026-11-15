import { handleUpdate, type TgDeps } from './handler.js';
import { parseUpdate } from './parse.js';
import { loadState, patchState } from './state.js';

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

const MAX_UPDATE_ATTEMPTS = 3;

/**
 * Long-poll Telegram for updates until aborted. No public URL is needed. The offset only advances after an update
 * has been handled; the (channel, update id) receipt makes a repeat harmless, so a crash re-handles at most one update.
 * Only one process may poll a bot at a time (a second one gets 409 and backs off).
 */
export async function runTelegramPoller(d: TgDeps & { maxVoiceSeconds: number }, signal: AbortSignal, waitSeconds = 25, retryMs = 5000): Promise<void> {
  let attempts = 0;
  while (!signal.aborted) {
    try {
      let offset = (await loadState(d.db, d.userId)).offset ?? 0;
      const updates = await d.client.getUpdates(offset, waitSeconds, signal);
      for (const raw of updates) {
        const updateId = (raw as { update_id?: unknown })?.update_id;
        if (typeof updateId !== 'number') continue;
        const parsed = parseUpdate(raw, d.maxVoiceSeconds);
        if (parsed) {
          try {
            await handleUpdate(d, parsed);
          } catch (err) {
            // Transient trouble (database down): retry the same update. A poison update is skipped after a few tries.
            if (++attempts < MAX_UPDATE_ATTEMPTS) throw err;
            d.log.error({ updateId, err: (err as Error).message }, 'skipping an update that keeps failing');
          }
        }
        attempts = 0;
        offset = updateId + 1;
        await patchState(d.db, d.userId, { offset });
      }
    } catch (err) {
      if (signal.aborted) return;
      d.log.warn({ err: (err as Error).message }, 'telegram polling failed; retrying');
      await sleep(retryMs, signal);
    }
  }
}
