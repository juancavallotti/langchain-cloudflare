# Architecture & Rationale

This repo is the reference implementation behind a blog post on running
LangGraph agents on Cloudflare Workers with durable, resumable state. The
short version: **D1 is great at indexing, R2 is great at storing bytes, and
LangGraph's checkpointer contract fits both.**

## The problem

A chat agent has per-thread state that has to survive across requests:

- The rolling message history
- Pending tool writes and intermediate channel values LangGraph uses to resume
  a graph mid-execution

On a traditional server you'd use Redis or Postgres. On Cloudflare Workers
those are available but awkward (HTTP connections, cost), while the
platform already ships two native primitives:

- **D1** — SQLite-compatible database, single-digit-millisecond reads
  co-located with the Worker. But every cell is capped at ~1 MB, and the whole
  database has a soft size limit per DB.
- **R2** — S3-compatible object storage, no per-object size ceiling, cheap per
  GB, but not queryable — you only get `put`/`get`/`delete` by key.

Neither alone is a perfect fit for checkpoints:

- D1 alone breaks as soon as a single checkpoint (full message history,
  large tool output, image annotation) crosses 1 MB.
- R2 alone can't answer "give me the latest checkpoint for `thread_id = X`"
  without maintaining an index outside R2.

## The design

`CloudflareCheckpointSaver` implements LangGraph's `BaseCheckpointSaver`
contract on top of both:

```
          ┌─────────────────────────────────────────────┐
          │ LangGraph runtime                           │
          │   graph.invoke / streamEvents / resume      │
          └───────────┬─────────────────────────────────┘
                      │ put / putWrites / getTuple / list / deleteThread
                      ▼
          ┌─────────────────────────────────────────────┐
          │ CloudflareCheckpointSaver                   │
          └───────┬───────────────────────┬─────────────┘
                  │                       │
       primary key + small blob     blob > threshold
                  ▼                       ▼
          ┌─────────────┐         ┌────────────────┐
          │     D1      │         │       R2       │
          │  (SQLite)   │         │ (object store) │
          └─────────────┘         └────────────────┘
          index + payload         big payload,
          (or pointer)            D1 row holds `r2:<key>`
```

### Write path (`put` / `putWrites`)

1. The runtime hands the saver a serialized checkpoint or write blob.
2. The saver checks the blob length. If it's below `r2ThresholdBytes`
   (default 500 KB) it goes inline in the D1 TEXT column.
3. Above the threshold, the blob is `PUT` to R2 under a deterministic key
   derived from `{thread_id, checkpoint_id, ...}`, and the D1 column holds an
   `r2:<key>` pointer instead of the bytes.
4. The D1 row upserts by `(thread_id, checkpoint_ns, checkpoint_id)`, which is
   the primary key — so retries are idempotent.

### Read path (`getTuple` / `list`)

1. Query D1 by `thread_id` (`+ checkpoint_id` if pinned, otherwise
   `ORDER BY checkpoint_id DESC LIMIT 1`).
2. For each TEXT column, check the `r2:` prefix. If present, fetch the object
   from R2; otherwise the bytes are the payload.
3. Deserialize with the configured `SerializerProtocol` and return the
   `CheckpointTuple`.

### Delete path (`deleteThread`)

Fetch the D1 rows first to collect any `r2:` pointers, delete the D1 rows,
then delete the R2 objects. If the Worker crashes between those two steps,
R2 has orphans but no correctness issue — the next thread with the same id
re-writes them. A periodic sweeper reading pointers and comparing with
`listAll` would fix it; the sample app doesn't ship one.

## Why not one or the other?

| Option          | Fast lookup by thread | Unbounded blobs | Single cost |
| --------------- | --------------------- | --------------- | ----------- |
| D1 only         | ✅                    | ❌ (1 MB cap)    | Low         |
| R2 only         | ❌ (needs secondary index) | ✅          | Low         |
| **D1 + R2**     | ✅                    | ✅               | Low         |
| Durable Objects | ✅ (with code)        | ~               | Higher      |
| External DB     | ✅                    | ✅               | Network cost + ops |

Durable Objects are the other sensible choice — one DO per thread gives you
serializable state for free. The tradeoff is ergonomics: DOs require a
different programming model (class + alarms + storage API) and the
LangGraph contract maps less cleanly, because `list()` across threads needs
a separate index anyway. The D1+R2 approach stays inside the familiar
relational model while using R2 purely as a blob escape hatch.

## Threading model

`thread_id` is the only identifier the checkpointer cares about. We compose
it from meaningful keys so deletions stay scoped:

- A single-user demo: `thread_id = conversation-uuid`
- Multi-tenant: `thread_id = ${userId}:${conversationId}`

`deleteThread` wipes every row with that exact `thread_id`, across both
tables and both stores, so scoping it by user id prevents cross-tenant
damage if a client sends the wrong id.

## Why we keep a separate `chat_threads` table

The checkpoint tables are opaque from the UI's perspective — every row is a
serialized graph state. Listing "my chats" without decoding those blobs needs
metadata: title, created_at, updated_at.

The sample app keeps that in a tiny `chat_threads` table and treats the
checkpoint tables as append-only state owned by the library. The two stay
in sync because:

- Creating a thread inserts into `chat_threads`
- The first checkpoint for that thread is written by the graph on its first
  turn
- Deleting calls `saver.deleteThread(id)` **and** removes the row from
  `chat_threads`

If you want a simpler demo without the extra table, you can list threads by
running `SELECT DISTINCT thread_id FROM langgraph_checkpoints` — you just
lose titles and updated_at ordering.

## Streaming tokens with SSE

LangGraph exposes `graph.streamEvents(..., { version: "v2" })` which emits
fine-grained events including `on_chat_model_stream` for every model token
chunk. The Worker maps those to SSE frames:

```
data: {"type":"token","data":"Hello"}

data: {"type":"token","data":", world"}

data: {"type":"end","data":{"content":"Hello, world"}}

```

This keeps the transport trivial (plain text, no WebSocket handshake) and
works everywhere `fetch` + `ReadableStream` is available.

## Trade-offs to be aware of

- **Eventual consistency on writes across tables.** `put` writes the
  checkpoint; `putWrites` writes pending writes for the next step. Both go
  through D1 UPSERTs but are separate operations. LangGraph's contract
  tolerates this — it re-reads before each step — but don't assume
  transactional semantics across them.
- **R2 is eventually consistent on deletes.** Immediately re-reading a
  deleted pointer is safe (the D1 pointer is gone), but `list()` against
  R2 keys right after delete can still show the key. We never rely on
  `list()` against R2 in the hot path.
- **D1 batch API isn't used.** We issue per-row upserts. For high write rates
  you'd batch with `d1.batch(...)`. The sample app is single-turn so this
  doesn't matter.
- **Checkpoints grow with the conversation.** The state reducer in
  `src/agent.ts` trims the `messages` array to the last 40 turns. Without a
  trim, a 200-turn thread will hit the R2 threshold and start offloading —
  which is fine, just slower on cold reads.

## Extending this

- **Tools and multi-node graphs.** The saver doesn't care what's in the
  state. Adding tool-calling nodes, subgraphs, or custom channels needs no
  saver changes.
- **Human-in-the-loop.** LangGraph supports `interrupt()` out of the box.
  The saver persists the pending state as usual; resuming re-runs from the
  last checkpoint.
- **Per-tenant isolation.** Set `r2KeyPrefix: \`tenants/${tenantId}/\`` to
  sandbox R2 keys per tenant. D1 rows are already scoped by `thread_id`.
