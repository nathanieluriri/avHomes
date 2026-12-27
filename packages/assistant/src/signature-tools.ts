import {
  PERSON_FIELD_LABEL,
  customSignature,
  formatPhone,
  isAdminRole,
  listWords,
  personSignatureGaps,
  renderSignature,
  signatureHtmlToText,
  textToEmailHtml,
  type RenderedSignature,
  type SignatureBlock,
  type SignatureCompany,
  type SignaturePerson,
  type SignaturePrefs,
  type SiteSettings,
} from "@avhomes/contracts";
import { z } from "zod";
import { Unclear, define, type AssistantTool, type ToolScope } from "./scope";

const BODY_MAX = 20_000;
const PARTS = ["logo", "phone", "email", "office", "website"] as const;
type Part = (typeof PARTS)[number];
const PART_ALT: Record<Exclude<Part, "logo">, string> = { phone: "Phone", email: "Email", office: "Office", website: "Website" };
const PART_LINE: Record<Exclude<Part, "logo">, string> = { phone: "Phone", email: "Email", office: "Office", website: "Web" };
const NAME_COLOUR = /font-weight:700;color:(#[0-9a-f]{6})/iu;

interface Current {
  prefs: SignaturePrefs;
  person: SignaturePerson;
  company: SignatureCompany;
}

const whoseIs = (scope: ToolScope, whose: "mine" | "team" | undefined) => {
  const picked = whose ?? "mine";
  if (picked === "team" && !isAdminRole(scope.user.role)) throw new Unclear("Only the owner and developers can change the team signature. Tell them so, and offer to change their own.");
  return picked;
};

async function currentOf(scope: ToolScope, whose: "mine" | "team"): Promise<Current> {
  const mine = await scope.read<{ prefs: SignaturePrefs; company: SignatureCompany }>("/admin/signature");
  if (whose === "mine") {
    const { displayName, title, phone, email } = scope.user;
    return { prefs: mine.prefs, company: mine.company, person: { name: displayName ?? "", title: title ?? "", phone: phone ?? "", email: email ?? "" } };
  }
  const { settings } = await scope.read<{ settings: SiteSettings }>("/admin/settings");
  return { prefs: settings.emailSignature.team, company: mine.company, person: { name: settings.teamName, title: "", phone: settings.contactPhone, email: settings.contactEmail } };
}

const isCustom = (prefs: SignaturePrefs) => prefs.mode === "custom" && prefs.body.trim() !== "";
const drawn = (now: Current): RenderedSignature => (isCustom(now.prefs) ? customSignature(now.prefs) : renderSignature(now.person, now.company));

const esc = (value: string) => value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
const digits = (value: string) => value.replace(/[^\d+]/gu, "");

function swap(body: string, html: boolean, find: string, put: string): string | null {
  if (!html) return body.includes(find) ? body.split(find).join(put) : null;
  const [was, now] = [esc(find), esc(put)];
  let found = false;
  const out = body.split(/(<[^>]+>)/u).map((piece) => {
    if (!piece.startsWith("<")) {
      const plain = piece.replace(/&nbsp;/gu, " ");
      const at = piece.includes(was) ? piece : plain.includes(was) ? plain : null;
      if (at === null) return piece;
      found = true;
      return at.split(was).join(now);
    }
    return piece.replace(/href="([^"]*)"/iu, (whole, href: string) => {
      if (/^tel:/iu.test(href)) return digits(find).length > 6 && digits(href) === digits(find) ? `href="tel:${digits(put)}"` : whole;
      return href.includes(was) ? `href="${href.split(was).join(now)}"` : whole;
    });
  });
  return found ? out.join("") : null;
}

function without(body: string, html: boolean, part: Part): string | null {
  let out: string;
  if (part === "logo") {
    if (!html) return null;
    out = body.replace(/<td width="110"[\s\S]*?<\/td>\s*<td width="1"[\s\S]*?<\/td>\s*/u, "").replace("padding:0 0 0 18px", "padding:0");
  } else if (html) out = body.replace(new RegExp(String.raw`<tr>\s*<td[^>]*><img[^>]*alt="${PART_ALT[part]}"[^>]*></td>[\s\S]*?</tr>\s*`, "u"), "");
  else out = body.split("\n").filter((line) => !line.startsWith(`${PART_LINE[part]}:`)).join("\n");
  return out === body ? null : out;
}

