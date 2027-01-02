import { Hono } from "hono";
import { z } from "zod";
import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import {
  BadRequestError,
  NotFoundError,
  PreconditionFailedError,
  StaleWriteError,
  auditEntityId,
  currentDb,
  currentUser,
  newId,
  pathParam,
  readJson,
  readJsonOrEmpty,
  readQuery,
  requestOrigin,
  str,
  trySend,
  type AppEnv,
  type MailMessage,
  type Mailer,
} from "@avhomes/core";
import {
  appendSignature,
  emptyDoc,
  validateDoc,
  NEWSLETTER_FORMATS,
  type DocNode,
  type NewsArticle,
  type NewsItem,
  type Newsletter,
  type NewsletterFormat,
  type NewsletterStatus,
  type Subscriber,
} from "@avhomes/contracts";
import { requireAuth, tokenId } from "@avhomes/identity";
import {
  bulkCounts,
  companySignature,
  dropWaitingBulk,
  dropFailedBulk,
  enqueueBulk,
  docToEmailHtml,
  docToEmailText,
  htmlToText,
  pastedNewsletterHtml,
  readTemplate,
  renderWith,
  sanitizeEmailHtml,
  signatureOrigin,
  type BulkSource,
  type MissedMailSender,
} from "@avhomes/settings";

/**
 * The subscriber list, one-click unsubscribe, and newsletters sent to it.
 *
 * An unsubscribe link carries the subscriber id and an HMAC of it, so it needs
 * no stored token and cannot be forged for somebody else's address.
 */

interface SubscriberRow {
  _id: string;
  email: string;
  source: string | null;
  createdAt: number;
  unsubscribedAt?: number | null;
}

interface NewsletterDoc {
  _id: string;
  subject: string;
  preheader: string;
  content: DocNode;
  format?: NewsletterFormat;
  html?: string;
  status: NewsletterStatus;
  sentAt: number | null;
  sentCount: number;
  failedCount: number;
  queuedCount?: number;
  /** Sent before the queue kept the counts. */
  sentBefore?: number;
  /** The preheader or the opening words, written at send time for the partner app. */
  summary?: string;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  createdByName: string;
  revision: number;
}

function subscribers(db: Db) {
  return collection<SubscriberRow>(db, COLLECTIONS.subscribers);
}

function newsletters(db: Db) {
  return collection<NewsletterDoc>(db, COLLECTIONS.newsletters);
}

function toSubscriber(doc: SubscriberRow): Subscriber {
  return {
    id: doc._id,
    email: doc.email,
    source: doc.source ?? null,
    createdAt: doc.createdAt,
    unsubscribedAt: doc.unsubscribedAt ?? null,
  };
}

function toNewsletter(doc: NewsletterDoc): Newsletter {
  return {
    id: doc._id,
    subject: doc.subject,
    preheader: doc.preheader,
    content: doc.content,
    format: doc.format ?? "doc",
    html: doc.html ?? "",
    status: doc.status,
    sentAt: doc.sentAt,
    sentCount: doc.sentCount,
    failedCount: doc.failedCount,
    queuedCount: doc.queuedCount ?? 0,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    createdByName: doc.createdByName,
    revision: doc.revision,
  };
}

export function unsubscribeToken(subscriberId: string): string {
  return tokenId(`unsubscribe:${subscriberId}`);
}

export function unsubscribeLink(origin: string, subscriberId: string): string {
  return `${origin}/unsubscribe?s=${encodeURIComponent(subscriberId)}&t=${unsubscribeToken(subscriberId)}`;
}

