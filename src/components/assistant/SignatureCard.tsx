"use client";

import { useState } from "react";
import { Check, PenLine } from "lucide-react";
import type { AuthUser, SignatureBlock, SignaturePrefs, SiteSettings } from "@avhomes/contracts";
import { announceSignature } from "@/components/admin/mail/signatureSaved";
import { SignaturePreview } from "@/components/admin/mail/SignaturePreview";
import { ApiError, api } from "@/lib/admin/client";
import { setDone, useDone } from "./done";

type Change = Pick<SignatureBlock, "whose" | "prefs" | "details">;

/** Saves with the person's own session, and returns what was there before. */
async function save({ whose, prefs, details }: Change): Promise<Change> {
  if (whose === "team") {
    const { settings: was } = await api.get<{ settings: SiteSettings }>("/admin/settings");
    const { settings } = await api.patch<{ settings: SiteSettings }>("/admin/settings", { emailSignature: { ...was.emailSignature, team: prefs } });
    announceSignature({ whose, emailSignature: settings.emailSignature });
    return { whose, prefs: was.emailSignature.team };
  }
  const was = await api.get<{ prefs: SignaturePrefs }>("/admin/signature");
  let before: Change["details"];
  let user: AuthUser | undefined;
  if (details) {
    const { user: me } = await api.get<{ user: AuthUser }>("/auth/me");
    before = {
      ...(details.name === undefined ? {} : { name: me.displayName }),
      ...(details.title === undefined ? {} : { title: me.title }),
      ...(details.phone === undefined ? {} : { phone: me.phone }),
    };
    const { name, ...rest } = details;
    user = (await api.patch<{ user: AuthUser }>("/auth/me", { ...rest, ...(name === undefined ? {} : { displayName: name }) })).user;
  }
  const { prefs: now } = await api.put<{ prefs: SignaturePrefs }>("/admin/signature", prefs);
  announceSignature({ whose, prefs: now, user });
  return { whose, prefs: was.prefs, details: before };
}

export function SignatureCard({ id, block }: { id: string; block: SignatureBlock }) {
  const done = useDone(id);
  const [before, setBefore] = useState<Change | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  const run = async (change: Change, saved: boolean) => {
    setBusy(true);
    setProblem("");
    try {
      const was = await save(change);
      setBefore(saved ? was : null);
      setDone(id, saved);
    } catch (cause) {
      setProblem(cause instanceof ApiError && cause.status === 403 ? "Your role cannot change this signature." : "That did not save. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lp-sign">
      <div className="lp-sign__paper">
        <SignaturePreview html={block.html} title={block.title} />
      </div>
      <div className="lp-sign__do">
        {done ? (
          <button type="button" className="lp-show is-done" disabled>
            <Check size={15} aria-hidden="true" /> In use
          </button>
        ) : (
          <button type="button" className="lp-show" disabled={busy} onClick={() => void run(block, true)}>
            <PenLine size={15} aria-hidden="true" /> {busy ? "Saving" : "Use this signature"}
          </button>
        )}
        {done && before ? (
          <button type="button" className="lp-link" disabled={busy} onClick={() => void run(before, false)}>
            Undo
          </button>
        ) : null}
      </div>
      {problem ? <p className="lp-block__note" role="alert">{problem}</p> : null}
    </div>
  );
}
