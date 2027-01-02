import { Hono, type Context } from "hono";
import { z } from "zod";
import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import {
  ForbiddenError,
  NotFoundError,
  newId,
  currentDb,
  currentUser,
  deploymentOrigin,
  pathParam,
  readJson,
  str,
  trySend,
  type AppEnv,
  type Mailer,
} from "@avhomes/core";
import {
  EMAIL_TEMPLATES,
  EMAIL_TEMPLATE_KEYS,
  SIGNATURE_SLOT,
  appendSignature,
  type RenderedSignature,
  docToText,
  type DocNode,
  TEMPLATE_REQUEST_STATUSES,
  type EmailTemplate,
  type EmailTemplateKey,
  type NotificationInput,
  type TemplateRequest,
  type TemplateRequestStatus,
} from "@avhomes/contracts";
import { requireAuth } from "@avhomes/identity";
import { htmlToText, sanitizeEmailHtml } from "./html";
import { companySignature, enquirySignature, signatureOrigin } from "./signature";

export { htmlToText, sanitizeEmailHtml };

/**
 * Editable email templates, and the one HTML layout every email is sent in.
 *
 * A template is plain text with `{{placeholders}}`. Plain text on purpose: it is
 * what a person can edit without breaking, and the HTML version is derived from
 * it (paragraphs, links made clickable, the conversation drawn as a thread), so
 * the two copies in one email cannot say different things.
 */

interface TemplateDoc {
  _id: EmailTemplateKey;
  subject: string;
  body: string;
  updatedAt: number;
  updatedByName: string;
}

function templates(db: Db) {
  return collection<TemplateDoc>(db, COLLECTIONS.emailTemplates);
}

function isTemplateKey(value: string): value is EmailTemplateKey {
  return (EMAIL_TEMPLATE_KEYS as readonly string[]).includes(value);
}

export async function readTemplate(db: Db, key: EmailTemplateKey): Promise<EmailTemplate> {
  const doc = await templates(db).findOne({ _id: key });
  const info = EMAIL_TEMPLATES[key];
  return {
    key,
    subject: doc?.subject ?? info.defaultSubject,
    body: doc?.body ?? info.defaultBody,
    customised: Boolean(doc),
    updatedAt: doc?.updatedAt ?? null,
    updatedByName: doc?.updatedByName ?? null,
  };
}

/* ──────────────────────────────── render ──────────────────────────────── */

export interface ConversationLine {
  who: string;
  at: number;
  body: string;
  fromTeam: boolean;
}

/** Values for placeholders. `html` holds pre-rendered blocks (conversation, content) that must not be escaped. */
export interface EmailVars {
  text: Record<string, string>;
  html?: Record<string, string>;
  /** Where the logo is loaded from. Defaults to the deployment's own origin. */
  origin?: string;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const PLACEHOLDER = /\{\{\s*([a-zA-Z]+)\s*\}\}/gu;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function linkify(escaped: string): string {
  return escaped.replace(
    /https?:\/\/[^\s<]+[^\s<.,;:!?)]/gu,
    (url) => `<a href="${url}" style="color:#8f2d4a;text-decoration:underline">${url}</a>`,
  );
}

export function conversationText(lines: readonly ConversationLine[]): string {
  return lines.map((l) => `${l.who} · ${new Date(l.at).toUTCString()}\n${l.body}`).join("\n\n");
}

export function conversationHtml(lines: readonly ConversationLine[]): string {
  return lines
    .map(
      (l) => `<div style="margin:0 0 12px;${l.fromTeam ? "padding-left:24px" : "padding-right:24px"}">
  <div style="font-size:12px;color:#64748b;margin-bottom:4px">${escapeHtml(l.who)} · ${escapeHtml(
    new Date(l.at).toUTCString(),
  )}</div>
  <div style="border-radius:12px;padding:10px 14px;font-size:14px;line-height:1.5;white-space:pre-wrap;${
    l.fromTeam ? "background:#8f2d4a;color:#ffffff" : "background:#eef1f6;color:#1e1b2e"
  }">${linkify(escapeHtml(l.body))}</div>
</div>`,
    )
    .join("\n");
}

/** `[label](https://...)` in a template: the label becomes the link in HTML, and reads "label: url" in text. */
const LABELLED = /\[([^\]\n]+)\]\((https?:\/\/[^\s)<]+)\)/gu;
const LINK = /\[([^\]\n]+)\]\((https?:\/\/[^\s)<]+)\)|(https?:\/\/[^\s<]+[^\s<.,;:!?)])/gu;
const LINK_STYLE = "color:#8f2d4a;text-decoration:underline";

