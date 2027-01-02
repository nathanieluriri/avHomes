"use client";

import { useState } from "react";
import { Check, Send } from "lucide-react";
import type { EmailSetupBlock } from "@avhomes/contracts";
import { ApiError, api } from "@/lib/admin/client";
import { setDone, useDone } from "./done";

const why = (cause: unknown) => (cause instanceof ApiError && cause.status < 500 && cause.message ? cause.message : "Please try again.");

export function EmailSetupCard({ id, block }: { id: string; block: EmailSetupBlock }) {
  const done = useDone(id);
  const [saved, setSaved] = useState(Object.keys(block.changes).length === 0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  const run = async () => {
    setBusy(true);
    setProblem("");
    let step = saved;
    try {
      if (!step) {
        await api.put("/admin/settings/mail", block.changes);
        step = true;
        setSaved(true);
      }
      if (block.testTo) await api.post("/admin/settings/mail/test-send", { to: block.testTo });
      setDone(id, true);
    } catch (cause) {
      setProblem(step ? `${Object.keys(block.changes).length ? "Your changes are saved, but the" : "The"} test email did not send. ${why(cause)}` : `That did not save. ${why(cause)}`);
    } finally {
      setBusy(false);
    }
  };

  const label = saved ? "Send me the test" : block.testTo ? "Save and send me a test" : "Save";
  return (
    <div className="lp-sign">
      <dl className="lp-rows">
        {block.rows.map((r) => (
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
            <Check size={15} aria-hidden="true" /> {block.testTo ? "Test sent" : "Saved"}
          </button>
        ) : (
          <button type="button" className="lp-show" disabled={busy} onClick={() => void run()}>
            <Send size={15} aria-hidden="true" /> {busy ? "Working" : label}
          </button>
        )}
      </div>
      {done && block.testTo ? <p className="lp-block__note">Check {block.testTo}, and the spam folder too.</p> : null}
      {problem ? <p className="lp-block__note" role="alert">{problem}</p> : null}
    </div>
  );
}
