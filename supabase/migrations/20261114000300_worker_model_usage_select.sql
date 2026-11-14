-- The worker enforces a per-day inference budget, so it must read its own usage rows.
-- model_usage holds only provider/model/token counts, no document content.
grant select on model_usage to ai_worker;
create policy worker_select on model_usage for select to ai_worker using (true);
