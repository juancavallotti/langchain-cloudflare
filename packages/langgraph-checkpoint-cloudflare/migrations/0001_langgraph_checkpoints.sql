-- LangGraph checkpoint tables for Cloudflare D1.
-- Apply with: wrangler d1 migrations apply <db-name> --local
--
-- The `checkpoint`, `metadata` and `blob` TEXT columns hold either the
-- serialized JSON payload inline, or an `r2:<key>` pointer when the payload
-- exceeds the saver's R2 threshold (default 500 KB). Inline values keep D1
-- comfortably under its 1 MB per-cell limit; pointers are resolved by the
-- saver against the configured R2 bucket.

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
