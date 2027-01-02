"use client";

import { useState } from "react";
import { Check, PenLine } from "lucide-react";
import {
  customSignature,
  renderSignature,
  type AuthUser,
  type SignatureBlock,
  type SignatureCompany,
  type SignaturePerson,
  type SignaturePrefs,
  type SiteSettings,
} from "@avhomes/contracts";
import { SignatureEditor } from "@/components/admin/mail/SignatureEditor";
import { announceSignature } from "@/components/admin/mail/signatureSaved";
import { SignaturePreview } from "@/components/admin/mail/SignaturePreview";
import { PhoneField } from "@/components/admin/ui";
import { ApiError, api } from "@/lib/admin/client";
import { editOf, keepEdit, setDone, useDone } from "./done";

type Change = Pick<SignatureBlock, "whose" | "prefs" | "details">;
type Drawn = Change & { html: string };

interface Form {
  prefs: SignaturePrefs;
  person: SignaturePerson;
  was: SignaturePerson;
  company: SignatureCompany;
}

async function formFor({ whose, prefs, details }: Change): Promise<Form> {
  const { company } = await api.get<{ company: SignatureCompany }>("/admin/signature");
  if (whose === "team") {
    const { settings } = await api.get<{ settings: SiteSettings }>("/admin/settings");
    const was = { name: settings.teamName, title: "", phone: settings.contactPhone, email: settings.contactEmail };
    return { prefs, company, was, person: was };
  }
  const { user } = await api.get<{ user: AuthUser }>("/auth/me");
  const was = { name: user.displayName ?? "", title: user.title ?? "", phone: user.phone ?? "", email: user.email };
  return { prefs, company, was, person: { ...was, ...details } };
}

function drawnFrom(whose: Change["whose"], { prefs, person, was, company }: Form): Drawn {
  const changed = (["name", "title", "phone"] as const).filter((key) => person[key].trim() !== was[key]);
  const html = (prefs.mode === "custom" && customSignature(prefs).html) || renderSignature(person, company).html;
  return {
    whose,
    prefs,
    html,
    ...(whose === "mine" && changed.length > 0 ? { details: Object.fromEntries(changed.map((key) => [key, person[key].trim()])) } : {}),
  };
}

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
  const [drawn, setDrawn] = useState<Drawn>(() => editOf<Drawn>(id) ?? block);
  const [form, setForm] = useState<Form | null>(null);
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

  const edit = async () => {
    setBusy(true);
    setProblem("");
    try {
      setForm(await formFor(drawn));
    } catch {
      setProblem("It did not open for editing. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  if (form) {
    const noName = drawn.whose === "mine" && form.person.name.trim() === "";
    const noWords = form.prefs.mode === "custom" && form.prefs.body.trim() === "";
    const person = (change: Partial<SignaturePerson>) => setForm({ ...form, person: { ...form.person, ...change } });
    return (
      <div className="lp-sign lp-form">
        {drawn.whose === "mine" ? (
          <>
            <label>
              Name
              <input value={form.person.name} maxLength={120} aria-invalid={noName} onChange={(event) => person({ name: event.target.value })} />
              {noName ? <span className="lp-form__bad" role="alert">Your name cannot be empty.</span> : null}
            </label>
            <label>
              Job title
              <input value={form.person.title} maxLength={120} onChange={(event) => person({ title: event.target.value })} />
            </label>
            <div role="group" aria-label="Phone" className="lp-form__group">
              <span aria-hidden="true">Phone</span>
              <PhoneField value={form.person.phone} onChange={(phone) => person({ phone })} />
            </div>
            <p className="lp-block__note">These also update your profile.</p>
          </>
        ) : null}
        <SignatureEditor
          name={`${id}-signature`}
          value={form.prefs}
          onChange={(prefs) => setForm({ ...form, prefs })}
          standard={renderSignature(form.person, form.company)}
          standardLabel="Use the AV Homes signature"
          standardBlurb="Kept up to date when your details or the company's change."
        />
        {noWords ? <p className="lp-form__bad" role="alert">Write the signature, or use the AV Homes one.</p> : null}
        <div className="lp-sign__do">
          <button
            type="button"
            className="lp-show"
            disabled={noName || noWords}
            onClick={() => {
              const next = drawnFrom(drawn.whose, form);
              setDrawn(next);
              keepEdit(id, next);
              setBefore(null);
              setDone(id, false);
              setForm(null);
            }}
          >
            <Check size={15} aria-hidden="true" /> Done
          </button>
          <button type="button" className="lp-link" onClick={() => setForm(null)}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="lp-sign">
      <div className="lp-sign__paper">
        <SignaturePreview html={drawn.html} title={block.title} />
      </div>
      <div className="lp-sign__do">
        {done ? (
          <button type="button" className="lp-show is-done" disabled>
            <Check size={15} aria-hidden="true" /> In use
          </button>
        ) : (
          <button type="button" className="lp-show" disabled={busy} onClick={() => void run(drawn, true)}>
            <PenLine size={15} aria-hidden="true" /> {busy ? "Saving" : "Use this signature"}
          </button>
        )}
        {done && before ? (
          <button type="button" className="lp-link" disabled={busy} onClick={() => void run(before, false)}>
            Undo
          </button>
        ) : null}
        <button type="button" className="lp-link" disabled={busy} onClick={() => void edit()}>
          Edit
        </button>
      </div>
      {problem ? <p className="lp-block__note" role="alert">{problem}</p> : null}
    </div>
  );
}
