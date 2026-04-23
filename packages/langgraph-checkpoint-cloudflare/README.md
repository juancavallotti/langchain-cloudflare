# @langchain-cloudflare/checkpoint

A [LangGraph](https://github.com/langchain-ai/langgraphjs) checkpoint saver
backed by **Cloudflare D1** for metadata and small blobs, with optional
**Cloudflare R2** offload for large blobs.

It is a drop-in replacement for `MemorySaver` that survives across Worker
invocations, so a LangGraph thread can be resumed on any subsequent request.

## Why D1 + R2?

- **D1** (SQLite at the edge) is great for small, indexed writes — primary-keyed
  lookups by `thread_id` + `checkpoint_id` are fast, and the relational shape
  maps cleanly to the checkpointer's `list` / `getTuple` / `putWrites`
  semantics. But each column is capped at ~1 MB, so a long conversation or a
  large tool result will eventually fail to persist.
- **R2** (S3-compatible object storage) has no practical size ceiling and is
  cheaper per GB, but it is not queryable — you can only look things up by key.

This saver combines them: D1 keeps the index and any blob that fits inline,
while anything above the configurable threshold (default 500 KB) is written to
R2 and replaced in D1 with a `r2:<object-key>` pointer. On read, pointers are
transparently dereferenced.

## Install

```bash
npm install @langchain-cloudflare/checkpoint \
  @langchain/langgraph-checkpoint @langchain/core
```

## Schema

Apply the migration shipped at
[`migrations/0001_langgraph_checkpoints.sql`](./migrations/0001_langgraph_checkpoints.sql)
to your D1 database. With Wrangler:

```bash
# copy the file into your app's migrations directory, then:
wrangler d1 migrations apply <db-name> --local
wrangler d1 migrations apply <db-name> --remote
```

Two tables are created: `langgraph_checkpoints` and
`langgraph_checkpoint_writes`. If you already use those names for something
else, pass `tableNames` to the constructor.

## Usage

In a Cloudflare Worker (or any environment with D1 and R2 bindings):

```ts
import { CloudflareCheckpointSaver } from "@langchain-cloudflare/checkpoint";

export default {
  async fetch(_req: Request, env: Env) {
    const checkpointer = new CloudflareCheckpointSaver({
      db: env.DB,
      bucket: env.CHECKPOINT_BUCKET, // optional but recommended
    });

    const graph = /* ... build your StateGraph ... */.compile({ checkpointer });

    const result = await graph.invoke(
      { messages: [{ role: "user", content: "hi" }] },
      { configurable: { thread_id: "user-42:conversation-1" } },
    );

    return Response.json(result);
  },
} satisfies ExportedHandler<Env>;
```

### Options

```ts
new CloudflareCheckpointSaver({
  db: env.DB,                            // required: D1Database binding
  bucket: env.CHECKPOINT_BUCKET,         // optional: R2Bucket binding
  r2ThresholdBytes: 500_000,             // default 500 KB
  r2KeyPrefix: "checkpoints/",           // default
  tableNames: {
    checkpoints: "langgraph_checkpoints",
    writes: "langgraph_checkpoint_writes",
  },
  serde: customSerializer,               // optional SerializerProtocol
});
```

If no `bucket` is supplied the saver stays D1-only. That is fine for short
conversations, but a single checkpoint larger than ~1 MB will fail to persist.

## Threading model

`thread_id` is the only identifier the saver cares about. A common pattern is
to compose it from a user id and a conversation id, e.g.
`` `${userId}:${conversationId}` ``, so that deleting a thread does not affect
other users.

## License

MIT
