"use client";

import { List, Plus, X } from "lucide-react";
import type { AssistantAgentId, AssistantCapabilities } from "@avhomes/contracts";

export function ChatHeader({
  title,
  agentId,
  capabilities,
  onAgentChange,
  onNew,
  onThreads,
  onClose,
}: {
  title: string;
  agentId: AssistantAgentId;
  capabilities: AssistantCapabilities | null;
  onAgentChange: (agentId: AssistantAgentId) => void;
  onNew: () => void;
  onThreads: () => void;
  onClose: () => void;
}) {
  return (
    <header className="assistant-header">
      <button type="button" className="assistant-icon-button" aria-label="Show threads" onClick={onThreads}>
        <List className="h-4 w-4" aria-hidden="true" />
      </button>
      <div className="min-w-0 flex-1">
        <select
          aria-label="Assistant agent"
          className="w-full cursor-pointer truncate bg-transparent text-[13px] font-semibold text-plum-950 outline-none"
          value={agentId}
          onChange={(event) => onAgentChange(event.target.value as AssistantAgentId)}
        >
          {(capabilities?.agents ?? []).map((agent) => <option key={agent.id} value={agent.id}>{agent.label}</option>)}
        </select>
        <p className="truncate text-[11px] text-slate-400">{title}</p>
      </div>
      <button type="button" className="assistant-icon-button" aria-label="New conversation" onClick={onNew}>
        <Plus className="h-4 w-4" aria-hidden="true" />
      </button>
      <button type="button" className="assistant-icon-button" aria-label="Close assistant" onClick={onClose}>
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </header>
  );
}
