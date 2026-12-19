import type { Db } from "@avhomes/db";
import { trySend, type Mailer } from "@avhomes/core";
import type { EmailTemplateKey } from "@avhomes/contracts";

/**
 * The editable templates live in `@avhomes/settings`, which depends on this
 * package, so the app hands the renderer in rather than this package importing it.
 */
export type EmailRenderer = (
  db: Db,
  key: EmailTemplateKey,
  text: Record<string, string>,
) => Promise<{ subject: string; text: string; html: string }>;

export interface TemplateMail {
  mailer: Mailer;
  render: EmailRenderer;
}

/**
 * Whether this deployment can mail, asked before promising anybody an email.
 *
 * `Mailer.assertConfigured` is a separate call from `send` precisely so that "no
 * provider is set" is answerable without trying to send and logging a failure.
 * This is that question turned into a boolean.
 *
 * It is a snapshot, not a lease: a mailbox chosen in Settings a moment later can
 * still be unset by the time a route runs, which is why anything gating on it
 * sends through `trySend` anyway rather than treating true as a guarantee.
 */
export async function mailAvailable(mailer: Mailer): Promise<boolean> {
  try {
    await mailer.assertConfigured();
    return true;
  } catch {
    return false; // Not configured is not an incident.
  }
}

/** Never fatal, like every send here: the change it reports has already happened. */
export async function sendTemplate(
  deps: TemplateMail,
  db: Db,
  to: string,
  key: EmailTemplateKey,
  text: Record<string, string>,
  ctx: { requestId: string; route: string },
): Promise<boolean> {
  if (to === "") return false;
  let email: Awaited<ReturnType<EmailRenderer>>;
  try {
    email = await deps.render(db, key, text);
  } catch (err) {
    console.error("[mail]", JSON.stringify({ ...ctx, template: key, message: err instanceof Error ? err.message : String(err) }));
    return false;
  }
  return trySend(deps.mailer, { to, subject: email.subject, text: email.text, html: email.html }, ctx);
}
