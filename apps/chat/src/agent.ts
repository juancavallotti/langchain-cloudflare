import { Annotation, StateGraph, messagesStateReducer } from "@langchain/langgraph";
import type { BaseMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";

// Keep the last N messages in the checkpoint. The raw checkpoint is the source
// of truth for conversation state, so trimming here also trims what shows up in
// the UI. 40 turns is plenty for a demo; bump or remove if you have R2 offload
// configured and don't mind larger blobs.
const MAX_MESSAGES = 40;

function trimmedMessagesReducer(
  existing: BaseMessage[],
  update: Parameters<typeof messagesStateReducer>[1]
): BaseMessage[] {
  const merged = messagesStateReducer(existing, update);
  if (merged.length <= MAX_MESSAGES) return merged;
  return merged.slice(-MAX_MESSAGES);
}

export const ChatStateAnnotation = Annotation.Root({
  messages: Annotation<BaseMessage[]>({
    reducer: trimmedMessagesReducer,
    default: () => [],
  }),
});

export type ChatState = typeof ChatStateAnnotation.State;

const SYSTEM_PROMPT =
  "You are a concise, helpful assistant. Answer in plain prose. If the user asks " +
  "a follow-up, use the prior turns for context.";

export function buildChatGraph(apiKey: string, checkpointer: BaseCheckpointSaver) {
  const model = new ChatOpenAI({
    model: "gpt-4o-mini",
    apiKey,
    streaming: true,
  });

  const chatNode = async (state: ChatState) => {
    const response = await model.invoke([
      { role: "system", content: SYSTEM_PROMPT },
      ...state.messages,
    ]);
    return { messages: [response] };
  };

  return new StateGraph(ChatStateAnnotation)
    .addNode("chat", chatNode)
    .addEdge("__start__", "chat")
    .addEdge("chat", "__end__")
    .compile({ checkpointer });
}
