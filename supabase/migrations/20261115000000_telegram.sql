-- Telegram bot channel (plan §8A). Chat state lives in integrations.config (kind 'telegram'): paired user/chat ids,
-- the hashed one-time pairing code and the getUpdates offset. No new tables are needed for intake.
alter type source_type add value if not exists 'telegram';

alter table integrations drop constraint if exists integrations_kind_check;
alter table integrations add constraint integrations_kind_check
  check (kind in ('whatsapp','email','google_calendar','gmail','telegram'));

-- Outbound bot messages (Node -> Telegram). Consumed by the API process only; the worker never touches it.
select pgmq.create('telegram_out');
