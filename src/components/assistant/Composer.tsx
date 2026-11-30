"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUp, Square } from "lucide-react";
import type { AssistantCapabilities } from "@avhomes/contracts";

export function Composer({
  draftKey,
  capabilities,
  busy,
  onSend,
  onStop,
}: {
  draftKey: string;
  capabilities: AssistantCapabilities | null;
  busy: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
}) {
  const [value, setValue] = useState(() => localStorage.getItem(draftKey) ?? "");
  const [menu, setMenu] = useState(false);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    localStorage.setItem(draftKey, value);
    if (areaRef.current) {
      areaRef.current.style.height = "auto";
      areaRef.current.style.height = `${Math.min(areaRef.current.scrollHeight, 140)}px`;
    }
  }, [draftKey, value]);

  const matches = (capabilities?.skills ?? []).filter((skill) =>
    skill.userInvocable && `/${skill.id}`.startsWith(value.trim().toLowerCase()),
  );

  function submit() {
    const text = value.trim();
    if (!text || busy) return;
    setValue("");
    setMenu(false);
    onSend(text);
  }

  return (
    <div className="assistant-composer-wrap">
      {menu && matches.length > 0 ? (
        <div className="assistant-slash-menu">
          {matches.map((skill) => (
            <button key={skill.id} type="button" onClick={() => { setValue(`/${skill.id} `); setMenu(false); areaRef.current?.focus(); }}>
              <span className="font-mono text-[11px] text-wine-700">/{skill.id}</span>
              <span className="truncate text-[11px] text-slate-500">{skill.description}</span>
            </button>
          ))}
        </div>
      ) : null}
      <form
        className="assistant-composer"
        onSubmit={(event) => { event.preventDefault(); submit(); }}
      >
        <textarea
          ref={areaRef}
          value={value}
          onChange={(event) => { setValue(event.target.value); setMenu(event.target.value.startsWith("/")); }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
            if (event.key === "Escape") setMenu(false);
          }}
          placeholder="Ask, search or create anything"
          aria-label="Message the assistant"
          rows={1}
          className="min-h-10 flex-1 resize-none bg-transparent text-[14px] leading-relaxed text-plum-950 outline-none placeholder:text-slate-400"
        />
        {busy ? (
          <button type="button" aria-label="Stop response" data-tooltip="Stop response" className="assistant-send assistant-tooltip assistant-tooltip--above assistant-tooltip--end" onClick={onStop}><Square className="h-3.5 w-3.5" fill="currentColor" aria-hidden="true" /></button>
        ) : (
          <button type="submit" aria-label="Send message" data-tooltip="Send message" className="assistant-send assistant-tooltip assistant-tooltip--above assistant-tooltip--end" disabled={!value.trim()}><ArrowUp className="h-4 w-4" aria-hidden="true" /></button>
        )}
      </form>
      <p className="mt-1.5 text-center text-[10px] text-slate-400">AI can make mistakes. Review actions before confirming.</p>
    </div>
  );
}
