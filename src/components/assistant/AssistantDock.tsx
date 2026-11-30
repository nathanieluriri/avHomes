"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { GripVertical, Sparkles } from "lucide-react";
import {
  validateAssistantA2uiMessages,
  type AssistantA2uiActionRequest,
  AssistantAgentId,
  AssistantCapabilities,
  AssistantStoredMessage,
  AssistantThreadDetail,
  AssistantThreadSummary,
} from "@avhomes/contracts";
import { api } from "@/lib/admin/client";
import { AssistantProvider, useAssistant } from "./AssistantProvider";
import { ChatHeader } from "./ChatHeader";
import { Composer } from "./Composer";
import { MessageList } from "./MessageList";
import { ThreadList } from "./ThreadList";
import type { AssistantAction, AssistantProcessor } from "./a2ui/types";
import "./assistant.css";

const subscribeToNothing = () => () => {};
const onClient = () => true;
const onServer = () => false;

function partSurfaces(part: unknown): Array<Record<string, unknown>> {
  const candidate = part as Record<string, unknown>;
  if (candidate.type === "data-a2ui") {
    const data = candidate.data as { messages?: unknown } | undefined;
    return Array.isArray(data?.messages) ? data.messages as Array<Record<string, unknown>> : [];
  }
  if (typeof candidate.type === "string" && candidate.type.startsWith("tool-") && candidate.state === "output-available") {
    const output = candidate.output as { a2uiMessages?: unknown; messages?: unknown } | undefined;
    if (Array.isArray(output?.a2uiMessages)) return output.a2uiMessages as Array<Record<string, unknown>>;
    if (Array.isArray(output?.messages)) return output.messages as Array<Record<string, unknown>>;
  }
  return [];
}

function storedUi(messages: AssistantStoredMessage[]): UIMessage[] {
  return messages.map((message) => ({ id: message.id, role: message.role, parts: message.parts })) as UIMessage[];
}

