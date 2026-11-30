"use client";

import { List, Maximize2, Minimize2, Plus, X } from "lucide-react";
import type { AssistantAgentId, AssistantCapabilities } from "@avhomes/contracts";

export function ChatHeader({
  title,
  agentId,
  capabilities,
  onAgentChange,
  onNew,
  onThreads,
  threadsOpen,
  fullscreen,
  onToggleFullscreen,
  onClose,
}: {
  title: string;
  agentId: AssistantAgentId;
  capabilities: AssistantCapabilities | null;
  onAgentChange: (agentId: AssistantAgentId) => void;
  onNew: () => void;
  onThreads: () => void;
  threadsOpen: boolean;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onClose: () => void;
}) {
  return (
    <header className="assistant-header">
      <button type="button" className="assistant-icon-button assistant-tooltip assistant-tooltip--start" aria-label={threadsOpen ? "Hide conversations" : "Show conversations"} data-tooltip={threadsOpen ? "Hide conversations" : "Show conversations"} aria-expanded={threadsOpen} aria-controls={threadsOpen ? "assistant-conversations" : undefined} onClick={onThreads}>
        <List className="h-4 w-4" aria-hidden="true" />
      </button>
      <div className="min-w-0 flex-1">
        <select
          aria-label="Assistant agent"
          title="Choose assistant"
          className="w-full cursor-pointer truncate bg-transparent text-[13px] font-semibold text-plum-950 outline-none"
          value={agentId}
          onChange={(event) => onAgentChange(event.target.value as AssistantAgentId)}
        >
          {(capabilities?.agents ?? []).map((agent) => <option key={agent.id} value={agent.id}>{agent.label}</option>)}
        </select>
        <p className="truncate text-[11px] text-slate-400">{title}</p>
      </div>
      <button type="button" className="assistant-icon-button assistant-tooltip" aria-label="New conversation" data-tooltip="New conversation" onClick={onNew}>
        <Plus className="h-4 w-4" aria-hidden="true" />
      </button>
      <button type="button" className="assistant-icon-button assistant-tooltip assistant-tooltip--end" aria-label={fullscreen ? "Exit full screen" : "Full screen"} data-tooltip={fullscreen ? "Exit full screen" : "Full screen"} aria-pressed={fullscreen} onClick={onToggleFullscreen}>
        {fullscreen ? <Minimize2 className="h-4 w-4" aria-hidden="true" /> : <Maximize2 className="h-4 w-4" aria-hidden="true" />}
      </button>
      <button type="button" className="assistant-icon-button assistant-tooltip assistant-tooltip--end" aria-label="Close assistant" data-tooltip="Close assistant" onClick={onClose}>
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </header>
  );
}
