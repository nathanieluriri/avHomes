import { useEffect, useRef, useState } from "react";
import { Quote } from "lucide-react";
import { ASSISTANT_NAME, QUOTE_MAX } from "@avhomes/contracts";
import { Face } from "./Face";

const tidy = (text: string) => text.replace(/\s*\n\s*/g, " · ").replace(/\s+/g, " ").trim().slice(0, QUOTE_MAX);

interface Spot {
  x: number;
  y: number;
  text: string;
}

/** Select any words on a screen to ask about them. */
export function AskAbout({ onAsk, onQuote }: { onAsk: (text: string) => void; onQuote: (text: string) => void }) {
  const [spot, setSpot] = useState<Spot | null>(null);
  const pill = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let timer = 0;
    const close = () => setSpot(null);
    const pick = (event: PointerEvent) => {
      if (pill.current?.contains(event.target as Node)) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const selection = window.getSelection();
        const text = selection && !selection.isCollapsed ? tidy(selection.toString()) : "";
        const node = selection?.anchorNode;
        const at = node instanceof Element ? node : node?.parentElement;
        if (!text || !selection || !at?.closest(".c-main, .m-body") || at.closest('input, textarea, [contenteditable="true"]')) return close();
        const box = selection.getRangeAt(0).getBoundingClientRect();
        setSpot({ x: Math.min(Math.max(box.left + box.width / 2, 110), window.innerWidth - 110), y: Math.max(box.top - 8, 110), text });
      });
    };
    const key = (event: KeyboardEvent) => event.key === "Escape" && close();
    document.addEventListener("pointerup", pick);
    document.addEventListener("scroll", close, true);
    document.addEventListener("keydown", key);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerup", pick);
      document.removeEventListener("scroll", close, true);
      document.removeEventListener("keydown", key);
    };
  }, []);

  if (!spot) return null;
  const act = (run: (text: string) => void) => () => {
    run(spot.text);
    window.getSelection()?.removeAllRanges();
    setSpot(null);
  };
  return (
    <div className="lp-pill" ref={pill} style={{ left: spot.x, top: spot.y }} role="toolbar" aria-label={`Ask ${ASSISTANT_NAME} about this`}>
      <button type="button" onClick={act(onAsk)}>
        <Face size={20} onDark /> Ask {ASSISTANT_NAME}
      </button>
      <button type="button" onClick={act(onQuote)}>
        <Quote size={14} aria-hidden="true" /> Quote
      </button>
    </div>
  );
}
