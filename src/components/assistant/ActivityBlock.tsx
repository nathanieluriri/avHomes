"use client";

import { Check, ChevronRight, Loader2, TriangleAlert } from "lucide-react";

function toolName(part: Record<string, unknown>): string {
  if (typeof part.toolName === "string") return part.toolName;
  if (typeof part.type === "string" && part.type.startsWith("tool-")) return part.type.slice(5);
  return "tool";
}

function titleFor(part: Record<string, unknown>): string {
  const name = toolName(part);
  const input = part.input;
  if (input && typeof input === "object" && typeof (input as { title?: unknown }).title === "string") {
    return (input as { title: string }).title;
  }
  if (name === "load_skill") return "Loaded workflow";
  if (name === "api_catalog") return "Checked platform capabilities";
  if (name === "platform_read") return "Read platform data";
  if (name === "platform_write") return "Prepared an action";
  if (name === "prepare_listing") return "Opened listing form";
  return name.replaceAll("_", " ");
}

export function ActivityBlock({ parts }: { parts: Array<Record<string, unknown>> }) {
  if (parts.length === 0) return null;
  return (
    <details open className="assistant-activity group">
      <summary className="flex cursor-pointer list-none items-center gap-2 py-1 text-[11px] font-medium text-slate-500">
        <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" aria-hidden="true" />
        <span>{parts.length} step{parts.length === 1 ? "" : "s"}</span>
      </summary>
      <div className="ml-2 border-l border-mist-200 pl-3">
        {parts.map((part, index) => {
          const state = typeof part.state === "string" ? part.state : "";
          const running = state === "input-streaming" || state === "input-available";
          const failed = state === "output-error";
          return (
            <div key={`${String(part.toolCallId ?? index)}`} className="flex min-h-7 items-center gap-2 text-[11px]">
              {running ? <Loader2 className="h-3 w-3 animate-spin text-emerald-500" aria-hidden="true" /> : failed ? <TriangleAlert className="h-3 w-3 text-red-500" aria-hidden="true" /> : <Check className="h-3 w-3 text-slate-300" aria-hidden="true" />}
              <span className="truncate text-slate-500">{titleFor(part)}</span>
            </div>
          );
        })}
      </div>
    </details>
  );
}
