import express, { Router } from 'express';
import { z } from 'zod';
import type { Config } from '../../config.js';
import type { Db } from '../../db/client.js';
import { logger } from '../../logger.js';
import { DEFAULT_QUEUES, ingestMessage, loadAllowlist, type WhatsappQueues } from './ingest.js';
import { normalizeNumber, parseWebhook } from './parse.js';
import { tokensMatch, verifySignature } from './signature.js';

type WebhookCfg = Pick<Config, 'ALLOWED_USER_ID' | 'WHATSAPP_VERIFY_TOKEN' | 'WHATSAPP_APP_SECRET'>;

/**
 * Meta's webhook. Mounted BEFORE any JSON body parser, with its own raw-body parser: the signature is
 * computed over the exact bytes Meta sent. Trust comes only from that signature (and the verify token for
 * the one-time GET handshake), never from headers like the sender's IP.
 */
export function whatsappWebhookRouter({ cfg, db, queues = DEFAULT_QUEUES }: { cfg: WebhookCfg; db: Db; queues?: WhatsappQueues }): Router {
  const router = Router();

  // Subscription handshake: Meta calls GET with hub.mode / hub.verify_token / hub.challenge.
  router.get('/', (req, res) => {
    if (req.query['hub.mode'] === 'subscribe' && cfg.WHATSAPP_VERIFY_TOKEN && tokensMatch(req.query['hub.verify_token'], cfg.WHATSAPP_VERIFY_TOKEN)) {
      return void res.status(200).type('text/plain').send(String(req.query['hub.challenge'] ?? ''));
    }
    res.sendStatus(403);
  });

  router.post('/', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    const raw = req.body as unknown;
    if (!Buffer.isBuffer(raw)) return void res.status(400).json({ error: 'expected a JSON body' });
    if (!cfg.WHATSAPP_APP_SECRET || !verifySignature(raw, req.get('x-hub-signature-256'), cfg.WHATSAPP_APP_SECRET)) {
      return void res.sendStatus(401); // before parsing anything
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return void res.status(400).json({ error: 'invalid JSON' });
    }
    const messages = parseWebhook(payload);
    try {
      const allowlist = await loadAllowlist(db, cfg.ALLOWED_USER_ID);
      for (const m of messages) await ingestMessage(db, cfg.ALLOWED_USER_ID, allowlist, m, queues);
    } catch (err) {
      // Not durably accepted: answer 5xx so Meta retries. The dedup key makes the retry safe.
      logger.error({ err: (err as Error).message }, 'whatsapp webhook failed to persist');
      return void res.sendStatus(500);
    }
    res.sendStatus(200);
  });

  return router;
}

const allowlistBody = z.object({ numbers: z.array(z.string().max(40)).max(20) }).strict();

/** Authenticated routes for the dashboard (mounted at /api/whatsapp). */
export function whatsappRouter({ cfg, db }: { cfg: Pick<Config, 'WHATSAPP_WEBHOOK_ENABLED'>; db: Db }): Router {
  const router = Router();

  router.get('/status', async (_req, res) => {
    const userId = res.locals.userId as string;
    const allowlist = await loadAllowlist(db, userId);
    // Senders that messaged the number but are not allowed: shown so the user can allow them if it was them.
    const unknown = await db
      .selectFrom('source_items')
      .select(['sender'])
      .select((eb) => eb.fn.countAll().as('n'))
      .where('user_id', '=', userId)
      .where('source_type', '=', 'whatsapp')
      .where('status', '=', 'quarantined')
      .where('sender', 'is not', null)
      .groupBy('sender')
      .orderBy('n', 'desc')
      .limit(10)
      .execute();
    res.json({
      enabled: cfg.WHATSAPP_WEBHOOK_ENABLED,
      webhook_path: '/webhooks/whatsapp',
      allowlist,
      unknown_senders: unknown.filter((u) => !allowlist.includes(u.sender as string)).map((u) => ({ number: u.sender, messages: Number(u.n) })),
    });
  });

  router.put('/allowlist', async (req, res) => {
    const userId = res.locals.userId as string;
    const body = allowlistBody.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: body.error.issues[0]?.message ?? 'invalid body' });
    const numbers: string[] = [];
    for (const raw of body.data.numbers) {
      const n = normalizeNumber(raw);
      if (!n) return void res.status(400).json({ error: `"${raw}" is not a valid phone number (use the country code, e.g. 919876543210)` });
      if (!numbers.includes(n)) numbers.push(n);
    }
    await db
      .insertInto('integrations')
      .values({ user_id: userId, kind: 'whatsapp', enabled: true, sender_allowlist: numbers })
      .onConflict((oc) => oc.columns(['user_id', 'kind']).doUpdateSet({ enabled: true, sender_allowlist: numbers }))
      .execute();
    res.json({ allowlist: numbers });
  });

  return router;
}