const Whose = z.enum(["mine", "team"]).nullish().transform((v) => v ?? undefined);
const Line = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || undefined);
const WHOSE_PROP = { type: "string", enum: ["mine", "team"], description: "team is the company's own, on invites, codes and newsletters. Default mine" };

const readSignature = define({
  description: "Reads their email signature, or the team's: the words on it, whether it is the standard one or their own, and what is missing. Use it for any question about a signature.",
  domains: null,
  status: "Reading the signature",
  properties: { whose: WHOSE_PROP },
  input: z.object({ whose: Whose }),
  run: async (scope, args) => {
    const whose = whoseIs(scope, args.whose);
    const now = await currentOf(scope, whose);
    const custom = isCustom(now.prefs);
    const gaps = whose === "mine" && !custom ? personSignatureGaps(now.person) : [];
    return {
      data: {
        whose: whose === "mine" ? "Their own" : "The team's",
        kind: custom ? "One written for them. It does not change when their details do." : "The standard AV Homes one, filled in from their details.",
        says: drawn(now).text,
        ...(gaps.length ? { missing: listWords(gaps.map((g) => PERSON_FIELD_LABEL[g])) } : {}),
      },
    };
  },
});

const draftSignature = define({
  description:
    "Draws a changed email signature and shows it with a button that saves it when they press it. Use it for every change to a signature. Pass every change they asked for in one call. Only use wording and details they gave you, never made up ones. For a new job title, name or phone on the standard signature use details.",
  domains: null,
  status: "Drawing the signature",
  properties: {
    whose: WHOSE_PROP,
    start_from: { type: "string", enum: ["draft", "saved", "standard"], description: "draft: the last one you drew in this chat, the default when there is one. saved: the one in use. standard: a fresh AV Homes one, also for going back to it" },
    details: {
      type: "object",
      description: "Their own details to change. This also updates their profile",
      properties: { name: { type: "string" }, title: { type: "string", description: "Job title" }, phone: { type: "string" } },
    },
    replace: { type: "array", description: "Words on it to swap. find must be copied exactly from it. An empty with removes them", items: { type: "object", properties: { find: { type: "string" }, with: { type: "string" } } } },
    hide: { type: "array", items: { type: "string", enum: PARTS } },
    above: { type: "string", description: "Words before it, such as Kind regards," },
    below: { type: "string", description: "Words after it, such as an RC number or a link" },
    colour: { type: "string", description: "Colour of the name and website, as #rrggbb" },
    text: { type: "string", description: "Only when they want a plain one with no layout: the whole signature" },
  },
  input: z.object({
    whose: Whose,
    start_from: z.enum(["draft", "saved", "standard"]).nullish(),
    details: z.object({ name: Line(120), title: Line(120), phone: Line(60) }).nullish(),
    replace: z.array(z.object({ find: z.string().min(1).max(300), with: z.string().max(300).nullish() })).max(10).nullish(),
    hide: z.array(z.enum(PARTS)).max(PARTS.length).nullish(),
    above: Line(300),
    below: Line(1_000),
    colour: Line(7),
    text: Line(4_000),
  }),
  run: async (scope, a) => {
    const whose = whoseIs(scope, a.whose);
    const now = await currentOf(scope, whose);
    const last = scope.drafts?.findLast((d) => d.whose === whose);
    const from = a.start_from ?? (last ? "draft" : "saved");
    const draft = from === "draft" ? last : undefined;
    const saved: SignaturePrefs = draft?.prefs ?? (from === "standard" ? { ...now.prefs, mode: "default" } : now.prefs);

    const asked = Object.entries(a.details ?? {}).filter((d): d is [string, string] => Boolean(d[1]));
    if (whose === "team" && asked.length) throw new Unclear("The team name, phone and email are the ones on the website too, so they are changed in Settings. Tell them so, and offer to change only the wording on the signature.");
    const details = { ...draft?.details, ...Object.fromEntries(asked) };
    const person: SignaturePerson = { ...now.person, ...details };
    const standard = renderSignature(person, now.company);

    let custom = isCustom(saved);
    let html = !custom || saved.format === "html";
    let body = custom ? saved.body : standard.html.replace(/^<!--[\s\S]*?-->\s*/u, "");
    const swaps = (a.replace ?? []).map((r) => ({ find: r.find, put: r.with ?? "" }));
    if (custom) {
      const before = draft ? { ...now.person, ...draft.details } : now.person;
      for (const [key, value] of asked) {
        const old = before[key as "name" | "title" | "phone"].trim();
        if (!old) throw new Unclear("Their own signature has no place for that yet. Add it with replace or below.");
        swaps.push(key === "phone" ? { find: formatPhone(old), put: formatPhone(value) } : { find: old, put: value });
      }
    }

    if (a.text) {
      body = a.text;
      html = false;
      custom = true;
    }
    for (const { find, put } of swaps) {
      const next = swap(body, html, find, put);
      if (next === null) throw new Unclear(`"${find}" is not on the signature. It says: ${html ? signatureHtmlToText(body) : body}`);
      body = next;
      custom = true;
    }
    for (const part of a.hide ?? []) {
      const next = without(body, html, part);
      if (next === null) throw new Unclear(`There is no ${part} on this signature to take off. Say so.`);
      body = next;
      custom = true;
    }
    if (a.colour) {
      if (!/^#[0-9a-f]{6}$/iu.test(a.colour)) throw new Unclear("Pass the colour as #rrggbb.");
      const old = html ? NAME_COLOUR.exec(body)?.[1] : undefined;
      if (!old) throw new Unclear("This signature is plain, so it has no colours to change. Offer to start from the standard one.");
      body = body.split(old).join(a.colour.toLowerCase());
      custom = true;
    }
    if (a.above) {
      body = html ? `${textToEmailHtml(a.above)}\n${body}` : `${a.above}\n${body}`;
      custom = true;
    }
    if (a.below) {
      body = html ? `${body}\n${textToEmailHtml(a.below).replace("margin:0 0 14px", "margin:12px 0 0")}` : `${body}\n${a.below}`;
      custom = true;
    }
    if (body.length > BODY_MAX) throw new Unclear("That signature is too long to save. Ask them to make it shorter.");

    const prefs: SignaturePrefs = custom ? { mode: "custom", format: html ? "html" : "text", body } : { ...saved, mode: "default" };
    const shown = custom ? customSignature(prefs) : standard;
    if (shown.text === drawn(now).text && shown.html === drawn(now).html) throw new Unclear(`Nothing would change, the signature is already like that. It says: ${shown.text}`);
    const changesProfile = Object.keys(details).map((k) => PERSON_FIELD_LABEL[k as "name" | "title" | "phone"]);
    const block: SignatureBlock = {
      kind: "signature",
      title: whose === "mine" ? "Your new signature" : "The team's new signature",
      period: "",
      whose,
      prefs,
      html: shown.html,
      text: shown.text,
      ...(changesProfile.length ? { details, note: `This also changes the ${listWords(changesProfile)} on your profile.` } : {}),
    };
    return {
      data: {
        shown: "The new signature is on their screen with a Use this signature button. Nothing is saved until they press it.",
        says: shown.text,
        ...(block.note ? { alsoChanges: `The ${listWords(changesProfile)} on their profile` } : {}),
        ...(custom && !isCustom(now.prefs) ? { good_to_know: `It stops following ${whose === "mine" ? "their profile and " : ""}the company details, so later changes there will not reach it.` } : {}),
      },
      block,
    };
  },
});

export const SIGNATURE_TOOLS: Record<string, AssistantTool> = { read_signature: readSignature, change_signature: draftSignature };
