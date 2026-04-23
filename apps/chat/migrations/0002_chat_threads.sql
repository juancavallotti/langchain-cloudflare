-- Thread metadata table used by the sample app to list resumable chats.
-- The actual conversation state lives in the LangGraph checkpoint tables,
-- keyed by `thread_id`. We only keep the human-facing title and timestamps
-- here so the UI can render a sidebar without scanning checkpoint blobs.

CREATE TABLE IF NOT EXISTS chat_threads (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL DEFAULT 'New chat',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_threads_updated_at
  ON chat_threads (updated_at DESC);
