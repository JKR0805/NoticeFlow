-- pgmq.send() runs `INSERT ... RETURNING msg_id`; RETURNING requires SELECT on the table too.
-- Found by the first live Node -> Python -> Node round trip. The worker still has no access to
-- any other queue (ingest, calendar_actions) or to any record/approval/calendar/token table.
grant select on pgmq.q_extraction_results to ai_worker;