/** Fills a plain text template. Unknown placeholders are left blank rather than printed raw. */
function fillText(template: string, vars: EmailVars): string {
  return template
    .replace(PLACEHOLDER, (_, name: string) => vars.text[name] ?? "")
    .replace(LABELLED, "$1: $2")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** Escapes a filled block and makes its links clickable, leaving pre-rendered HTML values untouched. */
function blockHtml(block: string, vars: EmailVars, linkStyle = LINK_STYLE): string {
  const rich: string[] = [];
  const filled = block.replace(PLACEHOLDER, (_, name: string) => {
    const html = vars.html?.[name];
    if (html === undefined) return vars.text[name] ?? "";
    rich.push(html);
    return `\u0000${rich.length - 1}\u0000`;
  });
  return escapeHtml(filled)
    .replace(LINK, (_, label: string | undefined, href: string | undefined, bare: string | undefined) =>
      label && href
        ? `<a href="${href}" style="${linkStyle}">${label}</a>`
        : `<a href="${bare}" style="${linkStyle}">${bare}</a>`,
    )
    .replace(/\u0000(\d+)\u0000/gu, (_, i: string) => rich[Number(i)] ?? "");
}

/**
 * Paragraphs from blank lines; a line that is only an HTML placeholder becomes
 * that block. A closing unsubscribe line gets the signature slot above it.
 */
function fillHtml(template: string, vars: EmailVars): string {
  const blocks = template.split(/\n{2,}/u);
  const unsubscribeAt = blocks.findLastIndex(
    (block, i) => i > 0 && i >= blocks.length - 2 && /\{\{\s*unsubscribeLink\s*\}\}/u.test(block),
  );
  return blocks
    .map((block, i) => {
      const slot = i === unsubscribeAt ? `${SIGNATURE_SLOT}\n` : "";
      const only = block.trim().match(/^\{\{\s*([a-zA-Z]+)\s*\}\}$/u);
      if (only && vars.html?.[only[1] ?? ""] !== undefined) return `${slot}${vars.html[only[1] ?? ""]}`;
      if (i === unsubscribeAt) {
        // The way out reads as small print under the message, never as part of it.
        const labelled = block.replace(/(?<!\]\()\{\{\s*unsubscribeLink\s*\}\}/gu, "[Unsubscribe]({{unsubscribeLink}})");
        const html = blockHtml(
          labelled,
          vars,
          "display:inline-block;margin:8px 0 0;padding:5px 14px;border:1px solid #cbd5e1;border-radius:999px;color:#64748b;font-size:12px;text-decoration:none",
        );
        return `${slot}<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #eee5ea;font-size:12px;line-height:1.5;color:#94a3b8">${html.replace(/\n/gu, "<br>")}</p>`;
      }
      const html = blockHtml(block, vars);
      // An optional placeholder left empty (a decline with no reason) leaves no blank paragraph behind.
      if (html.trim() === "") return slot;
      return `${slot}<p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#1e1b2e">${html.replace(/\n/gu, "<br>")}</p>`;
    })
    .join("\n");
}

export function emailLayout(inner: string, preheader = "", origin = deploymentOrigin({ url: "" })): string {
  const logo = `${origin}/brand/logo-h.png`;
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f6f3f5;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif">
<span style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f3f5;padding:24px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="padding:22px 28px 18px;border-bottom:3px solid #8f2d4a"><a href="${escapeHtml(origin)}" style="text-decoration:none"><img src="${escapeHtml(logo)}" width="180" height="39" alt="AV Homes Ltd" style="display:block;border:0;width:180px;height:auto;max-width:100%;color:#8f2d4a;font-size:18px;font-weight:700"></a></td></tr>
<tr><td style="padding:28px">${inner}${inner.includes(SIGNATURE_SLOT) ? "" : SIGNATURE_SLOT}</td></tr>
</table>
<p style="font-size:12px;color:#94a3b8;margin:16px 0 0">AV Homes Ltd · Future-Ready Prime Living. Today</p>
</td></tr></table>
</body></html>`;
}

export function renderWith(template: { subject: string; body: string }, vars: EmailVars, preheader = ""): RenderedEmail {
  return {
    subject: fillText(template.subject, vars).replace(/\s+/gu, " ").trim() || "AVHomes",
    text: fillText(template.body, vars),
    html: emailLayout(fillHtml(template.body, vars), preheader, vars.origin || undefined),
  };
}

export async function renderEmail(db: Db, key: EmailTemplateKey, vars: EmailVars, preheader = ""): Promise<RenderedEmail> {
  return renderWith(await readTemplate(db, key), vars, preheader);
}

/* ─────────────────────────── rich text to email ────────────────────────── */

function marksWrap(text: string, marks: DocNode["marks"]): string {
  let out = escapeHtml(text);
  for (const mark of marks ?? []) {
    if (mark.type === "bold") out = `<strong>${out}</strong>`;
    else if (mark.type === "italic") out = `<em>${out}</em>`;
    else if (mark.type === "underline") out = `<u>${out}</u>`;
    else if (mark.type === "strike") out = `<s>${out}</s>`;
    else if (mark.type === "code") out = `<code style="background:#eef1f6;padding:1px 4px;border-radius:4px">${out}</code>`;
    else if (mark.type === "link") {
      const href = String(mark.attrs?.href ?? "");
      if (/^(https?:|mailto:)/iu.test(href)) {
        out = `<a href="${escapeHtml(href)}" style="color:#8f2d4a;text-decoration:underline">${out}</a>`;
      }
    }
  }
  return out;
}

const P = "margin:0 0 16px;font-size:15px;line-height:1.6;color:#1e1b2e";

/** The journal editor's document as email-safe HTML: inline styles only, no classes, no scripts. */
export function docToEmailHtml(node: DocNode): string {
  const kids = () => (node.content ?? []).map(docToEmailHtml).join("");
  switch (node.type) {
    case "doc":
      return kids();
    case "text":
      return marksWrap(node.text ?? "", node.marks);
    case "paragraph":
      return `<p style="${P}">${kids() || "&nbsp;"}</p>`;
    case "heading": {
      const level = Math.min(3, Math.max(1, Number(node.attrs?.level ?? 2)));
      const size = level === 1 ? 26 : level === 2 ? 21 : 17;
      return `<h${level} style="margin:24px 0 12px;font-size:${size}px;line-height:1.3;color:#1e1b2e">${kids()}</h${level}>`;
    }
    case "blockquote":
      return `<blockquote style="margin:0 0 16px;padding:4px 0 4px 16px;border-left:3px solid #8f2d4a;color:#475569">${kids()}</blockquote>`;
    case "bulletList":
    case "taskList":
      return `<ul style="margin:0 0 16px;padding-left:22px">${kids()}</ul>`;
    case "orderedList":
      return `<ol style="margin:0 0 16px;padding-left:22px">${kids()}</ol>`;
    case "listItem":
    case "taskItem":
      return `<li style="font-size:15px;line-height:1.6;color:#1e1b2e">${kids().replace(/margin:0 0 16px/gu, "margin:0")}</li>`;
    case "codeBlock":
      return `<pre style="margin:0 0 16px;background:#eef1f6;padding:12px;border-radius:8px;font-size:13px;white-space:pre-wrap">${kids()}</pre>`;
    case "horizontalRule":
      return `<hr style="border:0;border-top:1px solid #e2e8f0;margin:24px 0">`;
    case "hardBreak":
      return "<br>";
    case "image": {
      const src = String(node.attrs?.src ?? "");
      if (!/^https:\/\//iu.test(src)) return "";
      const alt = escapeHtml(String(node.attrs?.alt ?? ""));
      return `<p style="margin:0 0 16px"><img src="${escapeHtml(src)}" alt="${alt}" width="544" style="max-width:100%;height:auto;border-radius:10px;display:block"></p>`;
    }
    case "table":
      return `<table role="presentation" cellpadding="6" style="border-collapse:collapse;margin:0 0 16px;width:100%">${kids()}</table>`;
    case "tableRow":
      return `<tr>${kids()}</tr>`;
    case "tableHeader":
      return `<th style="border:1px solid #e2e8f0;text-align:left;font-size:14px">${kids().replace(/margin:0 0 16px/gu, "margin:0")}</th>`;
    case "tableCell":
      return `<td style="border:1px solid #e2e8f0;font-size:14px">${kids().replace(/margin:0 0 16px/gu, "margin:0")}</td>`;
    case "listingCard":
      return listingCardHtml(node.attrs ?? {});
    case "callout":
      return calloutHtml(node.attrs ?? {});
    default:
      return kids();
  }
}

function attr(attrs: Record<string, unknown>, key: string): string {
  const value = attrs[key];
  return typeof value === "string" ? value : "";
}

/** Tables, not divs: Outlook and older Gmail apps ignore most layout CSS. */
function listingCardHtml(attrs: Record<string, unknown>): string {
  const title = escapeHtml(attr(attrs, "title"));
  const blurb = escapeHtml(attr(attrs, "blurb"));
  const price = escapeHtml(attr(attrs, "price"));
  const href = attr(attrs, "href");
  const image = attr(attrs, "imageUrl");
  const safeHref = /^https?:\/\//iu.test(href) ? escapeHtml(href) : "";
  const picture = /^https:\/\//iu.test(image)
    ? `<tr><td style="padding:0"><img src="${escapeHtml(image)}" alt="${title}" width="542" style="display:block;width:100%;max-width:542px;height:auto;border-radius:12px 12px 0 0"></td></tr>`
    : "";
  return [
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 14px;border:1px solid #eadfe4;border-radius:12px;background:#fbf7f9;border-collapse:separate">`,
    picture,
    `<tr><td style="padding:16px 18px">`,
    title ? `<p style="margin:0 0 4px;font-size:15px;line-height:1.4;font-weight:700;color:#1e1b2e">${title}</p>` : "",
    blurb ? `<p style="margin:0 0 10px;font-size:13px;line-height:1.55;color:#64748b">${blurb}</p>` : "",
    price ? `<p style="margin:0 0 10px;font-size:19px;line-height:1.3;font-weight:700;color:#8f2d4a">${price}</p>` : "",
    safeHref
      ? `<a href="${safeHref}" style="font-size:13px;font-weight:600;color:#8f2d4a;text-decoration:underline">See the listing &rsaquo;</a>`
      : "",
    `</td></tr></table>`,
  ].join("");
}

