"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import type { UIMessage } from "ai";
import { ActivityBlock } from "./ActivityBlock";

function textOf(message: UIMessage): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

export function MessageList({
  messages,
  status,
  children,
}: {
  messages: UIMessage[];
  status: string;
  children?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    const node = scroller.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages.length, status]);

  async function copy(id: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopied(id);
    window.setTimeout(() => setCopied(null), 1200);
  }

  return (
    <div ref={scroller} className="assistant-transcript">
      <div className="assistant-transcript__inner">
        {messages.map((message) => {
          const text = textOf(message);
          const tools = message.parts.filter((part) => part.type.startsWith("tool-") || part.type === "dynamic-tool") as Array<Record<string, unknown>>;
          return (
            <article key={message.id} className={message.role === "user" ? "assistant-user" : "assistant-message"}>
              {message.role === "user" ? (
                <div className="assistant-user__bubble">
                  <p className="whitespace-pre-wrap break-words">{text}</p>
                  <button type="button" aria-label="Copy message" className="assistant-copy" onClick={() => void copy(message.id, text)}>
                    {copied === message.id ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  </button>
                </div>
              ) : (
                <>
                  {text ? <p className="whitespace-pre-wrap break-words text-[13px] leading-[1.65] text-plum-950">{text}</p> : null}
                  <ActivityBlock parts={tools} />
                  <button type="button" aria-label="Copy response" className="assistant-copy assistant-message__copy" onClick={() => void copy(message.id, text)}>
                    {copied === message.id ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  </button>
                </>
              )}
            </article>
          );
        })}
        {status === "submitted" || status === "streaming" ? (
          <div className="flex items-center gap-2 py-2 text-[11px] text-slate-400"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Thinking…</div>
        ) : null}
        {children}
      </div>
    </div>
  );
}
