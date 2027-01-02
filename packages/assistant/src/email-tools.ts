import type { EmailSetupBlock, MailFailuresResponse, MailQueueView, MailSettingsView, MailboxSummary } from "@avhomes/contracts";
import { z } from "zod";
import { Unclear, define, type AssistantTool, type ToolResult } from "./scope";

const limitWords = (n: number) => `${n.toLocaleString("en-NG")} a day`;

function didNotSend({ items, missed, open, clearedAt }: MailFailuresResponse, now: number) {
  const unsent = items.filter((i) => i.at > clearedAt && i.resentAt === null);
  const hours = Math.round((now - (unsent[0]?.at ?? now)) / 3_600_000);
  return {
    emails: open,
    lastOne: hours < 1 ? "less than an hour ago" : `${hours} hours ago`,
    because: unsent.some((i) => i.reason.includes("429"))
      ? "Hostinger refused them for arriving too many at once. Email is now spaced out and waits its turn when that happens."
      : (unsent[0]?.reason ?? ""),
    canBeSentAgain: missed.map((m) => `${m.subject} (${m.people})`),
    where: "Settings, Email that did not send. Send again is on the ones that can be, and Mark all as seen clears the alert.",
  };
}

const setUpEmail = define({
  description:
    "The site's own email sending: reads the daily limit, the mailbox it sends as, and what is sent, waiting or paused, and prepares changes with a button that saves them and sends them a test email. Call it with nothing to only read. Use it for anything about emails failing, rate limits, the daily limit, the sending mailbox or a test email.",
  domains: null,
  status: "Checking the email setup",
  properties: {
    daily_limit: { type: "number", description: "Emails a day their Hostinger plan allows: 1000 on Starter, 3000 on Premium. Only when they said the plan or the number" },
    send_as: { type: "string", description: "The mailbox address to send as, exactly as they or the records gave it" },
    test: { type: "boolean", description: "True when they want a test email. It only ever goes to themselves" },
  },
  input: z.object({
    daily_limit: z.number().int().min(20).max(1_000_000).nullish(),
    send_as: z.string().trim().max(320).nullish(),
    test: z.boolean().nullish(),
  }),
  run: async (scope, a): Promise<ToolResult> => {
    const [{ mail }, { queue }, failures] = await Promise.all([
      scope.read<{ mail: MailSettingsView }>("/admin/settings/mail"),
      scope.read<{ queue: MailQueueView }>("/admin/mail/queue"),
      scope.read<MailFailuresResponse>("/admin/mail/failures"),
    ]);
    if (mail.provider === "none") throw new Unclear("Email is not set up yet. Tell them to paste a Hostinger API key under Settings, Email delivery first, and never to paste it in this chat.");
    const mailboxes = mail.provider === "hostinger" ? (await scope.read<{ mailboxes: MailboxSummary[] }>("/admin/mail/mailboxes")).mailboxes : [];
    const addresses = mailboxes.map((m) => m.address);

    const wanted = a.send_as?.toLowerCase();
    const picked = wanted ? mailboxes.find((m) => m.address.toLowerCase() === wanted) : undefined;
    if (wanted && !picked) {
      throw new Unclear(addresses.length ? `That mailbox is not one the site can send from. Ask which of these to use: ${addresses.join(", ")}.` : "There is no Hostinger mailbox to choose from. Say so.");
    }

    const changes: EmailSetupBlock["changes"] = {
      ...(a.daily_limit && a.daily_limit !== mail.dailyLimit ? { dailyLimit: a.daily_limit } : {}),
      ...(picked && picked.resourceId !== mail.senderMailboxId ? { senderMailboxId: picked.resourceId } : {}),
    };
    const changing = Object.keys(changes).length > 0;
    const sender = picked?.address ?? (mail.senderAddress || "Not chosen yet");
    const state = {
      dailyLimit: limitWords(mail.dailyLimit),
      sendsAs: mail.senderAddress || "Not chosen yet, so it uses the first mailbox",
      mailboxesToChooseFrom: addresses,
      sentInTheLast24Hours: queue.sentLastDay,
      waitingToSend: queue.waiting,
      newsletterEmailsWaiting: queue.waitingNewsletters,
      ...(queue.pausedUntil > 0 ? { pausedBecause: queue.pauseReason } : {}),
      ...(failures.open > 0 ? { didNotSend: didNotSend(failures, scope.now) } : {}),
    };
    if (!changing && !a.test) {
      return { data: { now: state, ...(a.daily_limit || picked ? { note: "It is already set that way, so there is nothing to save." } : {}) } };
    }

    const block: EmailSetupBlock = {
      kind: "email-setup",
      title: changing ? "New email setup" : "Send a test email",
      period: "",
      changes,
      rows: [
        { label: "Daily limit", value: limitWords(a.daily_limit ?? mail.dailyLimit), ...(changes.dailyLimit ? { was: limitWords(mail.dailyLimit) } : {}) },
        { label: "Send as", value: sender, ...(changes.senderMailboxId ? { was: mail.senderAddress || "not chosen" } : {}) },
        ...(a.test ? [{ label: "Test email to", value: scope.user.email }] : []),
      ],
      testTo: a.test ? scope.user.email : null,
    };
    return {
      data: {
        shown: `The setup is on their screen with a button. Nothing is saved${a.test ? " or sent" : ""} until they press it.`,
        card: block.rows,
        now: state,
        ...(!mail.senderMailboxId && !picked && addresses.length > 1 ? { ask: `No mailbox is chosen. Ask which to send as: ${addresses.join(", ")}.` } : {}),
      },
      block,
    };
  },
});

export const EMAIL_TOOLS: Record<string, AssistantTool> = { set_up_email: setUpEmail };
