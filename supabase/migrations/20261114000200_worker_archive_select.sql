-- pgmq.archive() inserts into the archive table with RETURNING, which needs SELECT as well as INSERT.
-- Same class of bug as 20261114000100; found when a job exceeded max attempts and was dead-lettered.
grant select on pgmq.a_process_source to ai_worker;
