import { Hono } from "hono";
import { z } from "zod";
import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import {
  BadRequestError,
  currentDb,
  newId,
  readJson,
  readJsonOrEmpty,
  requestOrigin,
  type AppEnv,
  type Mailer,
  type MailMessage,
} from "@avhomes/core";
import type { MailFailure, MailFailuresResponse, MissedMail } from "@avhomes/contracts";
import { requireAdmin } from "@avhomes/identity";

/**
 * Every email the site tried to send and could not, written down.
 *
 * Until this existed a refused send was one console.error line in a Vercel log
 * nobody reads, and the first anybody heard of it was a marketer saying their
 * sign-in code never came. Now each one is a row the console lists under
 * Email delivery, raises as an alert, and announces to the owner.
 *
 * Recipient, subject and the provider's reason only. Never the body.
 */

interface FailureDoc {
  _id: string;
  to: string;
  subject: string;
  reason: string;
  at: number;
  resentAt?: number | null;
  expiresAtDate: Date;
}

interface ClearedDoc {
  _id: string;
  clearedAt: number;
}

const KEPT_MS = 90 * 24 * 60 * 60 * 1000;
const CLEARED_ID = "mail-failures";

function rows(db: Db) {
  return collection<FailureDoc>(db, COLLECTIONS.mailFailures);
}

function toFailure(doc: FailureDoc): MailFailure {
  return { id: doc._id, to: doc.to, subject: doc.subject, reason: doc.reason, at: doc.at, resentAt: doc.resentAt ?? null };
}

/** Told about each failure once it is written, e.g. to notify the owner. */
export type MailFailureHook = (db: Db, failures: MailFailure[]) => Promise<void>;

export async function recordMailFailure(
  resolveDb: () => Promise<Db>,
  message: Pick<MailMessage, "to" | "subject">,
  err: unknown,
  onFailure: MailFailureHook | undefined,
): Promise<void> {
  try {
    const db = await resolveDb();
    const now = Date.now();
    const reason = (err instanceof Error ? err.message : String(err)).replace(/\s+/gu, " ").slice(0, 300);
    const doc: FailureDoc = {
      _id: newId("mlf", now),
      to: message.to.slice(0, 320),
      subject: message.subject.slice(0, 300),
      reason,
      at: now,
      expiresAtDate: new Date(now + KEPT_MS),
    };
    await rows(db).insertOne(doc);
    await onFailure?.(db, [toFailure(doc)]);
  } catch (recordErr) {
    // The send's own error is what the caller sees. This one is only logged.
    console.error(
      "[mail]",
      JSON.stringify({ recording: true, message: recordErr instanceof Error ? recordErr.message : String(recordErr) }),
    );
  }
}

/**
 * The transport, with every refused send written down before the error goes on
 * up exactly as it came. Callers keep their own "never fatal" handling.
 */
export function recordingMailer(inner: Mailer, resolveDb: () => Promise<Db>, onFailure?: MailFailureHook): Mailer {
  return {
    assertConfigured: () => inner.assertConfigured(),
    async send(message) {
      try {
        await inner.send(message);
      } catch (err) {
        await recordMailFailure(resolveDb, message, err, onFailure);
        throw err;
      }
    },
  };
}

async function clearedAt(db: Db): Promise<number> {
  const doc = await collection<ClearedDoc>(db, COLLECTIONS.settings).findOne({ _id: CLEARED_ID });
  return doc?.clearedAt ?? 0;
}

/** Failures since the owner last cleared the list, less the ones sent again. The health alert reads this. */
export async function openMailFailures(db: Db): Promise<{ count: number; lastAt: number }> {
  const since = await clearedAt(db);
  const [count, last] = await Promise.all([
    rows(db).countDocuments({ at: { $gt: since }, resentAt: null }),
    rows(db).findOne({ at: { $gt: since }, resentAt: null }, { sort: { at: -1 }, projection: { at: 1 } }),
  ]);
  return { count, lastAt: last?.at ?? 0 };
}

/* ─────────────────────────────── sending again ──────────────────────────── */

/**
 * Something that can write a missed email afresh. The failure rows hold no
 * body, so only mail the site can build again from its own records qualifies.
 */
