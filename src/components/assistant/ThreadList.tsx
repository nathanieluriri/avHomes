"use client";

import { useMemo, useState } from "react";
import { MessageSquare, Plus, Search, X } from "lucide-react";
import type { AssistantThreadSummary } from "@avhomes/contracts";

function groupFor(at: number): string {
  const now = new Date();
  const date = new Date(at);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((start - day) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days <= 7) return "Last 7 days";
  if (days <= 30) return "Last 30 days";
  return "Older";
}

export function ThreadList({
  threads,
  activeId,
  onSelect,
  onNew,
  onClose,
}: {
  threads: AssistantThreadSummary[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const groups = useMemo(() => {
    const filtered = threads.filter((thread) => thread.title.toLowerCase().includes(query.toLowerCase()));
    const map = new Map<string, AssistantThreadSummary[]>();
    for (const thread of filtered) {
      const group = groupFor(thread.updatedAt);
      map.set(group, [...(map.get(group) ?? []), thread]);
    }
    return [...map.entries()];
  }, [threads, query]);

  return (
    <aside id="assistant-conversations" className="assistant-threads" aria-label="Conversations">
      <div className="flex items-center gap-2 border-b border-mist-200 p-3">
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-mist-200 bg-white px-2.5 py-2">
          <Search className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
          <input aria-label="Search conversations" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search threads" className="min-w-0 flex-1 bg-transparent text-[12px] outline-none" />
        </div>
        <button type="button" className="assistant-icon-button assistant-tooltip assistant-tooltip--end" aria-label="New conversation" data-tooltip="New conversation" onClick={onNew}><Plus className="h-4 w-4" aria-hidden="true" /></button>
        <button type="button" className="assistant-icon-button assistant-tooltip assistant-tooltip--end" aria-label="Close conversations" data-tooltip="Close conversations" onClick={onClose}><X className="h-4 w-4" aria-hidden="true" /></button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {groups.length === 0 ? <p className="px-3 py-8 text-center text-[12px] text-slate-400">No conversations yet.</p> : null}
        {groups.map(([group, rows]) => (
          <section key={group} className="mb-3">
            <h2 className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">{group}</h2>
            {rows.map((thread) => (
              <button
                type="button"
                key={thread.id}
                onClick={() => onSelect(thread.id)}
                aria-current={thread.id === activeId ? "true" : undefined}
                title={thread.title}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${thread.id === activeId ? "bg-wine-50 text-wine-800" : "hover:bg-mist-50"}`}
              >
                <MessageSquare className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium">{thread.title}</span>
                {thread.active ? <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500" /> : null}
              </button>
            ))}
          </section>
        ))}
      </div>
    </aside>
  );
}
