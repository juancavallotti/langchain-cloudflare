-- LangGraph checkpoint tables.
-- Mirrors packages/langgraph-checkpoint-cloudflare/migrations/0001_langgraph_checkpoints.sql
-- Keep them in sync if you evolve the library's schema.

CREATE TABLE IF NOT EXISTS langgraph_checkpoints (
  thread_id            TEXT NOT NULL,
  checkpoint_ns        TEXT NOT NULL DEFAULT '',
  checkpoint_id        TEXT NOT NULL,
  parent_checkpoint_id TEXT,
  type                 TEXT,
  checkpoint           TEXT NOT NULL,
  metadata             TEXT NOT NULL,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
);

CREATE TABLE IF NOT EXISTS langgraph_checkpoint_writes (
  thread_id     TEXT    NOT NULL,
  checkpoint_ns TEXT    NOT NULL DEFAULT '',
  checkpoint_id TEXT    NOT NULL,
  task_id       TEXT    NOT NULL,
  idx           INTEGER NOT NULL,
  channel       TEXT    NOT NULL,
  type          TEXT,
  blob          TEXT    NOT NULL,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
);

CREATE INDEX IF NOT EXISTS idx_langgraph_checkpoints_thread
  ON langgraph_checkpoints (thread_id, checkpoint_ns, checkpoint_id DESC);
