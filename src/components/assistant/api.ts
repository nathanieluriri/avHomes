import type { AssistantChat, AssistantEvent, AssistantMessage, AssistantUsage, Role } from "@avhomes/contracts";
import { ApiError, api, apiFetch } from "@/lib/admin/client";

export interface AssistantAsk {
  chatId: string | null;
  question: string;
  quote: string | null;
  page: { path?: string; screen?: string; text?: string };
}

async function ask(body: AssistantAsk, signal: AbortSignal, onEvent: (event: AssistantEvent) => void): Promise<void> {
  const res = await fetch("/api/assistant/ask", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) throw new ApiError(res.status, await res.json().catch(() => ({ error: "internal" })));
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let waiting = "";
  for (;;) {
    const { done, value } = await reader.read();
    waiting += decoder.decode(value, { stream: !done });
    const lines = waiting.split("\n");
    waiting = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line) as AssistantEvent);
    if (done) return;
  }
}

export const assistantApi = {
  usage: () => apiFetch<{ usage: AssistantUsage; role: Role }>("/assistant/usage"),
  chats: async (signal?: AbortSignal) => (await api.get<{ chats: AssistantChat[] }>("/assistant/chats", signal)).chats,
  chat: (id: string) => api.get<{ chat: AssistantChat; messages: AssistantMessage[] }>(`/assistant/chats/${encodeURIComponent(id)}`),
  remove: (id: string) => apiFetch<{ ok: true }>(`/assistant/chats/${encodeURIComponent(id)}`, { method: "DELETE" }),
  rate: (id: string, rating: AssistantMessage["rating"], reason?: string) =>
    apiFetch<{ ok: true }>(`/assistant/messages/${encodeURIComponent(id)}/rating`, { method: "PUT", body: { rating, reason } }),
  ask,
};