export interface MissedMailSender {
  /** The id to send from, or null when this subject is not one of its own. */
  find(db: Db, subject: string): Promise<string | null>;
  /** Returns how many people it is going to. */
  send(db: Db, id: string, emails: string[], ctx: { origin: string; requestId: string; route: string }): Promise<number>;
}

/** Older news is not worth sending late. */
const RESEND_WITHIN_MS = 14 * 24 * 60 * 60 * 1000;

const missedFilter = (now: number) => ({
  at: { $gt: now - RESEND_WITHIN_MS },
  resentAt: null,
  reason: { $not: /may have been delivered/u },
});

async function missedMail(db: Db, senders: MissedMailSender[]): Promise<MissedMail[]> {
  const docs = await rows(db)
    .find(missedFilter(Date.now()), { sort: { at: -1 }, limit: 5_000, projection: { to: 1, subject: 1, reason: 1, at: 1 } })
    .toArray();
  const bySubject = new Map<string, FailureDoc[]>();
  for (const doc of docs) bySubject.set(doc.subject, [...(bySubject.get(doc.subject) ?? []), doc]);

  const out: MissedMail[] = [];
  for (const [subject, group] of [...bySubject].slice(0, 20)) {
    if ((await senderFor(db, senders, subject)) === null) continue;
    // Newsletters once failed as a whole batch, including whoever the provider had already taken.
    const batches = new Map(group.map((doc) => [doc.at, /(\d+) of (\d+) failed/u.exec(doc.reason)]));
    const reached = [...batches.values()].reduce((sum, m) => sum + (m ? Number(m[2]) - Number(m[1]) : 0), 0);
    out.push({ subject, people: new Set(group.map((doc) => doc.to)).size, reached, lastAt: group[0]!.at });
  }
  return out;
}

async function senderFor(db: Db, senders: MissedMailSender[], subject: string) {
  for (const sender of senders) {
    const id = await sender.find(db, subject);
    if (id !== null) return { sender, id };
  }
  return null;
}

export function mailFailureRoutes(deps: { mailer: Mailer; senders: MissedMailSender[] }): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  /* Owner and developer: `/api/admin/mail` falls to the gate's `danger` catch-all. */
  routes.get("/admin/mail/failures", requireAdmin(), async (c) => {
    const db = await currentDb(c);
    const [docs, open, cleared, missed] = await Promise.all([
      rows(db).find({}, { sort: { at: -1 }, limit: 50 }).toArray(),
      openMailFailures(db),
      clearedAt(db),
      missedMail(db, deps.senders),
    ]);
    const out: MailFailuresResponse = { items: docs.map(toFailure), missed, open: open.count, clearedAt: cleared };
    return c.json(out);
  });

  /* Marks everything so far as seen. The rows stay, so the list still says what happened. */
  routes.post("/admin/mail/failures/clear", requireAdmin(), async (c) => {
    await readJsonOrEmpty(c, z.object({}).strict());
    const db = await currentDb(c);
    await collection<ClearedDoc>(db, COLLECTIONS.settings).updateOne(
      { _id: CLEARED_ID },
      { $set: { clearedAt: Date.now() } },
      { upsert: true },
    );
    return c.json({ ok: true });
  });

  /* The rows are claimed first, so a double click cannot send twice. */
  routes.post("/admin/mail/failures/resend", requireAdmin(), async (c) => {
    const { subject } = await readJson(c, z.object({ subject: z.string().min(1).max(300) }).strict());
    const db = await currentDb(c);
    const found = await senderFor(db, deps.senders, subject);
    if (!found) throw new BadRequestError("The site cannot write that email again. Send it from where it was first sent.");
    await deps.mailer.assertConfigured();

    const now = Date.now();
    const claim = await rows(db).updateMany({ ...missedFilter(now), subject }, { $set: { resentAt: now } });
    if (claim.modifiedCount === 0) throw new BadRequestError("That one was already sent again.");
    const mine = { subject, resentAt: now };
    try {
      const emails = await rows(db).distinct("to", mine);
      const people = await found.sender.send(db, found.id, emails, {
        origin: requestOrigin(c.req),
        requestId: c.get("requestId"),
        route: "POST /admin/mail/failures/resend",
      });
      return c.json({ people });
    } catch (err) {
      await rows(db).updateMany(mine, { $unset: { resentAt: "" } });
      throw err;
    }
  });

  return routes;
}