function calloutHtml(attrs: Record<string, unknown>): string {
  const eyebrow = escapeHtml(attr(attrs, "eyebrow"));
  const title = escapeHtml(attr(attrs, "title"));
  const text = escapeHtml(attr(attrs, "text"));
  return [
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 18px;border-radius:12px;background:#2a1420;border-collapse:separate">`,
    `<tr><td style="padding:20px 22px">`,
    eyebrow ? `<p style="margin:0 0 6px;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;font-weight:700;color:#e8a0b4">${eyebrow}</p>` : "",
    title ? `<p style="margin:0 0 8px;font-size:19px;line-height:1.35;font-weight:700;color:#ffffff">${title}</p>` : "",
    text ? `<p style="margin:0;font-size:14px;line-height:1.6;color:#e5d9de">${text}</p>` : "",
    `</td></tr></table>`,
  ].join("");
}

export function docToEmailText(doc: DocNode): string {
  return docToText(doc);
}

/* ──────────────────────────────── routes ──────────────────────────────── */

const TemplateBody = z
  .object({
    subject: str().min(1).max(200).trim(),
    body: str().min(1).max(10000),
  })
  .strict();

/** Stand-in values so a preview or test send reads like a real email. */
function sampleVars(origin: string): EmailVars {
  const lines: ConversationLine[] = [
    { who: "Ada Obi", at: Date.now() - 3_600_000, body: "Hello, is the 4 bedroom in Lekki still available?", fromTeam: false },
    { who: "AVHomes team", at: Date.now() - 1_800_000, body: "It is. Would Saturday morning suit you for a viewing?", fromTeam: true },
  ];
  return {
    text: {
      name: "Ada",
      property: "4 bedroom duplex, Lekki",
      propertyLink: `${origin}/listings`,
      agentName: "AVHomes team",
      conversation: conversationText(lines),
      replyLink: `${origin}/conversation/sample`,
      message: "Just checking whether Saturday still works for the viewing.",
      unsubscribeLink: `${origin}/unsubscribe`,
      subject: "What is new at AVHomes this month",
      content: "The newsletter you write appears here.",
      inviterName: "Tolu Ade",
      invitedAs: "to the AVHomes admin as editor",
      company: "Lekki Homes Ltd",
      signInLink: `${origin}/admin/sign-in`,
      reason: "The note an admin writes appears here.",
      appLink: `${origin}/m`,
      whatsappLink: `${origin}/wa/AV-0001`,
      constructionLink: "https://www.avconstructionsltd.com/",
      buyer: "Ada Obi",
      amount: "₦2,500,000",
      dueDate: "Friday 30 October 2026",
      paid: "₦7,500,000",
      left: "₦17,500,000",
      earned: "₦125,000",
      dealLink: `${origin}/m/deals/sample`,
      headline: "Your payment was verified",
      link: `${origin}/m/purchases`,
      senderName: "Tolu Ade",
    },
    html: {
      conversation: conversationHtml(lines),
      content: `<p style="${P}">The newsletter you write appears here.</p>`,
    },
    origin,
  };
}

