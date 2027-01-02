"use client";

import { useState } from "react";
import { Check, Send } from "lucide-react";
import type { EmailSetupBlock, MailSettingsView, MailboxRef } from "@avhomes/contracts";
import { ApiError, api } from "@/lib/admin/client";
import { editOf, keepEdit, setDone, useDone } from "./done";

const why = (cause: unknown) => (cause instanceof ApiError && cause.status < 500 && cause.message ? cause.message : "Please try again.");

type Plan = Pick<EmailSetupBlock, "changes" | "rows" | "testTo">;

interface Form {
  mail: MailSettingsView;
  mailboxes: MailboxRef[];
  limit: string;
  sender: string;
  testTo: string;
}

const MIN_LIMIT = 20;
const MAX_LIMIT = 1_000_000;
const PLANS = [
  { label: "Starter, 1,000 a day", value: "1000" },
  { label: "Premium, 3,000 a day", value: "3000" },
];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const perDay = (n: number) => `${n.toLocaleString("en-NG")} a day`;

function problemsOf(form: Form) {
  const limit = Number(form.limit);
  return {
    limit: Number.isInteger(limit) && limit >= MIN_LIMIT && limit <= MAX_LIMIT ? "" : `Use a whole number from ${MIN_LIMIT} to ${MAX_LIMIT.toLocaleString("en-NG")}.`,
    testTo: form.testTo.trim() === "" || EMAIL.test(form.testTo.trim()) ? "" : "That is not a full email address.",
  };
}

function planOf({ mail, mailboxes, limit, sender, testTo }: Form): Plan {
  const changes: Plan["changes"] = {
    ...(Number(limit) !== mail.dailyLimit ? { dailyLimit: Number(limit) } : {}),
    ...(sender && sender !== mail.senderMailboxId ? { senderMailboxId: sender } : {}),
  };
  const to = testTo.trim();
  return {
    changes,
    rows: [
      { label: "Daily limit", value: perDay(Number(limit)), ...(changes.dailyLimit ? { was: perDay(mail.dailyLimit) } : {}) },
      {
        label: "Send as",
        value: mailboxes.find((m) => m.resourceId === sender)?.address ?? (mail.senderAddress || "Not chosen yet"),
        ...(changes.senderMailboxId ? { was: mail.senderAddress || "not chosen" } : {}),
      },
      ...(to ? [{ label: "Test email to", value: to }] : []),
    ],
    testTo: to || null,
  };
}

