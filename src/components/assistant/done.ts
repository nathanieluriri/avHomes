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

export function setDone(card: string, is: boolean): void {
  done = [...read().filter((id) => id !== card), ...(is ? [card] : [])].slice(-KEPT);
  try {
    localStorage.setItem(KEY, JSON.stringify(done));
  } catch {
    /* Private mode: it stays done until the tab closes. */
  }
  listeners.forEach((tell) => tell());
}

const EDITS = "avh:loopy-edits";
const EDITS_KEPT = 20;

function readEdits(): [string, unknown][] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(EDITS) ?? "[]");
    return Array.isArray(kept) ? kept.filter((row): row is [string, unknown] => Array.isArray(row) && typeof row[0] === "string") : [];
  } catch {
    return [];
  }
}

/** What the person changed on a card, so it still shows what they saved after a reload. */
export const editOf = <T,>(card: string): T | null => (readEdits().find(([id]) => id === card)?.[1] as T | undefined) ?? null;

export function keepEdit(card: string, edit: unknown): void {
  try {
    localStorage.setItem(EDITS, JSON.stringify([...readEdits().filter(([id]) => id !== card), [card, edit]].slice(-EDITS_KEPT)));
  } catch {
    /* Private mode: the card goes back to what Loopy drew after a reload. */
  }
}

/** The card a walkthrough was started from says Done once that walkthrough is finished. */
export function followTour(card: string, tour: SpotlightGuideId): void {
  started = { card, tour };
}

subscribe(() => {
  const { notice, run } = getState();
  if (started && run && run.id !== started.tour) started = null;
  if (!started || notice?.kind !== "done" || notice.id !== started.tour) return;
  setDone(started.card, true);
  started = null;
});

const listen = (tell: () => void) => {
  listeners.add(tell);
  return () => listeners.delete(tell);
};

export const useDone = (card: string): boolean => useSyncExternalStore(listen, () => read().includes(card), () => false);