interface TemplateRequestDoc {
  _id: string;
  title: string;
  description: string;
  media: string[];
  status: TemplateRequestStatus;
  requestedBy: string;
  requestedByName: string;
  createdAt: number;
  updatedAt: number;
  decidedByName: string | null;
}

function templateRequests(db: Db) {
  return collection<TemplateRequestDoc>(db, COLLECTIONS.templateRequests);
}

function toTemplateRequest(doc: TemplateRequestDoc): TemplateRequest {
  return {
    id: doc._id,
    title: doc.title,
    description: doc.description,
    media: doc.media ?? [],
    status: doc.status,
    requestedByName: doc.requestedByName,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    decidedByName: doc.decidedByName ?? null,
  };
}

const TemplateRequestBody = z
  .object({
    title: str().min(1).max(120).trim(),
    description: str().min(1).max(4000).trim(),
    // Stored URLs from the media library, so only https or our own upload path.
    media: z.array(str().max(2000).regex(/^(https:\/\/|\/api\/public\/images\/)/u, "uploaded-url")).max(12).default([]),
  })
  .strict();

const TemplateRequestUpdate = z.object({ status: z.enum(TEMPLATE_REQUEST_STATUSES) }).strict();

/** Enquiry mail is signed like a reply, by the caller or the team; the rest by the company. */
async function sampleSignature(c: Context<AppEnv>, key: EmailTemplateKey): Promise<RenderedSignature> {
  const db = await currentDb(c);
  const origin = signatureOrigin(c.req);
  return key.startsWith("enquiry-") ? enquirySignature(db, currentUser(c), origin) : companySignature(db, origin);
}

