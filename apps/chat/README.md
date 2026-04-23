# @langchain-cloudflare/chat

A tiny Cloudflare Worker that puts together the pieces this repo is about:

- A LangGraph graph (one node: call OpenAI) compiled with
  `CloudflareCheckpointSaver` from
  [`@langchain-cloudflare/checkpoint`](../../packages/langgraph-checkpoint-cloudflare)
- D1 for the checkpoint index and small blobs, R2 for anything above 500 KB
- SSE streaming of model tokens back to a minimal HTML/JS UI
- A sidebar of resumable threads — each `thread_id` maps 1:1 to a LangGraph
  checkpoint, so reopening a chat simply re-runs the graph with the same id

## Prerequisites

- Node 20+
- A Cloudflare account and `wrangler` authenticated (`wrangler login`) if you
  want to deploy. Local dev works without that.
- An OpenAI API key

## Setup

From the repo root:

```bash
npm install
```

Then in `apps/chat/`:

```bash
cp .dev.vars.example .dev.vars
# edit .dev.vars and paste your OPENAI_API_KEY
```

### Create the D1 database (local-only is fine)

```bash
npm run db:create   # one-time, to get a database_id for wrangler.toml
```

Paste the returned `database_id` into `wrangler.toml`. For **purely local** dev
you can skip `db:create` — wrangler will use a local SQLite file — but you
still need the binding name in `wrangler.toml` to match (`DB`).

Apply migrations:

```bash
npm run db:migrate            # local SQLite (wrangler dev)
# or, when you're ready to deploy:
npm run db:migrate:remote
```

### R2 bucket

For local dev, `wrangler dev` backs the `CHECKPOINT_BUCKET` binding with a
local simulator — no action needed. For remote:

```bash
npm run r2:create
```

## Run

```bash
npm run dev
```

Open http://localhost:8787 and start chatting. Click **+ New** to create a
thread; previous threads in the sidebar are fully resumable — the full
`BaseMessage[]` is reconstructed from the last D1 checkpoint.

## How the pieces connect

```
Browser ──SSE──▶ Worker fetch handler (src/index.ts)
                     │
                     ├── ThreadsRepository ──▶ D1 (chat_threads table)
                     │
                     └── buildChatGraph()
                            │
                            ▼
                      LangGraph StateGraph
                            │
                            ▼
                  CloudflareCheckpointSaver
                            │
                   ┌────────┴─────────┐
                   ▼                  ▼
                 D1                   R2
       (index + small blobs)   (blobs > 500 KB)
```

- `src/index.ts` is the HTTP router: `GET /api/threads`, `POST /api/threads`,
  `GET /api/threads/:id/messages`, `DELETE /api/threads/:id`, and the SSE
  `POST /api/threads/:id/stream`.
- `src/agent.ts` builds the LangGraph. The state is a single `messages`
  annotation with a trimming reducer that caps history at 40 turns to keep
  checkpoints small (R2 offload takes over if you bump this).
- `src/threads.ts` is a thin D1 repo for the `chat_threads` table. That table
  exists purely so the sidebar can list chats with titles and timestamps —
  it's metadata *about* threads, while the actual state lives in the
  checkpoint tables owned by the library.

## Endpoints

| Method | Path                                | Purpose                                  |
| ------ | ----------------------------------- | ---------------------------------------- |
| GET    | `/`                                 | Static HTML UI                           |
| GET    | `/api/threads`                      | List threads (newest first)              |
| POST   | `/api/threads`                      | Create a new thread                      |
| GET    | `/api/threads/:id/messages`         | Load full conversation from checkpoint   |
| POST   | `/api/threads/:id/stream`           | Send a message; response is SSE          |
| DELETE | `/api/threads/:id`                  | Delete thread metadata **and** its checkpoints (including R2 objects) |

### SSE event format

Each frame is `data: <json>\n\n`. Types:

- `{ "type": "start" }` — stream opened
- `{ "type": "token", "data": "…" }` — model token delta
- `{ "type": "end", "data": { "content": "…" } }` — full assistant message
- `{ "type": "error", "data": "…" }` — terminal error

## Deploy

```bash
wrangler secret put OPENAI_API_KEY
npm run db:migrate:remote
npm run r2:create
wrangler deploy
```