function ChatSession({
  thread,
  initialMessages,
  capabilities,
  refreshThreads,
  onNew,
  onThreads,
  threadsOpen,
  fullscreen,
  onToggleFullscreen,
  onClose,
}: {
  thread: AssistantThreadSummary;
  initialMessages: UIMessage[];
  capabilities: AssistantCapabilities | null;
  refreshThreads: () => Promise<void>;
  onNew: () => void;
  onThreads: () => void;
  threadsOpen: boolean;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onClose: () => void;
}) {
  const [agentId, setAgentId] = useState<AssistantAgentId>(thread.agentId);
  const actionBridge = useMemo(() => {
    let handler: ((action: AssistantAction) => void) | null = null;
    return {
      // eslint-disable-next-line react-hooks/immutability
      set(next: (action: AssistantAction) => void) { handler = next; },
      fire(action: AssistantAction) { handler?.(action); },
    };
  }, []);
  const [processor, setProcessor] = useState<AssistantProcessor | null>(null);
  const [Renderer, setRenderer] = useState<ComponentType<{ processor: AssistantProcessor }> | null>(null);
  useEffect(() => {
    let active = true;
    void import("./a2ui/A2uiRenderer")
      .then((module) => {
        if (!active) return;
        setProcessor(module.createAssistantProcessor(actionBridge.fire));
        setRenderer(() => module.A2uiRenderer);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [actionBridge]);
  const transport = useMemo(() => new DefaultChatTransport({
    api: "/api/assistant/chat",
    credentials: "same-origin",
    prepareSendMessagesRequest: ({ messages, trigger, messageId }) => {
      const target = messageId ? messages.find((message) => message.id === messageId) : undefined;
      return {
        body: {
          id: thread.id,
          trigger,
          messageId,
          message: trigger === "submit-message" ? messages.at(-1) : target?.role === "user" ? target : undefined,
          agentId,
        },
      };
    },
  }), [thread.id, agentId]);

  const {
    messages,
    setMessages,
    sendMessage,
    regenerate,
    stop,
    status,
    error,
  } = useChat<UIMessage>({
    id: thread.id,
    transport,
    messages: initialMessages,
    throttle: 50,
    onFinish: () => { void refreshThreads(); },
  });

  const processed = useRef(new Map<string, number>());
  useEffect(() => {
    if (!processor) return;
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      message.parts.forEach((part, index) => {
        const surfaces = partSurfaces(part);
        if (surfaces.length === 0) return;
        const key = `${message.id}:${index}`;
        const seen = processed.current.get(key) ?? 0;
        if (surfaces.length <= seen) return;
        const checked = validateAssistantA2uiMessages(surfaces.slice(seen));
        if (checked.ok) processor.processMessages(checked.messages);
        else console.warn("[assistant-a2ui]", checked.error);
        processed.current.set(key, surfaces.length);
      });
    }
  }, [messages, processor]);

  actionBridge.set((action) => {
    if (!processor) return;
    const request: AssistantA2uiActionRequest = {
      message: {
        version: "1.0",
        action: {
          name: action.name,
          surfaceId: action.surfaceId,
          sourceComponentId: action.sourceComponentId,
          timestamp: action.timestamp,
          context: action.context,
        },
      },
      dataModel: processor.getRendererDataModel(),
      threadId: thread.id,
    };
    void api.post<{ message: AssistantStoredMessage; a2uiMessages: Array<Record<string, unknown>> }>("/assistant/a2ui/action", request)
      .then((result) => {
        const checked = validateAssistantA2uiMessages(result.a2uiMessages);
        if (checked.ok) processor?.processMessages(checked.messages);
        setMessages((current) => [...current, storedUi([result.message])[0] as UIMessage]);
      })
      .catch(() => {
        processor?.processMessages([{
          version: "1.0",
          createSurface: {
            surfaceId: `error-${crypto.randomUUID()}`,
            catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
            components: [{
              id: "root",
              component: "ResultCard",
              "@catalogId": "https://avhomesltd.com/a2ui/catalog/v1.json",
              title: "Action failed",
              status: "error",
              body: "The server could not complete that action. Please try again.",
            }],
          },
        }]);
      });
  });

  const busy = status === "submitted" || status === "streaming";
  function retryLastTurn() {
    const last = messages.at(-1);
    if (!last) return;
    void regenerate({ messageId: last.id });
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ChatHeader
        title={thread.title}
        agentId={agentId}
        capabilities={capabilities}
        onAgentChange={setAgentId}
        onNew={onNew}
        onThreads={onThreads}
        threadsOpen={threadsOpen}
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onClose={onClose}
      />
      {capabilities && !capabilities.modelReady ? <p className="bg-amber-50 px-3 py-2 text-[11px] text-amber-800">AI is not configured in this deployment.</p> : null}
      <MessageList messages={messages} status={status}>
        {processor && Renderer ? <Renderer processor={processor} /> : null}
      </MessageList>
      {error ? <div className="flex items-center justify-between gap-2 bg-red-50 px-3 py-2 text-[11px] text-red-700"><span>Something went wrong.</span><button type="button" className="font-semibold" onClick={retryLastTurn}>Retry</button></div> : null}
      <Composer
        draftKey={`assistant:input:${thread.id}`}
        capabilities={capabilities}
        busy={busy}
        onSend={(text) => void sendMessage({ text })}
        onStop={stop}
      />
    </div>
  );
}

function ThreadChat({
  thread,
  capabilities,
  refreshThreads,
  onNew,
  onThreads,
  threadsOpen,
  fullscreen,
  onToggleFullscreen,
  onClose,
}: {
  thread: AssistantThreadSummary;
  capabilities: AssistantCapabilities | null;
  refreshThreads: () => Promise<void>;
  onNew: () => void;
  onThreads: () => void;
  threadsOpen: boolean;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onClose: () => void;
}) {
  const [state, setState] = useState<{ id: string; messages: UIMessage[] | null; error: string | null }>({
    id: thread.id,
    messages: null,
    error: null,
  });

  useEffect(() => {
    let active = true;
    void api.get<{ thread: AssistantThreadDetail }>(`/assistant/threads/${encodeURIComponent(thread.id)}`)
      .then((result) => { if (active) setState({ id: thread.id, messages: storedUi(result.thread.messages), error: null }); })
      .catch((err: unknown) => { if (active) setState({ id: thread.id, messages: null, error: err instanceof Error ? err.message : "The conversation could not load." }); });
    return () => { active = false; };
  }, [thread.id]);

  const messages = state.id === thread.id ? state.messages : null;
  const error = state.id === thread.id ? state.error : null;
  if (!messages) return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ChatHeader title={thread.title} agentId={thread.agentId} capabilities={capabilities} onAgentChange={() => {}} onNew={onNew} onThreads={onThreads} threadsOpen={threadsOpen} fullscreen={fullscreen} onToggleFullscreen={onToggleFullscreen} onClose={onClose} />
      {error
        ? <p role="alert" className="p-4 text-[12px] text-red-600">{error}</p>
        : <div className="grid flex-1 place-items-center text-[12px] text-slate-400">Loading conversation…</div>}
    </div>
  );
  return <ChatSession key={thread.id} thread={thread} initialMessages={messages} capabilities={capabilities} refreshThreads={refreshThreads} onNew={onNew} onThreads={onThreads} threadsOpen={threadsOpen} fullscreen={fullscreen} onToggleFullscreen={onToggleFullscreen} onClose={onClose} />;
}

function DockInner() {
  const assistant = useAssistant();
  const setOpen = assistant.setOpen;
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [width, setWidth] = useState(() => typeof window === "undefined" ? 460 : Number(localStorage.getItem("assistant:width")) || 460);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !assistant.open || event.defaultPrevented) return;
      if (threadsOpen) setThreadsOpen(false);
      else if (fullscreen) setFullscreen(false);
      else setOpen(false);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [assistant.open, fullscreen, setOpen, threadsOpen]);

  function resize(event: React.PointerEvent) {
    const startX = event.clientX;
    const startWidth = width;
    const move = (moveEvent: PointerEvent) => {
      const next = Math.max(340, Math.min(760, startWidth + startX - moveEvent.clientX));
      setWidth(next);
      localStorage.setItem("assistant:width", String(next));
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
  }

  const newChat = () => void assistant.newChat(assistant.activeThread?.agentId ?? "general");
  const toggleThreads = () => setThreadsOpen((current) => !current);
  const toggleFullscreen = () => setFullscreen((current) => !current);

  return (
    <div className="assistant-dock pointer-events-none fixed inset-0 z-[92] flex flex-col items-end justify-end p-3 sm:p-4">
      {assistant.open ? (
        <section
          id="assistant-panel"
          role="dialog"
          aria-label="AV Homes assistant"
          className={`assistant-panel pointer-events-auto relative flex min-h-0 flex-col overflow-hidden rounded-xl border border-mist-200 bg-white shadow-pop ${fullscreen ? "assistant-panel--fullscreen" : ""}`}
          style={fullscreen ? undefined : { width: `min(${width + (threadsOpen ? 240 : 0)}px, calc(100vw - 1.5rem))`, height: "min(760px, calc(100dvh - 5.5rem))" }}
        >
          {!fullscreen && <button type="button" aria-label="Resize assistant; use left and right arrow keys" title="Resize assistant" className="assistant-resize" onPointerDown={resize} onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            setWidth((current) => {
              const next = Math.max(340, Math.min(760, current + (event.key === "ArrowLeft" ? 20 : -20)));
              localStorage.setItem("assistant:width", String(next));
              return next;
            });
          }}><GripVertical className="h-4 w-4" aria-hidden="true" /></button>}
          <div className="assistant-layout">
            {threadsOpen && (
              <ThreadList threads={assistant.threads} activeId={assistant.activeThreadId} onSelect={assistant.selectThread} onNew={newChat} onClose={() => setThreadsOpen(false)} />
            )}
            <div className="assistant-chat">
              {assistant.activeThread ? (
                <ThreadChat thread={assistant.activeThread} capabilities={assistant.capabilities} refreshThreads={assistant.refreshThreads} onNew={newChat} onThreads={toggleThreads} threadsOpen={threadsOpen} fullscreen={fullscreen} onToggleFullscreen={toggleFullscreen} onClose={() => assistant.setOpen(false)} />
              ) : (
                <div className="flex min-h-0 flex-1 flex-col">
                  <ChatHeader title="New conversation" agentId="general" capabilities={assistant.capabilities} onAgentChange={() => {}} onNew={newChat} onThreads={toggleThreads} threadsOpen={threadsOpen} fullscreen={fullscreen} onToggleFullscreen={toggleFullscreen} onClose={() => assistant.setOpen(false)} />
                  <div className="grid flex-1 place-items-center p-6 text-center">
                    <div>
                      <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-wine-50 text-wine-700"><Sparkles className="h-6 w-6" /></div>
                      <h2 className="mt-4 text-[22px] font-semibold tracking-[-0.02em] text-plum-950">What should we do today?</h2>
                      <p className="mx-auto mt-2 max-w-xs text-[13px] leading-relaxed text-slate-500">Ask a question, find a record, or start a listing. I only use the access you already have.</p>
                      <button type="button" className="a2ui-primary-button mt-5" onClick={newChat}>Start a conversation</button>
                      {assistant.error ? <p className="mt-3 text-[11px] text-red-600">{assistant.error}</p> : null}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>
      ) : null}
      <button
        type="button"
        aria-label={assistant.open ? "Close assistant" : "Open AV Homes assistant"}
        aria-expanded={assistant.open}
        aria-controls={assistant.open ? "assistant-panel" : undefined}
        title={assistant.open ? "Close assistant" : "Open AV Homes assistant"}
        className={`assistant-launcher pointer-events-auto mt-3 h-12 w-12 shrink-0 place-items-center rounded-full bg-wine-600 text-white shadow-pop transition-transform hover:scale-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-wine-600 ${assistant.open ? (fullscreen ? "hidden" : "hidden sm:grid") : "grid"}`}
        onClick={() => assistant.setOpen(!assistant.open)}
      >
        <Sparkles className="h-5 w-5" aria-hidden="true" />
      </button>
    </div>
  );
}

export function AssistantDock() {
  const hydrated = useSyncExternalStore(subscribeToNothing, onClient, onServer);
  if (!hydrated) return null;
  return createPortal(
    <AssistantProvider><DockInner /></AssistantProvider>,
    document.body,
  );
}