export function emailTemplateRoutes(deps: {
  mailer: Mailer;
  origin: (req: { url: string }) => string;
  notify?: (db: Db, input: NotificationInput) => Promise<void>;
}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  /* Registered before `/:key`, which would otherwise read "requests" as a template key. */
  routes.get("/admin/email-templates/requests", requireAuth(), async (c) => {
    const docs = await templateRequests(await currentDb(c)).find({}, { sort: { createdAt: -1 }, limit: 100 }).toArray();
    return c.json({ items: docs.map(toTemplateRequest) });
  });

  routes.post("/admin/email-templates/requests", requireAuth(), async (c) => {
    const body = await readJson(c, TemplateRequestBody);
    const db = await currentDb(c);
    const user = currentUser(c);
    const now = Date.now();
    const doc: TemplateRequestDoc = {
      _id: newId("treq", now),
      title: body.title,
      description: body.description,
      media: body.media,
      status: "open",
      requestedBy: user.id,
      requestedByName: user.displayName,
      createdAt: now,
      updatedAt: now,
      decidedByName: null,
    };
    await templateRequests(db).insertOne(doc);
    await deps.notify?.(db, {
      kind: "template-request",
      title: `${user.displayName} requested an email template: ${body.title}`,
      body: `${body.description}${body.media.length ? `\n\n${body.media.length} example file${body.media.length === 1 ? "" : "s"} attached.` : ""}`,
      href: `/admin/email-templates/requests#${doc._id}`,
      subjectId: doc._id,
      actorId: user.id,
      actorName: user.displayName,
    });
    return c.json({ request: toTemplateRequest(doc) }, 201);
  });

  routes.patch("/admin/email-templates/requests/:id", requireAuth(), async (c) => {
    const user = currentUser(c);
    if (user.role !== "developer") throw new ForbiddenError("only a developer can move a template request");
    const { status } = await readJson(c, TemplateRequestUpdate);
    const after = await templateRequests(await currentDb(c)).findOneAndUpdate(
      { _id: pathParam(c, "id") },
      { $set: { status, updatedAt: Date.now(), decidedByName: user.displayName } },
      { returnDocument: "after" },
    );
    if (!after) throw new NotFoundError(`template request ${pathParam(c, "id")}`);
    return c.json({ request: toTemplateRequest(after) });
  });

  // Any signed-in member: the inbox needs it to decide whether Email the buyer can send.
  routes.get("/admin/mail-status", requireAuth(), async (c) => {
    let configured = true;
    try {
      await deps.mailer.assertConfigured();
    } catch {
      configured = false;
    }
    return c.json({
      configured,
      hint: configured
        ? null
        : "An owner can paste a Hostinger API key under Settings, Email delivery, or the developer can set RESEND_API_KEY and MAIL_FROM.",
    });
  });

  routes.get("/admin/email-templates/:key", requireAuth(), async (c) => {
    const key = pathParam(c, "key");
    if (!isTemplateKey(key)) throw new NotFoundError(`template ${key}`);
    return c.json({ template: await readTemplate(await currentDb(c), key) });
  });

  routes.get("/admin/email-templates", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const items = await Promise.all(EMAIL_TEMPLATE_KEYS.map((key) => readTemplate(db, key)));
    return c.json({ items });
  });

  routes.put("/admin/email-templates/:key", requireAuth(), async (c) => {
    const key = pathParam(c, "key");
    if (!isTemplateKey(key)) throw new NotFoundError(`template ${key}`);
    const body = await readJson(c, TemplateBody);
    const db = await currentDb(c);
    await templates(db).updateOne(
      { _id: key },
      { $set: { subject: body.subject, body: body.body, updatedAt: Date.now(), updatedByName: currentUser(c).displayName } },
      { upsert: true },
    );
    return c.json({ template: await readTemplate(db, key) });
  });

  // Back to the built-in wording.
  routes.delete("/admin/email-templates/:key", requireAuth(), async (c) => {
    const key = pathParam(c, "key");
    if (!isTemplateKey(key)) throw new NotFoundError(`template ${key}`);
    const db = await currentDb(c);
    await templates(db).deleteOne({ _id: key });
    return c.json({ template: await readTemplate(db, key) });
  });

  routes.post("/admin/email-templates/:key/preview", requireAuth(), async (c) => {
    const key = pathParam(c, "key");
    if (!isTemplateKey(key)) throw new NotFoundError(`template ${key}`);
    const body = await readJson(c, TemplateBody);
    const email = renderWith(body, sampleVars(deps.origin(c.req)));
    return c.json({ email: appendSignature(email, await sampleSignature(c, key)) });
  });

  routes.post("/admin/email-templates/:key/test", requireAuth(), async (c) => {
    const key = pathParam(c, "key");
    if (!isTemplateKey(key)) throw new NotFoundError(`template ${key}`);
    const body = await readJson(c, TemplateBody);
    const user = currentUser(c);
    const email = renderWith(body, sampleVars(deps.origin(c.req)));
    const sent = await trySend(
      deps.mailer,
      {
        to: user.email,
        subject: `[Test] ${email.subject}`,
        text: email.text,
        html: email.html,
        signature: await sampleSignature(c, key),
        neverQueue: true,
      },
      { requestId: c.get("requestId"), route: "POST /admin/email-templates/:key/test" },
    );
    return c.json({ sent, to: user.email });
  });

  return routes;
}

