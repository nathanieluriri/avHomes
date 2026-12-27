"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePathname, useRouter } from "next/navigation";
import type { GuideLink } from "@avhomes/contracts";
import { getServerState, getState, subscribe } from "@/components/admin/spotlight/store";
import { AskAbout } from "./AskAbout";
import { StartGuide } from "./blocks";
import { followTour } from "./done";
import { Floater } from "./Floater";
import { morph } from "./morph";
import { Panel, type Draft } from "./Panel";
import { readScreen } from "./screen";
import { startersFor } from "./starters";
import { useAssistant } from "./useAssistant";
import "./loopy.css";

const EXPLAIN = "Explain this in simple words.";
/** Below this the panel covers the page instead of sitting beside it. Matches loopy.css. */
const COVERS = "(max-width: 75rem)";
const NONE: Draft = { text: "", quote: null };

/** Lives in the layout, so a chat carries on from screen to screen. */
export function Loopy() {
  const pathname = usePathname();
  const router = useRouter();
  const inApp = /^\/m(\/|$)/.test(pathname);
  const assistant = useAssistant(pathname, () => ({
    path: pathname.slice(0, 200),
    screen: document.querySelector(".c-main h1, .m-hero__title, h1")?.textContent?.trim().slice(0, 120) || undefined,
    text: readScreen(),
  }));
  const tour = useSyncExternalStore(subscribe, getState, getServerState);
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(false);
  const [draft, setDraft] = useState<Draft>(NONE);
  const input = useRef<HTMLTextAreaElement>(null);
  const onTouch = () => window.matchMedia("(pointer: coarse)").matches;
  /* On a phone, typing starts with a tap, so the keyboard never opens by itself over the chat. */
  const focus = () => {
    if (!onTouch()) input.current?.focus({ preventScroll: true });
  };

  /* A link inside an answer leads to a page the panel may be covering. */
  const [seen, setSeen] = useState(pathname);
  if (seen !== pathname) {
    setSeen(pathname);
    setWide(false);
    if (window.matchMedia(COVERS).matches) setOpen(false);
  }

  const guide = useCallback(
    async (card: string, { tour: id, to }: GuideLink) => {
      if (!id) return router.push(to);
      const { TUTORIALS, tryHrefOf } = await import("@/lib/admin/tutorials");
      const tutorial = TUTORIALS.find((t) => t.id === id);
      if (!tutorial) return router.push(to);
      setWide(false);
      if (window.matchMedia(COVERS).matches) setOpen(false);
      followTour(card, id);
      router.push(tryHrefOf(tutorial));
    },
    [router],
  );

  /* A walkthrough needs the screen to itself. */
  useEffect(() => {
    const root = document.documentElement;
    const beside = open && !wide && !tour.run && !tour.notice && Boolean(assistant.usage?.enabled);
    root.classList.toggle("lp-beside", beside);
    return () => root.classList.remove("lp-beside");
  }, [open, wide, tour, assistant.usage?.enabled]);

  if (!assistant.usage?.enabled || !assistant.role || tour.run || tour.notice) return null;

  const show = () => {
    if (open) focus();
    else morph(() => setOpen(true), focus);
  };
  const hide = () =>
    morph(() => {
      setOpen(false);
      setWide(false);
    });

  const blocked = assistant.busy || assistant.full || assistant.spent;
  const ask = (text: string, quote: string | null) => {
    if (blocked) setDraft({ text, quote });
    else {
      setDraft(NONE);
      /* Puts the keyboard away, so the answer gets the whole screen. */
      if (onTouch()) input.current?.blur();
      void assistant.ask(text, quote);
    }
    show();
  };
  const send = () => {
    const text = draft.text.trim() || (draft.quote ? EXPLAIN : "");
    if (text && !blocked) ask(text, draft.quote);
  };

  return (
    <StartGuide.Provider value={guide}>
      <div className={`lp-root console-float${inApp ? " is-app" : ""}`}>
        <AskAbout
          key={pathname}
          onAsk={(quote) => ask(EXPLAIN, quote)}
          onQuote={(quote) => {
            setDraft((was) => ({ ...was, quote }));
            show();
          }}
        />
        {open ? (
          <Panel
            assistant={assistant}
            starters={startersFor(assistant.role, pathname)}
            draft={draft}
            setDraft={setDraft}
            input={input}
            wide={wide}
            onWide={() => morph(() => setWide((v) => !v))}
            onSend={send}
            onAsk={(question) => ask(question, null)}
            onClose={hide}
          />
        ) : (
          <Floater busy={assistant.busy} onOpen={show} />
        )}
      </div>
    </StartGuide.Provider>
  );
}