function oneClickHeaders(origin: string, subscriberId: string): Record<string, string> {
  return {
    "List-Unsubscribe": `<${origin}/api/public/unsubscribe?s=${encodeURIComponent(subscriberId)}&t=${unsubscribeToken(subscriberId)}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

/** Removes an address from future sends. Shared by the public link and the console. */
export async function unsubscribe(db: Db, subscriberId: string): Promise<boolean> {
  const res = await subscribers(db).updateOne(
    { _id: subscriberId, unsubscribedAt: null },
    { $set: { unsubscribedAt: Date.now() } },
  );
  return res.matchedCount > 0;
}

export async function welcomeEmail(db: Db, origin: string, subscriber: { _id: string; email: string }): Promise<MailMessage> {
  const template = await readTemplate(db, "subscribe-welcome");
  const rendered = renderWith(template, { text: { unsubscribeLink: unsubscribeLink(origin, subscriber._id) }, origin });
  return { to: subscriber.email, ...rendered, headers: oneClickHeaders(origin, subscriber._id) };
}

async function newsletterEmail(
  db: Db,
  origin: string,
  letter: Pick<NewsletterDoc, "subject" | "preheader" | "content" | "format" | "html">,
  to: { id: string; email: string },
): Promise<MailMessage> {
  if (letter.format === "html") {
    const link = unsubscribeLink(origin, to.id);
    const html = pastedNewsletterHtml(letter.html ?? "", { unsubscribeLink: link, preheader: letter.preheader });
    return {
      to: to.email,
      subject: letter.subject.trim() || "AV Homes",
      html,
      text: `${htmlToText(html)}\n\nUnsubscribe: ${link}`,
      headers: oneClickHeaders(origin, to.id),
    };
  }
  const wrapper = await readTemplate(db, "newsletter");
  const link = unsubscribeLink(origin, to.id);
  const rendered = renderWith(
    wrapper,
    {
      text: { subject: letter.subject, content: docToEmailText(letter.content), unsubscribeLink: link },
      html: { content: docToEmailHtml(letter.content) },
      origin,
    },
    letter.preheader,
  );
  return { to: to.email, ...rendered, headers: oneClickHeaders(origin, to.id) };
}

const SUMMARY_MAX = 110;

/** The preheader, else the opening words, cut at a word so a card can hold it whole. */
export function newsSummary(letter: Pick<NewsletterDoc, "preheader" | "content" | "format" | "html">): string {
  const preheader = letter.preheader.trim();
  if (preheader !== "") return preheader.length > SUMMARY_MAX ? `${preheader.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : preheader;
  const raw = letter.format === "html" ? htmlToText(sanitizeEmailHtml(letter.html ?? "")) : docToEmailText(letter.content);
  // A heading runs into the line under it once the breaks go, so each line ends in a stop.
  const text = raw
    .split(/\n+/u)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter((line) => line !== "")
    .map((line) => (/[.!?:…]$/u.test(line) ? line : `${line}.`))
    .join(" ");
  if (text.length <= SUMMARY_MAX) return text;
  const cut = text.slice(0, SUMMARY_MAX);
  const atWord = cut.lastIndexOf(" ");
  return `${(atWord > 60 ? cut.slice(0, atWord) : cut).trimEnd()}…`;
}

function toNewsItem(doc: NewsletterDoc): NewsItem {
  return {
    id: doc._id,
    subject: doc.subject.trim() || "AV Homes",
    summary: doc.summary ?? newsSummary(doc),
    sentAt: doc.sentAt ?? doc.updatedAt,
  };
}

/**
 * Newsletters sent since `sinceMs` for one reader, newest first. None at all
 * for an address that unsubscribed: leaving the list means leaving it everywhere.
 */
export async function recentNewsFor(db: Db, email: string, sinceMs: number, limit: number): Promise<NewsItem[]> {
  const row = await subscribers(db).findOne({ email }, { projection: { unsubscribedAt: 1 } });
  if (row?.unsubscribedAt) return [];
  const docs = await newsletters(db)
    .find({ status: { $in: ["sending", "sent"] }, sentAt: { $gte: sinceMs } }, { projection: { content: 0, html: 0 } })
    .sort({ sentAt: -1, _id: -1 })
    .limit(limit)
    .toArray();
  return docs.map(toNewsItem);
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

/**
 * Puts addresses on the list that are not on it, and touches nothing else:
 * never re-subscribes a leaver, because an import is not their consent. The
 * count is how many were new.
 */
export async function ensureOnList(db: Db, emails: readonly string[], source: string): Promise<number> {
  const now = Date.now();
  const clean = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => EMAIL_SHAPE.test(e)))];
  let added = 0;
  for (const address of clean) {
    const res = await subscribers(db).updateOne(
      { email: address },
      { $setOnInsert: { _id: newId("sub", now), email: address, source, createdAt: now, updatedAt: now, confirmedAt: null } },
      { upsert: true },
    );
    if (res.upsertedCount > 0) added += 1;
  }
  return added;
}