/* ───────────────────────────── pasted HTML ────────────────────────────── */

/**
 * A pasted design sent as its own document, with the unsubscribe link filled in
 * where it asked for `{{unsubscribeLink}}`, or added as a footer when it did not:
 * every newsletter must carry one.
 */
export function pastedNewsletterHtml(html: string, vars: { unsubscribeLink: string; preheader: string }): string {
  const safe = sanitizeEmailHtml(html);
  const link = escapeHtml(vars.unsubscribeLink);
  const hasPlaceholder = /\{\{\s*unsubscribeLink\s*\}\}/u.test(safe);
  let out = safe.replace(/\{\{\s*unsubscribeLink\s*\}\}/gu, link);
  const footer = `${SIGNATURE_SLOT}<div style="text-align:center;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:12px;color:#94a3b8;padding:16px">You are receiving this because you subscribed on the AV Homes site. <a href="${link}" style="color:#64748b">Unsubscribe</a></div>`;
  const hidden = vars.preheader
    ? `<span style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(vars.preheader)}</span>`
    : "";
  if (!/<body\b/iu.test(out)) {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0">${hidden}${out}${hasPlaceholder ? "" : footer}</body></html>`;
  }
  out = out.replace(/<body\b([^>]*)>/iu, `<body$1>${hidden}`);
  return hasPlaceholder ? out : out.replace(/<\/body\s*>/iu, `${footer}</body>`);
}
