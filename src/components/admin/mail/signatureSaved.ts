import { useEffect, useEffectEvent } from "react";
import type { AuthUser, CompanySignatureSettings, SignaturePrefs } from "@avhomes/contracts";

export type SavedSignature =
  | { whose: "mine"; prefs: SignaturePrefs; user?: AuthUser }
  | { whose: "team"; emailSignature: CompanySignatureSettings };

const EVENT = "avh:signature-saved";

/** Tells an open Profile or Settings page, whose own Save would otherwise put the old one back. */
export const announceSignature = (saved: SavedSignature): void => void window.dispatchEvent(new CustomEvent(EVENT, { detail: saved }));

export function useSignatureSaved(onSaved: (saved: SavedSignature) => void): void {
  const tell = useEffectEvent(onSaved);
  useEffect(() => {
    const hear = (event: Event) => tell((event as CustomEvent<SavedSignature>).detail);
    window.addEventListener(EVENT, hear);
    return () => window.removeEventListener(EVENT, hear);
  }, []);
}
