export interface ChatThread {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
}

export class ThreadsRepository {
  constructor(private readonly db: D1Database) {}

  async list(): Promise<ChatThread[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, title, created_at, updated_at
           FROM chat_threads
           ORDER BY updated_at DESC
           LIMIT 100`
      )
      .all<ChatThread>();
    return results;
  }

  async get(id: string): Promise<ChatThread | null> {
    return this.db
      .prepare(
        `SELECT id, title, created_at, updated_at FROM chat_threads WHERE id = ?`
      )
      .bind(id)
      .first<ChatThread>();
  }

  async create(id: string): Promise<ChatThread> {
    const now = Date.now();
    const thread: ChatThread = {
      id,
      title: "New chat",
      created_at: now,
      updated_at: now,
    };
    await this.db
      .prepare(
        `INSERT INTO chat_threads (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`
      )
      .bind(thread.id, thread.title, thread.created_at, thread.updated_at)
      .run();
    return thread;
  }

  async touch(id: string): Promise<void> {
    await this.db
      .prepare(`UPDATE chat_threads SET updated_at = ? WHERE id = ?`)
      .bind(Date.now(), id)
      .run();
  }

  async setTitleIfDefault(id: string, title: string): Promise<void> {
    const trimmed = title.trim().slice(0, 80);
    if (!trimmed) return;
    await this.db
      .prepare(
        `UPDATE chat_threads SET title = ?, updated_at = ?
           WHERE id = ? AND title = 'New chat'`
      )
      .bind(trimmed, Date.now(), id)
      .run();
  }

  async delete(id: string): Promise<void> {
    await this.db
      .prepare(`DELETE FROM chat_threads WHERE id = ?`)
      .bind(id)
      .run();
  }
}
