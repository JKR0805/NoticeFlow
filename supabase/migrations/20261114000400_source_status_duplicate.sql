-- A WhatsApp file that is byte-identical to one already ingested is neither a failure nor "unsupported":
-- it gets its own status so the inbox can say "Duplicate" instead of showing something misleading.
alter type source_status add value if not exists 'duplicate';
