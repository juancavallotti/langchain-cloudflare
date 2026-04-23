const threadListEl = document.getElementById("thread-list");
const messagesEl = document.getElementById("messages");
const threadTitleEl = document.getElementById("thread-title");
const inputEl = document.getElementById("input");
const sendBtn = document.getElementById("send");
const newBtn = document.getElementById("new-chat");
const deleteBtn = document.getElementById("delete-chat");
const composer = document.getElementById("composer");

let activeThreadId = null;
let streaming = false;

async function loadThreads() {
  const res = await fetch("/api/threads");
  const { threads } = await res.json();
  threadListEl.innerHTML = "";
  for (const t of threads) {
    const li = document.createElement("li");
    li.textContent = t.title;
    li.dataset.id = t.id;
    if (t.id === activeThreadId) li.classList.add("active");
    li.addEventListener("click", () => selectThread(t.id, t.title));
    threadListEl.appendChild(li);
  }
}

async function selectThread(id, title) {
  activeThreadId = id;
  threadTitleEl.textContent = title || "Chat";
  deleteBtn.hidden = false;
  inputEl.disabled = false;
  sendBtn.disabled = false;
  messagesEl.innerHTML = "";
  await loadThreads();
  const res = await fetch(`/api/threads/${id}/messages`);
  const { messages } = await res.json();
  for (const m of messages) appendMessage(m.role, m.content);
}

async function newThread() {
  const res = await fetch("/api/threads", { method: "POST" });
  const { thread } = await res.json();
  await selectThread(thread.id, thread.title);
}

async function deleteThread() {
  if (!activeThreadId) return;
  if (!confirm("Delete this chat and its checkpoints?")) return;
  await fetch(`/api/threads/${activeThreadId}`, { method: "DELETE" });
  activeThreadId = null;
  threadTitleEl.textContent = "Select a chat";
  deleteBtn.hidden = true;
  inputEl.disabled = true;
  sendBtn.disabled = true;
  messagesEl.innerHTML = "";
  await loadThreads();
}

function appendMessage(role, text) {
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  div.textContent = text;
  messagesEl.appendChild(div);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return div;
}

async function sendMessage(text) {
  if (!activeThreadId || streaming) return;
  streaming = true;
  sendBtn.disabled = true;
  inputEl.disabled = true;
  appendMessage("user", text);
  const assistantEl = appendMessage("assistant", "");

  const res = await fetch(`/api/threads/${activeThreadId}/stream`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: text }),
  });

  if (!res.ok || !res.body) {
    assistantEl.textContent = `Error: ${res.status}`;
    streaming = false;
    sendBtn.disabled = false;
    inputEl.disabled = false;
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      if (!frame.startsWith("data: ")) continue;
      const payload = JSON.parse(frame.slice(6));
      if (payload.type === "token") {
        assistantEl.textContent += payload.data;
        messagesEl.scrollTop = messagesEl.scrollHeight;
      } else if (payload.type === "error") {
        assistantEl.textContent = `Error: ${payload.data}`;
      }
    }
  }

  streaming = false;
  sendBtn.disabled = false;
  inputEl.disabled = false;
  inputEl.focus();
  // Title may have been set on the server — refresh the sidebar.
  await loadThreads();
}

composer.addEventListener("submit", (e) => {
  e.preventDefault();
  const text = inputEl.value.trim();
  if (!text) return;
  inputEl.value = "";
  sendMessage(text);
});

inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    composer.requestSubmit();
  }
});

newBtn.addEventListener("click", newThread);
deleteBtn.addEventListener("click", deleteThread);

loadThreads();
