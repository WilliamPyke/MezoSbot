-- Taskify quest board: one row per Taskify task the bot has posted in Discord.
--
-- The row is what stops a task being announced twice and tells the bot which
-- message to edit when the task changes. posted_hash is the hash of the post as
-- last sent, so an unchanged task is never re-edited. A row with suppressed = true
-- and no message_id is a post someone deleted: it is not posted again.
--
-- Re-runnable. Roles are checked for existence so plain Postgres (CI) works.

CREATE TABLE IF NOT EXISTS taskify_posts (
  task_id BIGINT PRIMARY KEY CHECK (task_id > 0),
  channel_id TEXT NOT NULL,
  message_id TEXT,
  posted_hash TEXT,
  suppressed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE taskify_posts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE taskify_posts FROM PUBLIC;

DO $$
DECLARE
  v_role TEXT;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
    EXECUTE format('REVOKE ALL ON TABLE taskify_posts FROM %I', v_role);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE taskify_posts TO service_role;
  END IF;
END $$;
