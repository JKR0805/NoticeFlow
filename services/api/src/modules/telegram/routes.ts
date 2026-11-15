import { Router } from 'express';
import type { Config } from '../../config.js';
import type { Db } from '../../db/client.js';
import type { TelegramClient } from './client.js';
import { createPairingCode, isPaired, loadState, patchState } from './state.js';

/** Settings routes (mounted at /api/telegram, behind the normal sign-in). */
export function telegramRouter({ cfg, db, client }: { cfg: Pick<Config, 'TELEGRAM_BOT_ENABLED'>; db: Db; client?: TelegramClient }): Router {
  const router = Router();
  let username: string | null = null;
  const botUsername = async () => (username ??= (await client?.getMe().catch(() => null))?.username ?? null);

  router.get('/status', async (_req, res) => {
    const st = await loadState(db, res.locals.userId as string);
    res.json({
      enabled: cfg.TELEGRAM_BOT_ENABLED && !!client,
      paired: isPaired(st),
      paired_at: st.paired_at ?? null,
      bot_username: cfg.TELEGRAM_BOT_ENABLED ? await botUsername() : null,
    });
  });

  // Starts pairing: a one-time link that opens the bot with a code. Only the signed-in owner can create one.
  router.post('/pair', async (_req, res) => {
    if (!cfg.TELEGRAM_BOT_ENABLED || !client) return void res.status(503).json({ error: 'The Telegram bot is not set up on the server.' });
    const name = await botUsername();
    if (!name) return void res.status(502).json({ error: 'Could not reach Telegram.' });
    const { code, expires_at } = await createPairingCode(db, res.locals.userId as string);
    res.json({ link: `https://t.me/${name}?start=${code}`, expires_at });
  });

  router.delete('/pair', async (_req, res) => {
    await patchState(db, res.locals.userId as string, {}, ['telegram_user_id', 'chat_id', 'paired_at', 'pairing']);
    res.json({ paired: false });
  });

  return router;
}
