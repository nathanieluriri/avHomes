"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { AssistantAgentId, AssistantCapabilities, AssistantThreadSummary } from "@avhomes/contracts";
import { api } from "@/lib/admin/client";

interface AssistantState {
  open: boolean;
  setOpen: (open: boolean) => void;
  threads: AssistantThreadSummary[];
  activeThreadId: string | null;
  activeThread: AssistantThreadSummary | null;
  capabilities: AssistantCapabilities | null;
  loading: boolean;
  error: string | null;
  refreshThreads: () => Promise<void>;
  newChat: (agentId?: AssistantAgentId) => Promise<void>;
  selectThread: (threadId: string) => void;
}

const AssistantContext = createContext<AssistantState | null>(null);

export function AssistantProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [threads, setThreads] = useState<AssistantThreadSummary[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<AssistantCapabilities | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refreshThreads = useCallback(async () => {
    const result = await api.get<{ threads: AssistantThreadSummary[] }>("/assistant/threads");
    setThreads(result.threads);
    setActiveThreadId((current) => current ?? result.threads[0]?.id ?? null);
  }, []);

  useEffect(() => {
    let active = true;
    void Promise.all([
      api.get<AssistantCapabilities>("/assistant/capabilities"),
      api.get<{ threads: AssistantThreadSummary[] }>("/assistant/threads"),
    ])
      .then(([caps, result]) => {
        if (!active) return;
        setCapabilities(caps);
        setThreads(result.threads);
        setActiveThreadId((current) => current ?? result.threads[0]?.id ?? null);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : "The assistant could not load.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const newChat = useCallback(async (agentId?: AssistantAgentId) => {
    const result = await api.post<{ thread: AssistantThreadSummary }>("/assistant/threads", { agentId });
    setThreads((current) => [result.thread, ...current.filter((thread) => thread.id !== result.thread.id)]);
    setActiveThreadId(result.thread.id);
    setOpen(true);
  }, []);

  const value = useMemo<AssistantState>(() => ({
    open,
    setOpen,
    threads,
    activeThreadId,
    activeThread: threads.find((thread) => thread.id === activeThreadId) ?? null,
    capabilities,
    loading,
    error,
    refreshThreads,
    newChat,
    selectThread: setActiveThreadId,
  }), [open, threads, activeThreadId, capabilities, loading, error, refreshThreads, newChat]);

  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>;
}

export function useAssistant(): AssistantState {
  const value = useContext(AssistantContext);
  if (!value) throw new Error("useAssistant must be used inside AssistantProvider");
  return value;
}