/** Which of these addresses said no. The partner app's own notice of a send skips them. */
export async function unsubscribedAmong(db: Db, emails: readonly string[]): Promise<Set<string>> {
  if (emails.length === 0) return new Set();
  const rows = await subscribers(db)
    .find({ email: { $in: [...new Set(emails)] }, unsubscribedAt: { $ne: null } }, { projection: { email: 1 } })
    .toArray();
  return new Set(rows.map((row) => row.email));
}

/**
 * A sent newsletter for one reader to open in the partner app: the email as it
 * went out, with their own unsubscribe link when they are on the list.
 */
export async function newsletterArticle(db: Db, origin: string, id: string, email: string): Promise<NewsArticle | null> {
  const doc = await newsletters(db).findOne({ _id: id, status: { $in: ["sending", "sent"] }, sentAt: { $ne: null } });
  if (!doc) return null;
  const row = await subscribers(db).findOne({ email }, { projection: { _id: 1 } });
  const message = appendSignature(
    await newsletterEmail(db, origin, doc, { id: row?._id ?? "", email }),
    await companySignature(db, signatureOrigin({ url: origin })),
  );
  return { ...toNewsItem(doc), html: message.html ?? "" };
}

/* ─────────────────────────────── schemas ──────────────────────────────── */

const SubscriberQuery = z
  .object({
    q: str().max(200).optional(),
    status: z.enum(["active", "unsubscribed", "all"]).optional(),
    limit: str().optional(),
  })
  .strict();

const AddSubscribersBody = z
  .object({ emails: z.array(str().max(320)).min(1).max(2000) })
  .strict();

const NewsletterBody = z
  .object({
    subject: str().max(200).trim(),
    preheader: str().max(200).trim().default(""),
    content: z.unknown(),
    format: z.enum(NEWSLETTER_FORMATS).default("doc"),
    html: z.string().max(500_000).default(""),
    baseRevision: z.number().int().min(0),
  })
  .strict();

/** A draft to render without saving it, so a preview can follow typing. */
const PreviewBody = z
  .object({
    subject: str().max(200).default(""),
    preheader: str().max(200).default(""),
    content: z.unknown().optional(),
    format: z.enum(NEWSLETTER_FORMATS).default("doc"),
    html: z.string().max(500_000).default(""),
  })
  .strict();

const SendBody = z
  .object({
    mode: z.enum(["test", "all"]),
    baseRevision: z.number().int().min(0),
  })
  .strict();

/** RFC 4180 quoting, and a leading quote on anything a spreadsheet would run as a formula. */
function csvCell(value: string): string {
  const guarded = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;
  return `"${guarded.replace(/"/gu, '""')}"`;
}

/** What the mail queue needs to send a newsletter. Rendered per person at send time, so a late unsubscribe counts. */
export const newsletterSource: BulkSource = {
  async render(db, ref) {
    const [letter, person] = await Promise.all([
      newsletters(db).findOne({ _id: ref.batchId }),
      subscribers(db).findOne({ _id: ref.refId, unsubscribedAt: null }, { projection: { email: 1 } }),
    ]);
    if (!letter || !person) return null;
    return newsletterEmail(db, ref.origin, letter, { id: person._id, email: person.email });
  },
  async sync(db) {
    const going = await newsletters(db)
      .find({ status: "sending", queuedCount: { $gt: 0 } }, { projection: { _id: 1, sentBefore: 1 } })
      .toArray();
    for (const { _id, sentBefore = 0 } of going) {
      const { sent, failed, left } = await bulkCounts(db, _id);
      await newsletters(db).updateOne(
        { _id, status: "sending" },
        { $set: { sentCount: sentBefore + sent, failedCount: failed, ...(left === 0 ? { status: "sent" as const } : {}) } },
      );
    }
  },
};