export function EmailSetupCard({ id, block }: { id: string; block: EmailSetupBlock }) {
  const done = useDone(id);
  const [plan, setPlan] = useState<Plan>(() => editOf<Plan>(id) ?? block);
  const [form, setForm] = useState<Form | null>(null);
  const [saved, setSaved] = useState(Object.keys(plan.changes).length === 0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  const changing = Object.keys(plan.changes).length > 0;

  const edit = async () => {
    setBusy(true);
    setProblem("");
    try {
      const [{ mail }, { mailboxes }] = await Promise.all([
        api.get<{ mail: MailSettingsView }>("/admin/settings/mail"),
        api.post<{ mailboxes: MailboxRef[] }>("/admin/settings/mail/test"),
      ]);
      setForm({
        mail,
        mailboxes,
        limit: String(plan.changes.dailyLimit ?? mail.dailyLimit),
        sender: plan.changes.senderMailboxId ?? mail.senderMailboxId,
        testTo: plan.testTo ?? "",
      });
    } catch (cause) {
      setProblem(`The choices did not load. ${why(cause)}`);
    } finally {
      setBusy(false);
    }
  };

  const apply = (next: Plan) => {
    setPlan(next);
    keepEdit(id, next);
    setSaved(Object.keys(next.changes).length === 0);
    setDone(id, false);
    setForm(null);
  };

  const run = async () => {
    setBusy(true);
    setProblem("");
    let step = saved;
    try {
      if (!step) {
        await api.put("/admin/settings/mail", plan.changes);
        step = true;
        setSaved(true);
      }
      if (plan.testTo) await api.post("/admin/settings/mail/test-send", { to: plan.testTo });
      setDone(id, true);
    } catch (cause) {
      setProblem(step ? `${changing ? "Your changes are saved, but the" : "The"} test email did not send. ${why(cause)}` : `That did not save. ${why(cause)}`);
    } finally {
      setBusy(false);
    }
  };

  if (form) {
    return <EmailForm form={form} onChange={setForm} onCancel={() => setForm(null)} onDone={() => apply(planOf(form))} id={id} />;
  }

  const nothing = !changing && !plan.testTo;
  const label = saved ? "Send the test" : plan.testTo ? "Save and send the test" : "Save";
  return (
    <div className="lp-sign">
      <dl className="lp-rows">
        {plan.rows.map((r) => (
          <div key={r.label}>
            <dt>{r.label}</dt>
            <dd className="[overflow-wrap:anywhere]">
              {r.was ? <span className="lp-change">was {r.was}</span> : null}
              {r.value}
            </dd>
          </div>
        ))}
      </dl>
      <div className="lp-sign__do">
        {done ? (
          <button type="button" className="lp-show is-done" disabled>
            <Check size={15} aria-hidden="true" /> {plan.testTo ? "Test sent" : "Saved"}
          </button>
        ) : nothing ? null : (
          <button type="button" className="lp-show" disabled={busy} onClick={() => void run()}>
            <Send size={15} aria-hidden="true" /> {busy ? "Working" : label}
          </button>
        )}
        <button type="button" className="lp-link" disabled={busy} onClick={() => void edit()}>
          Edit
        </button>
      </div>
      {nothing && !done ? <p className="lp-block__note">It is already set this way, so there is nothing to save.</p> : null}
      {done && plan.testTo ? <p className="lp-block__note">Check {plan.testTo}, and the spam folder too.</p> : null}
      {problem ? <p className="lp-block__note" role="alert">{problem}</p> : null}
    </div>
  );
}

function EmailForm({ id, form, onChange, onCancel, onDone }: { id: string; form: Form; onChange: (next: Form) => void; onCancel: () => void; onDone: () => void }) {
  const bad = problemsOf(form);
  return (
    <form
      noValidate
      className="lp-sign lp-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!bad.limit && !bad.testTo) onDone();
      }}
    >
      <label>
        Daily limit
        <input
          type="number"
          inputMode="numeric"
          min={MIN_LIMIT}
          max={MAX_LIMIT}
          step={1}
          list={`${id}-plans`}
          aria-invalid={bad.limit !== ""}
          value={form.limit}
          onChange={(event) => onChange({ ...form, limit: event.target.value })}
        />
        <datalist id={`${id}-plans`}>
          {PLANS.map((p) => (
            <option key={p.value} value={p.value} label={p.label} />
          ))}
        </datalist>
        {bad.limit ? <span className="lp-form__bad" role="alert">{bad.limit}</span> : <span>Hostinger allows 1,000 on Starter and 3,000 on Premium.</span>}
      </label>
      <label>
        Send as
        <select value={form.sender} onChange={(event) => onChange({ ...form, sender: event.target.value })}>
          {form.sender === "" ? <option value="">Choose a mailbox</option> : null}
          {form.mailboxes.map((m) => (
            <option key={m.resourceId} value={m.resourceId}>
              {m.address}
            </option>
          ))}
        </select>
      </label>
      <label>
        Test email to
        <input
          type="email"
          aria-invalid={bad.testTo !== ""}
          value={form.testTo}
          placeholder="Leave empty for no test"
          onChange={(event) => onChange({ ...form, testTo: event.target.value })}
        />
        {bad.testTo ? <span className="lp-form__bad" role="alert">{bad.testTo}</span> : null}
      </label>
      <div className="lp-sign__do">
        <button type="submit" className="lp-show" disabled={bad.limit !== "" || bad.testTo !== ""}>
          <Check size={15} aria-hidden="true" /> Done
        </button>
        <button type="button" className="lp-link" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
