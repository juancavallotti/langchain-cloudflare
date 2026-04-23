# langchain-cloudflare

A reference npm-workspaces monorepo for running LangGraph agents on Cloudflare
Workers with durable, resumable state on D1 + R2.

> Written as the companion code for a blog post on pairing LangGraph with
> Cloudflare's native storage primitives. See
> [`docs/architecture.md`](./docs/architecture.md) for the why.

## What's in the box

```
langchain-cloudflare/
├── packages/
│   └── langgraph-checkpoint-cloudflare/   ← the library
│       ├── src/                           ← CloudflareCheckpointSaver
│       └── migrations/                    ← D1 schema (two tables)
├── apps/
│   └── chat/                              ← the sample Worker
│       ├── src/                           ← SSE endpoint + LangGraph agent
│       └── public/                        ← minimal HTML/JS UI
└── docs/
    └── architecture.md                    ← design & rationale
```

### `@langchain-cloudflare/checkpoint`

A `BaseCheckpointSaver` implementation backed by:

- **D1** for the checkpoint index (fast indexed lookup by `thread_id`) and for
  any blob that fits inline
- **R2** for blobs above a configurable threshold (default 500 KB). D1 holds a
  `r2:<key>` pointer, and the saver dereferences it on read transparently

No Durable Objects required, no external database. If you don't want R2 you
can omit the bucket — the saver stays in D1-only mode, which is fine for
short conversations.

### `@langchain-cloudflare/chat`

A Cloudflare Worker that wires the saver into a LangGraph agent calling
OpenAI, with:

- SSE streaming of model tokens to a tiny vanilla-JS chat UI
- A sidebar of resumable threads — each chat is a LangGraph `thread_id`
- Thread list / delete / message-history endpoints
- `OPENAI_API_KEY` as a Worker secret (via `.dev.vars` locally)

## Quick start

```bash
npm install
cd apps/chat
cp .dev.vars.example .dev.vars    # paste your OPENAI_API_KEY
npm run db:migrate                # applies schema to local D1
npm run dev                       # http://localhost:8787
```

Detailed setup (including a remote deploy) is in
[`apps/chat/README.md`](./apps/chat/README.md). Library-only usage is in
[`packages/langgraph-checkpoint-cloudflare/README.md`](./packages/langgraph-checkpoint-cloudflare/README.md).

## Layout decisions

- **npm workspaces, no Turborepo.** The repo is small (one library, one app)
  and the blog post focuses on the checkpointer, not the build system.
- **Library ships TypeScript source.** `main` and `types` point to `src/`, so
  wrangler's esbuild picks it up directly in the monorepo. `npm run build`
  still produces a `dist/` for standalone publishing.
- **Schema lives with the library.** The migration SQL lives in
  `packages/langgraph-checkpoint-cloudflare/migrations/` and is mirrored into
  the chat app's `migrations/` directory (wrangler's migration runner wants
  them alongside `wrangler.toml`). Keep them in sync if you evolve the
  library's schema.

## License

MIT