/** Sends a newsletter again to the people it did not reach. Anybody who has since unsubscribed is left out. */
export const missedNewsletters: MissedMailSender = {
  async find(db, subject) {
    const letter = await newsletters(db).findOne(
      { subject, sentAt: { $ne: null }, status: { $in: ["sending", "sent"] } },
      { sort: { sentAt: -1 }, projection: { _id: 1 } },
    );
    return letter?._id ?? null;
  },
  async send(db, id, emails, ctx) {
    const [letter, people] = await Promise.all([
      newsletters(db).findOne({ _id: id }),
      subscribers(db).find({ email: { $in: emails }, unsubscribedAt: null }, { projection: { _id: 1, email: 1 } }).toArray(),
    ]);
    if (!letter || people.length === 0) return 0;
    await dropFailedBulk(db, id, people.map((p) => p._id));
    await enqueueBulk(
      db,
      { batchId: id, origin: ctx.origin, subject: letter.subject },
      people.map((p) => ({ id: p._id, email: p.email })),
    );
    const sentBefore = letter.sentBefore ?? (letter.queuedCount ? 0 : letter.sentCount);
    const { sent, failed, left } = await bulkCounts(db, id);
    await newsletters(db).updateOne(
      { _id: id },
      {
        $set: {
          status: "sending",
          sentBefore,
          sentCount: sentBefore + sent,
          failedCount: failed,
          queuedCount: sentBefore + sent + failed + left,
          updatedAt: Date.now(),
        },
      },
    );
    return people.length;
  },
};

