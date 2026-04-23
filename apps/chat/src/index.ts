import { CloudflareCheckpointSaver } from "@langchain-cloudflare/checkpoint";
import { HumanMessage, AIMessage } from "@langchain/core/messages";
import type { BaseMessage } from "@langchain/core/messages";
import { buildChatGraph } from "./agent.js";
import { ThreadsRepository } from "./threads.js";

type Role = "user" | "assistant" | "system" | "tool";

interface MessageView {
  role: Role;
  content: string;
}

function messageView(msg: BaseMessage): MessageView | null {
  const type = msg.getType();
  const role: Role | null =
    type === "human" ? "user"
      : type === "ai" ? "assistant"
      : type === "system" ? "system"
      : type === "tool" ? "tool"
      : null;
  if (!role) return null;
  const content = typeof msg.content === "string"
    ? msg.content
    : msg.content.map((c) => ("text" in c ? c.text : "")).join("");
  return { role, content };
}

function json(data: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
}

function notFound(): Response {
  return new Response("not found", { status: 404 });
}

function randomId(): string {
  return crypto.randomUUID();
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url, path);
      } catch (err) {
        const message = err instanceof Error ? err.message : "unknown error";
        return json({ error: message }, { status: 500 });
      }
    }

    // Fall back to static assets for everything else (HTML, JS, CSS).
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;

async function handleApi(
  request: Request,
  env: Env,
  url: URL,
  path: string
): Promise<Response> {
  const threads = new ThreadsRepository(env.DB);

  // GET /api/threads
  if (path === "/api/threads" && request.method === "GET") {
    return json({ threads: await threads.list() });
  }

  // POST /api/threads — create a new empty thread
  if (path === "/api/threads" && request.method === "POST") {
    const thread = await threads.create(randomId());
    return json({ thread });
  }

  // /api/threads/:id[/...]
  const threadMatch = path.match(/^\/api\/threads\/([^/]+)(\/[^?]*)?$/);
  if (!threadMatch) return notFound();
  const threadId = threadMatch[1]!;
  const sub = threadMatch[2] ?? "";

  if (sub === "" && request.method === "DELETE") {
    const saver = makeSaver(env);
    await saver.deleteThread(threadId);
    await threads.delete(threadId);
    return json({ ok: true });
  }

  if (sub === "/messages" && request.method === "GET") {
    return json({ messages: await loadMessages(env, threadId) });
  }

  if (sub === "/stream" && request.method === "POST") {
    const body = (await request.json()) as { message?: string };
    const message = body.message?.trim();
    if (!message) return json({ error: "message is required" }, { status: 400 });
    if (!(await threads.get(threadId))) {
      return json({ error: "thread not found" }, { status: 404 });
    }
    return streamTurn(env, threadId, message, threads);
  }

  return notFound();
}

function makeSaver(env: Env) {
  return new CloudflareCheckpointSaver({
    db: env.DB,
    bucket: env.CHECKPOINT_BUCKET,
  });
}

async function loadMessages(env: Env, threadId: string): Promise<MessageView[]> {
  const saver = makeSaver(env);
  const tuple = await saver.getTuple({ configurable: { thread_id: threadId } });
  if (!tuple) return [];
  const raw = (tuple.checkpoint.channel_values?.messages ?? []) as BaseMessage[];
  return raw.map(messageView).filter((m): m is MessageView => m !== null);
}

function streamTurn(
  env: Env,
  threadId: string,
  message: string,
  threads: ThreadsRepository
): Response {
  if (!env.OPENAI_API_KEY) {
    return json({ error: "OPENAI_API_KEY not configured" }, { status: 500 });
  }

  const saver = makeSaver(env);
  const graph = buildChatGraph(env.OPENAI_API_KEY, saver);
  const encoder = new TextEncoder();

  const readable = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (payload: object) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));

      send({ type: "start" });

      let fullText = "";
      try {
        // Title the thread from the first user message, best-effort.
        await threads.setTitleIfDefault(threadId, message);

        const events = graph.streamEvents(
          { messages: [new HumanMessage(message)] },
          { configurable: { thread_id: threadId }, version: "v2" }
        );

        for await (const event of events) {
          if (event.event === "on_chat_model_stream") {
            const chunk = event.data?.chunk as AIMessage | undefined;
            if (!chunk) continue;
            const delta = typeof chunk.content === "string"
              ? chunk.content
              : chunk.content.map((c) => ("text" in c ? c.text : "")).join("");
            if (delta) {
              fullText += delta;
              send({ type: "token", data: delta });
            }
          }
        }

        await threads.touch(threadId);
        send({ type: "end", data: { content: fullText } });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "stream error";
        send({ type: "error", data: msg });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(readable, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}
