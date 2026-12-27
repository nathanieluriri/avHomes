import { useSyncExternalStore } from "react";
import type { SpotlightGuideId } from "@avhomes/contracts";
import { getState, subscribe } from "@/components/admin/spotlight/store";

const KEY = "avh:loopy-done";
const KEPT = 60;

let done: readonly string[] | null = null;
let started: { card: string; tour: SpotlightGuideId } | null = null;
const listeners = new Set<() => void>();

function read(): readonly string[] {
  if (done) return done;
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    done = Array.isArray(kept) ? kept.filter((id): id is string => typeof id === "string") : [];
  } catch {
    done = [];
  }
  return done;
}

/** The card a walkthrough was started from says Done once that walkthrough is finished. */
export function followTour(card: string, tour: SpotlightGuideId): void {
  started = { card, tour };
}

subscribe(() => {
  const { notice, run } = getState();
  if (started && run && run.id !== started.tour) started = null;
  if (!started || notice?.kind !== "done" || notice.id !== started.tour) return;
  done = [...read().filter((id) => id !== started?.card), started.card].slice(-KEPT);
  started = null;
  try {
    localStorage.setItem(KEY, JSON.stringify(done));
  } catch {
    /* Private mode: it stays done until the tab closes. */
  }
  listeners.forEach((tell) => tell());
});

const listen = (tell: () => void) => {
  listeners.add(tell);
  return () => listeners.delete(tell);
};

export const useDone = (card: string): boolean => useSyncExternalStore(listen, () => read().includes(card), () => false);