export function audienceAdminRoutes(deps: {
  mailer: Mailer;
  /** Tells the partner app's phones a newsletter went out. Never throws. */
  announce?: (db: Db, letter: NewsItem) => Promise<void>;
  /** The partners' addresses, put on the list before every send so none is left out. */
  partners?: (db: Db) => Promise<{ email: string }[]>;
}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  /* ── subscribers ── */

  routes.get("/admin/subscribers", requireAuth(), async (c) => {
    const q = readQuery(c, SubscriberQuery);
    const db = await currentDb(c);
    const filter: Record<string, unknown> = {};
    if ((q.status ?? "active") === "active") filter.unsubscribedAt = null;
    if (q.status === "unsubscribed") filter.unsubscribedAt = { $ne: null };
    if (q.q) filter.email = { $regex: q.q.toLowerCase().replace(/[.*+?^${}()|[\]\\]/gu, "\\$&") };
    const docs = await subscribers(db)
      .find(filter, { sort: { createdAt: -1 }, limit: Math.min(Math.max(Number(q.limit) || 500, 1), 1000), projection: { _id: 1, email: 1, source: 1, createdAt: 1, unsubscribedAt: 1 } })
      .toArray();
    const [active, total] = await Promise.all([
      subscribers(db).countDocuments({ unsubscribedAt: null }),
      subscribers(db).countDocuments({}),
    ]);
    return c.json({ items: docs.map(toSubscriber), active, unsubscribed: total - active });
  });

  routes.post("/admin/subscribers", requireAuth(), async (c) => {
    const { emails } = await readJson(c, AddSubscribersBody);
    const db = await currentDb(c);
    const added = await ensureOnList(db, emails, "console");
    return c.json({ added, skipped: emails.length - added });
  });

  routes.post("/admin/subscribers/:id/unsubscribe", requireAuth(), async (c) => {
    const id = pathParam(c, "id");
    const db = await currentDb(c);
    if (!(await subscribers(db).findOne({ _id: id }))) throw new NotFoundError(`subscriber ${id}`);
    await unsubscribe(db, id);
    auditEntityId(c, id);
    return c.json({ ok: true });
  });

  routes.get("/admin/subscribers/export", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const docs = await subscribers(db).find({ unsubscribedAt: null }, { sort: { createdAt: 1 } }).toArray();
    const rows = [
      "email,source,subscribed_at",
      ...docs.map((d) => [d.email, d.source ?? "", new Date(d.createdAt).toISOString()].map(csvCell).join(",")),
    ];
    return new Response(rows.join("\n"), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="subscribers.csv"',
        "cache-control": "no-store",
      },
    });
  });

  /* ── newsletters ── */

  routes.get("/admin/newsletters", requireAuth(), async (c) => {
    const docs = await newsletters(await currentDb(c)).find({}, { sort: { createdAt: -1 }, limit: 100 }).toArray();
    return c.json({ items: docs.map(toNewsletter) });
  });

  routes.post("/admin/newsletters", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    // A starter template arrives here; an empty body is a blank newsletter.
    const start = await readJsonOrEmpty(
      c,
      z
        .object({
          subject: str().max(200).default(""),
          preheader: str().max(200).default(""),
          content: z.unknown().optional(),
        })
        .strict(),
    );
    const now = Date.now();
    const doc: NewsletterDoc = {
      _id: newId("nwsl", now),
      subject: start.subject.trim(),
      preheader: start.preheader.trim(),
      content: start.content === undefined ? emptyDoc() : validateDoc(start.content),
      format: "doc",
      html: "",
      status: "draft",
      sentAt: null,
      sentCount: 0,
      failedCount: 0,
      createdAt: now,
      updatedAt: now,
      createdBy: user.id,
      createdByName: user.displayName,
      revision: 1,
    };
    await newsletters(db).insertOne(doc);
    auditEntityId(c, doc._id);
    return c.json({ newsletter: toNewsletter(doc) }, 201);
  });

  routes.get("/admin/newsletters/:id", requireAuth(), async (c) => {
    const id = pathParam(c, "id");
    const doc = await newsletters(await currentDb(c)).findOne({ _id: id });
    if (!doc) throw new NotFoundError(`newsletter ${id}`);
    return c.json({ newsletter: toNewsletter(doc) });
  });

  routes.put("/admin/newsletters/:id", requireAuth(), async (c) => {
    const id = pathParam(c, "id");
    const body = await readJson(c, NewsletterBody);
    const content = validateDoc(body.content);
    const db = await currentDb(c);
    const after = await newsletters(db).findOneAndUpdate(
      { _id: id, revision: body.baseRevision, status: "draft" },
      {
        $set: {
          subject: body.subject,
          preheader: body.preheader,
          content,
          format: body.format,
          html: sanitizeEmailHtml(body.html),
          updatedAt: Date.now(),
        },
        $inc: { revision: 1 },
      },
      { returnDocument: "after" },
    );
    if (!after) {
      const current = await newsletters(db).findOne({ _id: id });
      if (!current) throw new NotFoundError(`newsletter ${id}`);
      if (current.status !== "draft") {
        throw new PreconditionFailedError("newsletter_sent", { detail: "This newsletter has already been sent and can no longer be edited." });
      }
      throw new StaleWriteError("newsletter", body.baseRevision, current.revision, toNewsletter(current));
    }
    return c.json({ newsletter: toNewsletter(after) });
  });

  routes.delete("/admin/newsletters/:id", requireAuth(), async (c) => {
    const id = pathParam(c, "id");
    const res = await newsletters(await currentDb(c)).deleteOne({ _id: id, status: "draft" });
    if (res.deletedCount === 0) {
      throw new PreconditionFailedError("newsletter_not_draft", { detail: "Only a draft can be deleted." });
    }
    return c.json({ ok: true });
  });

  routes.post("/admin/newsletters/:id/preview", requireAuth(), async (c) => {
    const id = pathParam(c, "id");
    const db = await currentDb(c);
    if (!(await newsletters(db).findOne({ _id: id }, { projection: { _id: 1 } }))) throw new NotFoundError(`newsletter ${id}`);
    const draft = await readJson(c, PreviewBody);
    const content = draft.content === undefined ? emptyDoc() : validateDoc(draft.content);
    const email = appendSignature(
      await newsletterEmail(db, requestOrigin(c.req), { ...draft, content }, { id: "preview", email: "" }),
      await companySignature(db, signatureOrigin(c.req)),
    );
    return c.json({ email: { subject: email.subject, html: email.html, text: email.text } });
  });

  /**
   * `test` sends one copy to the caller. `all` claims the draft (draft to
   * sending, so a double click cannot send twice) and queues one email per
   * subscriber. The queue sends them within the daily limit, and `newsletterSource`
   * keeps the counts.
   */
  routes.post("/admin/newsletters/:id/send", requireAuth(), async (c) => {
    const id = pathParam(c, "id");
    const body = await readJson(c, SendBody);
    const db = await currentDb(c);
    const user = currentUser(c);
    const origin = requestOrigin(c.req);
    const ctx = { requestId: c.get("requestId"), route: "POST /admin/newsletters/:id/send" };

    const doc = await newsletters(db).findOne({ _id: id });
    if (!doc) throw new NotFoundError(`newsletter ${id}`);
    if (doc.subject.trim() === "") throw new BadRequestError("Give the newsletter a subject before sending it.");
    if ((doc.format ?? "doc") === "html" && (doc.html ?? "").trim() === "") {
      throw new BadRequestError("Paste the HTML design before sending it.");
    }

    if (body.mode === "test") {
      const message = await newsletterEmail(db, origin, doc, { id: "test", email: user.email });
      const sent = await trySend(deps.mailer, { ...message, subject: `[Test] ${message.subject}`, neverQueue: true }, ctx);
      if (!sent) throw new BadRequestError("The test could not be sent. Check Email delivery under Settings.");
      return c.json({ sent: 1, to: user.email });
    }

    await deps.mailer.assertConfigured();
    const claimed = await newsletters(db).findOneAndUpdate(
      { _id: id, status: "draft", revision: body.baseRevision },
      { $set: { status: "sending", updatedAt: Date.now() }, $inc: { revision: 1 } },
      { returnDocument: "after" },
    );
    if (!claimed) {
      throw new PreconditionFailedError("newsletter_not_sendable", {
        detail: "This newsletter changed or was already sent. Reload it before sending.",
      });
    }

    // A partner who signed up before the list did, or whose sign-up failed to
    // reach it, is added now rather than missed. A leaver stays a leaver.
    if (deps.partners) {
      const people = await deps.partners(db);
      await ensureOnList(db, people.map((person) => person.email), "partner");
    }
    const audience = await subscribers(db)
      .find({ unsubscribedAt: null }, { projection: { _id: 1, email: 1 } })
      .toArray();
    try {
      await enqueueBulk(
        db,
        { batchId: id, origin, subject: claimed.subject },
        audience.map((s) => ({ id: s._id, email: s.email })),
      );
    } catch (err) {
      // Back to a draft to try again. Anybody it already reached stays recorded and is not sent a second copy.
      await dropWaitingBulk(db, id);
      await newsletters(db).updateOne({ _id: id, status: "sending" }, { $set: { status: "draft" }, $inc: { revision: 1 } });
      throw err;
    }

    const now = Date.now();
    const after = await newsletters(db).findOneAndUpdate(
      { _id: id },
      {
        $set: {
          status: audience.length === 0 ? "sent" : "sending",
          sentAt: now,
          queuedCount: audience.length,
          summary: newsSummary(claimed),
          updatedAt: now,
        },
        $inc: { revision: 1 },
      },
      { returnDocument: "after" },
    );
    if (after && deps.announce) {
      try {
        await deps.announce(db, toNewsItem(after));
      } catch (err) {
        console.error("[newsletter]", JSON.stringify({ id, announce: err instanceof Error ? err.message : String(err) }));
      }
    }
    return c.json({ newsletter: after ? toNewsletter(after) : null, queued: audience.length });
  });

  return routes;
}

/** One-click unsubscribe, from the email link or a mail client's List-Unsubscribe button. */
export function unsubscribePublicRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.post("/public/unsubscribe", async (c) => {
    const s = c.req.query("s") ?? "";
    const t = c.req.query("t") ?? "";
    // Same answer for a bad token and an unknown id, so the route reveals nothing.
    if (s === "" || t.length !== 64 || unsubscribeToken(s) !== t) {
      throw new BadRequestError("This unsubscribe link is not valid.");
    }
    await unsubscribe(await currentDb(c), s);
    return c.json({ ok: true });
  });
  return routes;
}
