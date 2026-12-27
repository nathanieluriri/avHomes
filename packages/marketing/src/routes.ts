/**
 * Marketing over HTTP: the app a marketer carries, and the screens an admin
 * settles deals and pays people on.
 *
 * Three routers, split by who is allowed through:
 *
 *  - public: the join page and the two doors into the app. No cookie is read.
 *  - app: `/api/marketing/*`, any signed-in account that has a marketer profile.
 *    An admin gets one made for them the first time they open the app, which is
 *    what "every admin is a marketer" means in practice.
 *  - admin: `/api/admin/marketing/*`, gated by the `marketing` domain.
 */

import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "mongodb";
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  PreconditionFailedError,
  UnauthenticatedError,
  UpstreamError,
  auditBefore,
  auditEntityId,
  clientIp,
  currentDb,
  currentUser,
  newId,
  readJson,
  readJsonOrEmpty,
  readQuery,
  requestOrigin,
  pathParam,
  str,
  email as emailString,
  type AppEnv,
} from "@avhomes/core";
import {
  ACCOUNT_PROVIDERS,
  BOARD_METRICS,
  BOARD_PERIODS,
  BOARD_SCOPES,
  normalizeLeaderboardSettings,
  MARKETER_EXPORT_FIELDS,
  WHATSAPP_CHANGE_REASONS,
  WHATSAPP_NOTE_MAX,
  isWhatsappGroupUrl,
  whatsappLink,
  DEAL_KINDS,
  LEAD_STATES,
  LEAD_NOTE_MAX,
  LEAD_NOTE_MIN,
  MARKETER_STATUSES,
  MARKETING_UPDATE_STATUSES,
  MARKETING_UPDATE_TONES,
  OWNERSHIPS,
  RENT_BASES,
  UPDATE_BODY_MAX,
  UPDATE_LINK_LABEL_MAX,
  UPDATE_LINK_MAX,
  UPDATE_TITLE_MAX,
  isConsoleRole,
  isNuban,
  isScopedRole,
  matrixRefusal,
  payMonth,
  personRates,
  previewEarning,
  splitFor,
  updateRefusal,
  leadRefusal,
  namesMatch,
  formatMoney,
  payMonthLabel,
  type CommissionMatrix,
  type Deal,
  type DealKind,
  type Lead,
  type Marketer,
  type MarketerBank,
  type MarketingSettings,
  type MarketingUpdate,
  type NewsArticle,
  type NewsItem,
  type NotificationInput,
  type Ownership,
  type PayIssue,
  type PayRun,
  type PropertyStatus,
  type PushMessage,
  PLAN_FREQUENCIES,
  PLAN_INSTALMENTS_MAX,
} from "@avhomes/contracts";
import {
  burnPasswordTime,
  createSession,
  createUser,
  findCredentialByEmail,
  findUserByEmail,
  hashPassword,
  limit,
  requireAuth,
  setSessionCookie,
  verifyPassword,
} from "@avhomes/identity";
import { listBanks, providerState, resolveAccount } from "./bank";
import {
  closeSelfLead,
  createLead,
  getLead,
  getLeadFor,
  leadCounts,
  listLeads,
  moveLead,
  noteOnLead,
  openSelfLead,
  winLead,
  withShares,
} from "./leads";
import {
  paystackKeySaved,
  readMarketingSettings,
  writeMarketingSettings,
  writePaystackKey,
} from "./settings";
import { toMarketingUpdate } from "./schema";
import { tellPurchase } from "./purchase-notes";
import { insightsFor, leaderboardFor, uplineFor } from "./insights";
import { exportZip, marketerExportRows } from "./export";
import { listMessages, recordMessage } from "./messages";
import { inviteUninvited, listLinkChanges, recordLinkChange, remindPartners, welcomePartner, whatsappCard, whatsappReport, hasJoinedWhatsapp, type SendTemplate } from "./whatsapp";
import {
  alertsFor,
  balanceFor,
  buildPayRun,
  cancelDeal,
  chainFor,
  claimOn,
  closePayRun,
  createDeal,
  createMarketer,
  createUpdate,
  deleteUpdate,
  findMarketerByCode,
  findMarketerById,
  openDealForLead,
  findMarketerByUser,
  getDeal,
  getDealFor,
  getIssue,
  getPayRun,
  getUpdate,
  holdPayItem,
  listDeals,
  listIssues,
  listLedger,
  listMarketers,
  listPayRuns,
  listUpdates,
  liveUpdates,
  markPayItem,
  marketingCounts,
  openIssue,
  payHistoryFor,
  previewSplit,
  reconcile,
  recordSale,
  findClosers,
  type FundAccrual,
  type FundReversal,
  replyToIssue,
  resolveIssue,
  resubmitDeal,
  reviewDeal,
  saveUpdate,
  setMarketerStatus,
  statementFor,
  teamFor,
  updateMarketerBank,
  updateMarketerProfile,
  userIdsFor,
  activeMarketerUserIds,
} from "./repo";

/** A marketer signing up is a write, so it is rate limited per address. */
const JOIN_IP_LIMIT = 6;
const JOIN_WINDOW_MS = 60 * 60 * 1000;

const MAX_PROOF_BYTES = 12 * 1024 * 1024;

/** A carousel, not a feed to scroll: the cards an admin wrote, then new listings, eight at most. */
const FEED_MAX = 8;
const LISTING_CARDS_MAX = 3;
/** How long a new listing keeps its card. */
const LISTING_CARD_DAYS = 21;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A listing as the Updates feed needs it, and nothing more. */
export interface RecentListing {
  id: string;
  title: string;
  city: string;
  /** The first photo, never a video, or empty. */
  imageUrl: string;
  publishedAt: number;
  /**
   * Whose property it is.
   *
   * Carried into the app so a Non-AV card can show the smaller number it really
   * pays. A marketer choosing what to push should see the real figure before they
   * spend a week on it, which is the whole reason this field exists.
   */
  ownership: Ownership;
}

export interface MarketingDeps {
  storage?: {
    assertConfigured(): void;
    put(key: string, body: ArrayBuffer, contentType: string): Promise<{ url: string }>;
  };
  /** Reads the real bytes and names the type. Injected, so this package holds no media code. */
  sniff?: (buffer: ArrayBuffer) => { contentType: string; extension: string };
  /** Tells the console something needs a person. Injected at the composition root. */
  notify?: (db: Db, input: NotificationInput) => Promise<void>;
  /**
   * A push to these accounts in the partner app. Injected, because this package
   * may not know how a phone is reached. Never throws.
   */
  tell?: (db: Db, userIds: string[], message: PushMessage, options?: { urgency?: "high" | "normal" }) => Promise<void>;
  /**
   * Puts a new marketer on the newsletter list. Injected, because the list lives
   * in the audience package. Never undoes an earlier unsubscribe.
   */
  subscribe?: (db: Db, email: string, ctx: { origin: string; requestId: string; route: string }) => Promise<void>;
  /** Congratulates a buyer and adds them to the mailing list, once per address. Injected from the audience package. Never throws. */
  welcomeBuyer?: (
    db: Db,
    input: { email: string; name: string; property: string; origin: string },
    ctx: { requestId: string; route: string },
  ) => Promise<boolean>;
  /** Sends one of the editable email templates. Injected, because templates live in the settings package. Never throws. */
  mail?: SendTemplate;
  /**
   * A template sent with a Reply-To, answering whether the deployment has mail at
   * all apart from whether this one send failed, which `mail` cannot. Never throws.
   */
  directMail?: (
    db: Db,
    input: { to: string; replyTo: string; text: Record<string, string> },
    ctx: { requestId: string; route: string },
  ) => Promise<"sent" | "unconfigured" | "failed">;
  /**
   * Live listings published since `sinceMs`, newest first, at most `limit`.
   * Injected, because this package may not read the listings package's collection.
   */
  recentListings?: (db: Db, sinceMs: number, limit: number) => Promise<RecentListing[]>;
  /**
   * What a listing actually is, resolved SERVER SIDE by id.
   *
   * This exists so `ownership` is never taken from a request body. A marketer
   * reporting a deal posts a listing snapshot, and if the class of property came
   * from that snapshot then claiming `av` on somebody else's house would be a
   * 5% commission instead of 2%, chosen by the person being paid. Resolving it
   * here is the difference between a rate and a request.
   *
   * Null when the listing does not exist, which the caller treats as a refusal
   * rather than a default.
   */
  listingFacts?: (db: Db, listingId: string) => Promise<ListingFacts | null>;
  /**
   * Where a settled deal's fund shares go, and how they come back.
   *
   * Injected because @avhomes/funds owns those collections. Defaulted to a no-op
   * rather than left undefined, so a route reads as one path: a deployment that
   * somehow builds the app without funds still settles deals, and the missing
   * accrual is what `reconcile` reports rather than a crash mid-settlement.
   */
  accrue?: FundAccrual;
  reverseFunds?: FundReversal;
  /**
   * Newsletters sent since `sinceMs` that this address did not opt out of, newest
   * first. Owned by @avhomes/audience, which keeps the list and the letters.
   */
  recentNews?: (db: Db, email: string, sinceMs: number, limit: number) => Promise<NewsItem[]>;
  /** One sent newsletter for this reader, as the email went out. Null when there is no such letter. */
  newsletterFor?: (db: Db, input: { id: string; email: string; origin: string }) => Promise<NewsArticle | null>;
  /**
   * A recorded sale reaching its listing: the unit sold is marked taken, or a
   * listing that is one thing closes. Owned by @avhomes/listings.
   */
  closeListing?: (
    db: Db,
    input: { listingId: string; unitKey: string; dealId: string; actorId: string; actorName: string },
  ) => Promise<void>;
  /** The reverse, for a cancelled sale: the unit is offered again, or the listing reopens. */
  reopenListing?: (db: Db, input: { listingId: string; unitKey: string; dealId: string }) => Promise<void>;
  /** The office's work email, for partners who joined without somebody's link. Owned by the settings package. */
  officeEmail?: (db: Db) => Promise<string>;
}

/** The listing facts marketing needs and may not read for itself. */
export interface ListingFacts {
  id: string;
  ownership: Ownership;
  title: string;
  location: string;
  estate: string;
  listingType: DealKind;
  priceMinor: number;
  currency: string;
  status: PropertyStatus;
  /** The units a sale can name. Empty on a listing that is one thing. */
  units: { key: string; name: string; available: boolean }[];
}

/* ════════════════════════════════════════════════════════════ PUSH NOTES ══ */

/*
 * What lands on a marketer's phone. Each one is an alert `alertsFor` will also
 * list, said the moment it happens instead of the next time they open the app,
 * and each opens the same screen the alert's action does.
 */

export interface Note {
  marketerId: string;
  message: PushMessage;
  urgent?: boolean;
}

/**
 * An approved sale reaching its listing, so nothing is sold twice.
 *
 * A unit is marked taken whatever the listing's status. A listing that is one
 * thing closes only while it is on the market: a draft or archived listing is
 * not taken down by a sale recorded against it. Never fatal, because the money
 * is already written; a single listing left live shows in the awaiting-close
 * list, and the deal's own "Take off the market" finishes either case.
 */
async function settleDeal(
  deps: MarketingDeps,
  db: Db,
  deal: Deal,
  actor: { id: string; name: string },
): Promise<void> {
  if (deal.status !== "approved" || !deps.closeListing) return;
  try {
    if (deal.unitKey === "") {
      const facts = deps.listingFacts ? await deps.listingFacts(db, deal.listingId) : null;
      if (!facts || (facts.status !== "live" && facts.status !== "under-offer")) return;
      // A listing with units never closes whole for a sale that named none.
      if (facts.units.length > 0) return;
    }
    await deps.closeListing(db, {
      listingId: deal.listingId,
      unitKey: deal.unitKey,
      dealId: deal.id,
      actorId: actor.id,
      actorName: actor.name,
    });
  } catch (err) {
    console.error("[marketing]", JSON.stringify({ settle: deal.id, message: String(err) }));
  }
}

/** A sale that fell through: its unit is offered again, or the listing it closed reopens. */
/** An approved sale with a buyer email: welcome them to the list. */
async function greetBuyer(deps: MarketingDeps, db: Db, deal: Deal | null, origin: string, requestId: string) {
  if (!deal || deal.status !== "approved" || !deal.buyerEmail || !deps.welcomeBuyer) return;
  await deps.welcomeBuyer(
    db,
    { email: deal.buyerEmail, name: deal.buyerName, property: deal.listingTitle, origin },
    { requestId, route: "deal approved" },
  );
}

async function unsettleDeal(deps: MarketingDeps, db: Db, deal: Deal): Promise<void> {
  if (!deps.reopenListing) return;
  try {
    await deps.reopenListing(db, { listingId: deal.listingId, unitKey: deal.unitKey, dealId: deal.id });
  } catch (err) {
    console.error("[marketing]", JSON.stringify({ unsettle: deal.id, message: String(err) }));
  }
}

/** A sale must name a real unit of a listing with units, and none on a listing without. */
function assertUnit(facts: ListingFacts, unitKey: string): void {
  if (facts.units.length > 0 && unitKey === "") {
    throw new BadRequestError("unitKey", [{ path: "unitKey", message: "Pick which unit was sold or let." }]);
  }
  if (unitKey !== "" && !facts.units.some((u) => u.key === unitKey)) {
    throw new BadRequestError("unitKey", [{ path: "unitKey", message: "That unit is not on this listing any more." }]);
  }
}

export async function tellMarketers(deps: MarketingDeps, db: Db, notes: Note[]): Promise<void> {
  const tell = deps.tell;
  if (!tell || notes.length === 0) return;
  try {
    const users = await userIdsFor(db, notes.map((note) => note.marketerId));
    await Promise.all(
      notes.map(async (note) => {
        const userId = users.get(note.marketerId);
        if (userId) await tell(db, [userId], note.message, { urgency: note.urgent ? "high" : "normal" });
      }),
    );
  } catch (err) {
    console.error("[push]", JSON.stringify({ where: "marketing", message: err instanceof Error ? err.message : String(err) }));
  }
}

export function firstName(name: string): string {
  return name.trim().split(/\s+/u)[0] || name;
}

/** A settled, refused or sent back deal, for everyone it touches. */
function decisionNotes(deal: Deal, recorded = false): Note[] {
  const url = `/m/deals/${deal.id}`;
  if (deal.status === "approved") {
    return (deal.shares ?? []).map((share) => {
      const own = share.level === 1;
      return {
        marketerId: share.marketerId,
        message: {
          kind: own ? "deal-approved" : "share-earned",
          title: `You earned ${formatMoney(share.amountMinor, deal.currency)}`,
          body: own
            ? recorded
              ? `AV Homes recorded your sale of ${deal.listingTitle}.`
              : `${deal.listingTitle} was approved.${deal.plan ? " The rest comes as the buyer pays." : ""}`
            : `Your level ${share.level} share of ${firstName(deal.closerName || deal.reporterName)}'s deal on ${deal.listingTitle}.`,
          url,
          tag: `deal-${deal.id}`,
        },
      };
    });
  }
  if (deal.status === "rejected") {
    return [
      {
        marketerId: deal.reporterId,
        message: {
          kind: "deal-refused",
          title: `${deal.listingTitle} was not approved`,
          body: deal.reason.trim() || "Open it to read why, so your next report goes through.",
          url,
          tag: `deal-${deal.id}`,
        },
      },
    ];
  }
  if (deal.status === "info") {
    return [
      {
        marketerId: deal.reporterId,
        urgent: true,
        message: {
          kind: "deal-info",
          title: `${deal.listingTitle} needs more info`,
          body: deal.reason.trim() || "Send the proof AV Homes asked for.",
          url,
          tag: `deal-${deal.id}`,
        },
      },
    ];
  }
  return [];
}

function paidNote(run: PayRun, marketerId: string): Note[] {
  const item = run.items.find((row) => row.marketerId === marketerId);
  if (!item || item.status !== "paid") return [];
  const where = item.bank ? `the account ending ${item.bank.accountNumber.slice(-4)}` : "your bank account";
  return [
    {
      marketerId,
      message: {
        kind: "pay-sent",
        title: `${formatMoney(item.totalMinor, run.currency)} was sent to you`,
        body: `Your ${payMonthLabel(run.month)} pay went to ${where}.`,
        url: `/m/money/${run.id}`,
        tag: `pay-${run.id}`,
      },
    },
  ];
}

function issueNote(issue: PayIssue, resolved: boolean): Note[] {
  const last = issue.messages.at(-1);
  return [
    {
      marketerId: issue.marketerId,
      urgent: !resolved,
      message: {
        kind: "issue-reply",
        title: resolved
          ? `Your ${payMonthLabel(issue.month)} payment problem is sorted`
          : `AV Homes replied about your ${payMonthLabel(issue.month)} pay`,
        body: (last?.text ?? "").trim().slice(0, 160) || "Open it to read what they said.",
        url: `/m/money/${issue.payRunId}#thread`,
        tag: `issue-${issue.id}`,
      },
    },
  ];
}

/**
 * An Update card going live now, to every active marketer. Once per card: a
 * save that leaves a live card live is an edit, not news. A card scheduled for
 * later is not announced, because nothing runs at its start time to do it.
 */
async function announceUpdate(
  deps: MarketingDeps,
  db: Db,
  update: MarketingUpdate,
  before: MarketingUpdate | null,
): Promise<void> {
  const tell = deps.tell;
  if (!tell) return;
  const now = Date.now();
  const showing = (u: MarketingUpdate) =>
    u.status === "live" && u.startsAt <= now + 60_000 && (u.endsAt === null || u.endsAt > now);
  if (!showing(update) || (before && showing(before))) return;
  try {
    const users = await activeMarketerUserIds(db);
    await tell(db, users, {
      kind: "update",
      title: update.title,
      body: update.body.slice(0, 160),
      url: "/m",
      tag: `update-${update.id}`,
    });
  } catch (err) {
    console.error("[push]", JSON.stringify({ where: "update", message: err instanceof Error ? err.message : String(err) }));
  }
}

/* ═══════════════════════════════════════════════════════════════════ BODIES ══ */

const BankBody = z
  .object({
    bankCode: str().max(20),
    bankName: str().max(120),
    accountNumber: str().max(20),
  })
  .strict();

const JoinBody = z
  .object({
    displayName: str().min(2).max(120),
    email: emailString(),
    phone: str().min(7).max(30),
    state: str().max(80).default(""),
    password: str().min(8).max(200),
    referrerCode: str().max(24).default(""),
    bank: BankBody.optional(),
  })
  .strict();

const SignInBody = z.object({ email: emailString(), password: str().min(1).max(200) }).strict();

const PlanBody = z
  .object({
    depositMinor: z.number().int().min(0),
    instalments: z.number().int().min(1).max(PLAN_INSTALMENTS_MAX),
    frequency: z.enum(PLAN_FREQUENCIES),
    firstDueOn: z.number().int().min(1),
  })
  .strict();

const DealBody = z
  .object({
    listingId: str().max(64),
    listingTitle: str().max(300),
    listingLocation: str().max(200).default(""),
    listingEstate: str().max(200).default(""),
    listingType: z.enum(DEAL_KINDS),
    unitKey: str().max(80).default(""),
    amountMinor: z.number().int().min(1),
    buyerName: str().max(160).default(""),
    buyerPhone: str().max(40).default(""),
    buyerEmail: z.union([z.literal(""), emailString()]).default(""),
    proof: z.array(str().max(600)).min(1).max(5),
    note: str().max(600).default(""),
    closedOn: z.number().int().min(0).default(0),
    plan: PlanBody.nullable().default(null),
    selfPurchase: z.boolean().default(false),
    /** The partner's own registered interest this payment is for. */
    leadId: str().max(64).nullable().default(null),
  })
  .strict();

const ReviewBody = z
  .object({
    status: z.enum(["approved", "rejected", "info"]),
    reason: str().max(400).default(""),
    amountMinor: z.number().int().min(1).optional(),
  })
  .strict();

const ResubmitBody = z
  .object({
    proof: z.array(str().max(600)).min(1).max(5),
    note: str().max(600).default(""),
  })
  .strict();

/* Trimmed before the length check, so trailing spaces never cost a character. */
const UPDATE_FIELDS = {
  title: str().trim().min(1).max(UPDATE_TITLE_MAX),
  body: str().trim().max(UPDATE_BODY_MAX),
  imageUrl: str().trim().max(2000),
  linkLabel: str().trim().max(UPDATE_LINK_LABEL_MAX),
  linkHref: str().trim().max(UPDATE_LINK_MAX),
  tone: z.enum(MARKETING_UPDATE_TONES),
  pinned: z.boolean(),
  status: z.enum(MARKETING_UPDATE_STATUSES),
  // 0 means from now, so a form that leaves the first day empty still saves.
  startsAt: z.number().int().min(0),
  endsAt: z.number().int().min(1).nullable(),
};

const CreateUpdateBody = z
  .object({
    ...UPDATE_FIELDS,
    body: UPDATE_FIELDS.body.default(""),
    imageUrl: UPDATE_FIELDS.imageUrl.default(""),
    linkLabel: UPDATE_FIELDS.linkLabel.default(""),
    linkHref: UPDATE_FIELDS.linkHref.default(""),
    tone: UPDATE_FIELDS.tone.default("wine"),
    pinned: UPDATE_FIELDS.pinned.default(false),
    status: UPDATE_FIELDS.status.default("draft"),
    startsAt: UPDATE_FIELDS.startsAt.default(0),
    endsAt: UPDATE_FIELDS.endsAt.default(null),
  })
  .strict();

const PatchUpdateBody = z.object(UPDATE_FIELDS).partial().strict();

/** The same refusals the console checks before Save, as a 400 naming the field. */
function assertUpdate(update: Parameters<typeof updateRefusal>[0]): void {
  const refusal = updateRefusal(update);
  if (refusal) throw new BadRequestError(refusal.message, [refusal]);
}

/* Trimmed before the length check, so a note of spaces is not four characters. */
const MoveBody = z
  .object({
    to: z.enum(LEAD_STATES),
    reason: str().trim().max(120),
    note: str().trim().min(LEAD_NOTE_MIN).max(LEAD_NOTE_MAX),
  })
  .strict();

const LeadNoteBody = z
  .object({ note: str().trim().min(LEAD_NOTE_MIN).max(LEAD_NOTE_MAX) })
  .strict();

const LeadBody = z
  .object({
    buyerName: str().trim().min(2).max(160),
    buyerPhone: str().trim().min(7).max(40),
    buyerEmail: z.union([z.literal(""), emailString()]).default(""),
    listingId: str().max(64).nullable().default(null),
    listingTitle: str().max(300).default(""),
    /* Which options inside an estate. Snapshotted by the client from the
       listing it just read, and capped: an estate is twenty prototypes at the
       very most (PROTOTYPES_MAX), so a body claiming more is not a real buyer. */
    wantUnits: z
      .array(
        z
          .object({
            key: str().max(64),
            name: str().max(160),
            priceMinor: z.number().int().min(0).default(0),
          })
          .strict(),
      )
      .max(20)
      .default([]),
    wantKind: z.enum(DEAL_KINDS).nullable().default(null),
    wantArea: str().trim().max(160).default(""),
    wantBudgetMinor: z.number().int().min(0).default(0),
    brief: str().trim().max(600).default(""),
    self: z.boolean().default(false),
  })
  .strict();

const WinBody = z
  .object({
    listingId: str().max(64),
    listingTitle: str().max(300),
    listingLocation: str().max(200).default(""),
    listingEstate: str().max(200).default(""),
    listingType: z.enum(DEAL_KINDS),
    unitKey: str().max(80).default(""),
    amountMinor: z.number().int().min(1),
    closedOn: z.number().int().min(0).default(0),
    reason: str().trim().max(120),
    note: str().trim().min(LEAD_NOTE_MIN).max(LEAD_NOTE_MAX),
    plan: PlanBody.nullable().default(null),
  })
  .strict();

const LeadQuery = z
  .object({
    state: z.enum(LEAD_STATES).optional(),
    q: str().trim().max(120).default(""),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict();

/** One rate cell: the three people and the two funds. */
const SplitBody = z
  .object({
    level1: z.number(),
    level2: z.number(),
    level3: z.number(),
    rewardPool: z.number(),
    foundation: z.number(),
  })
  .strict();

/** ownership then kind, both required when the matrix is sent at all. */
const MatrixBody = z
  .object({
    av: z.object({ sale: SplitBody, rent: SplitBody }).strict(),
    partner: z.object({ sale: SplitBody, rent: SplitBody }).strict(),
  })
  .strict();

/**
 * Who closed a sale, as a discriminated union rather than three optional fields.
 *
 * A marketer id that is only meaningful when `kind` says so is a field somebody
 * fills in for a walk-in, and the union refuses that shape outright.
 */
const CloserBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("marketer"), marketerId: str().max(40) }).strict(),
  z
    .object({ kind: z.literal("staff"), userId: str().max(40), name: str().max(120) })
    .strict(),
  z.object({ kind: z.literal("direct") }).strict(),
]);

const SalePreviewBody = z
  .object({
    listingId: str().max(40),
    kind: z.enum(DEAL_KINDS),
    amountMinor: z.number().int().min(0),
    closer: CloserBody,
  })
  .strict();

const RecordSaleBody = z
  .object({
    listingId: str().max(40),
    unitKey: str().max(80).default(""),
    kind: z.enum(DEAL_KINDS),
    amountMinor: z.number().int().positive(),
    buyerName: str().max(120),
    buyerPhone: str().max(40).default(""),
    buyerEmail: z.union([z.literal(""), emailString()]).default(""),
    closedOn: z.number().int().min(0).default(0),
    /* At least one. `recordSaleRefusal` says the same thing in words the sheet
       renders, and this is the shape check behind it. */
    proof: z.array(str().max(500)).min(1).max(10),
    note: str().max(400).default(""),
    closer: CloserBody,
    /** Settling a deal that was already reported, rather than recording a new one. */
    dealId: str().max(40).nullable().optional(),
    /** Left out when settling a reported deal keeps the plan it was reported with. */
    plan: PlanBody.nullable().optional(),
  })
  .strict();

const SettingsBody = z
  .object({
    commission: MatrixBody.optional(),
    rewardPoolName: str().max(40).optional(),
    foundationName: str().max(40).optional(),
    rating: z
      .object({
        value: z.number().min(0).max(100),
        deals: z.number().min(0).max(100),
        conversion: z.number().min(0).max(100),
        speed: z.number().min(0).max(100),
      })
      .strict()
      .optional(),
    rentBasis: z.enum(RENT_BASES).optional(),
    issueWindowDays: z.number().int().min(1).max(90).optional(),
    payCutoffDay: z.number().int().min(1).max(28).optional(),
    requireApproval: z.boolean().optional(),
    joinOpen: z.boolean().optional(),
    blockSelfDeals: z.boolean().optional(),
    selfPurchaseCommission: z.boolean().optional(),
    loopyForMarketers: z.boolean().optional(),
    minPayoutMinor: z.number().int().min(0).optional(),
    supportPhone: str().max(40).optional(),
    accountProvider: z.enum(ACCOUNT_PROVIDERS).optional(),
    exportableFields: z.array(z.enum(MARKETER_EXPORT_FIELDS)).max(MARKETER_EXPORT_FIELDS.length).optional(),
    exportFields: z.array(z.enum(MARKETER_EXPORT_FIELDS)).max(MARKETER_EXPORT_FIELDS.length).optional(),
    /* The key is write-only. Absent leaves what is saved alone, because the
       form posts every field on every save and can never prefill this one.
       null is how an admin clears it deliberately. */
    paystackKey: str().max(200).nullable().optional(),
    leaderboard: z
      .object({
        enabled: z.boolean(),
        periods: z.array(z.enum(BOARD_PERIODS)).min(1),
        metrics: z.array(z.enum(BOARD_METRICS)).min(1),
        scopes: z.array(z.enum(BOARD_SCOPES)).min(1),
        stateFilter: z.boolean(),
        defaultPeriod: z.enum(BOARD_PERIODS),
        defaultMetric: z.enum(BOARD_METRICS),
      })
      .strict()
      .transform(normalizeLeaderboardSettings)
      .optional(),
  })
  .strict();

/* ══════════════════════════════════════════════════════════════════ PUBLIC ══ */

export function marketingPublicRoutes(deps: Pick<MarketingDeps, "tell" | "subscribe" | "mail"> = {}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  /** What the join page needs before anybody types: who invited them, and the banks. */
  routes.get("/public/marketing/join", async (c) => {
    const db = await currentDb(c);
    const code = c.req.query("code") ?? "";
    const settings = await readMarketingSettings(db);
    const referrer = code ? await findMarketerByCode(db, code) : null;
    return c.json({
      open: settings.joinOpen,
      supportPhone: settings.supportPhone,
      /* The sign-up page's headline number. AV Homes' own sale rate, which is the
         best case and the honest one to advertise: a Non-AV listing pays less and
         the app says so on the listing itself. */
      rates: personRates(splitFor(settings.commission, "av", "sale")),
      bankCheck: (await providerState(db)).ready,
      referrer:
        referrer && referrer.status === "active"
          ? { code: referrer.code, displayName: referrer.displayName }
          : null,
    });
  });

  routes.get("/public/marketing/banks", async (c) => {
    const db = await currentDb(c);
    const banks = await listBanks(db);
    /* Private, not public: the list now depends on which provider this site has
       chosen, so a shared cache could hand one site another's codes. Short,
       because `checked` flips the moment a key is saved in the console. */
    c.header("cache-control", "private, max-age=300");
    return c.json({ banks, checked: (await providerState(db)).ready });
  });

  /** The name on an account, so nobody signs up with a typo for a bank account. */
  routes.post("/public/marketing/resolve-account", async (c) => {
    const body = await readJson(c, BankBody);
    if (!isNuban(body.accountNumber)) {
      throw new BadRequestError("accountNumber", [
        { path: "accountNumber", message: "an account number is ten digits" },
      ]);
    }
    const db = await currentDb(c);
    await limit(db, `bankcheck:${clientIp(c)}`, 20, JOIN_WINDOW_MS);
    const resolved = await resolveAccount(db, body.accountNumber, body.bankCode, body.bankName);
    return c.json({
      accountName: resolved?.accountName ?? "",
      checked: resolved !== null,
      found: resolved !== null,
    });
  });

  /**
   * Signing up.
   *
   * The account and the marketer profile are made together, and the session is
   * issued here so the app opens already signed in. There is no invite: this is
   * the one door in this system that anybody may walk through, which is why the
   * rate limit sits on it.
   */
  routes.post("/public/marketing/join", async (c) => {
    const body = await readJson(c, JoinBody);
    const db = await currentDb(c);
    await limit(db, `mktjoin:${clientIp(c)}`, JOIN_IP_LIMIT, JOIN_WINDOW_MS);

    const settings = await readMarketingSettings(db);
    if (!settings.joinOpen) {
      throw new PreconditionFailedError("join_closed", {
        detail: "New marketers are not being taken on right now.",
      });
    }

    const address = body.email.trim().toLowerCase();
    const existing = await findUserByEmail(db, address);
    if (existing) {
      throw new PreconditionFailedError("account_exists", {
        detail: "There is already an account for this email. Sign in instead.",
      });
    }

    let bank: MarketerBank | null = null;
    if (body.bank) {
      if (!isNuban(body.bank.accountNumber)) {
        throw new BadRequestError("bank", [
          { path: "bank.accountNumber", message: "an account number is ten digits" },
        ]);
      }
      const resolved = await resolveAccount(
        db,
        body.bank.accountNumber,
        body.bank.bankCode,
        body.bank.bankName,
      );
      bank = {
        bankCode: resolved?.bankCode ?? body.bank.bankCode,
        bankName: body.bank.bankName,
        accountNumber: body.bank.accountNumber,
        accountName: resolved?.accountName ?? "",
        verifiedAt: resolved?.verifiedAt ?? null,
      };
    }

    const user = await createUser(db, {
      email: address,
      displayName: body.displayName.trim(),
      role: "marketer",
      passwordHash: await hashPassword(body.password),
    });

    const marketer = await createMarketer(db, {
      userId: user.id,
      displayName: body.displayName.trim(),
      email: address,
      phone: body.phone.trim(),
      state: body.state.trim(),
      referrerCode: body.referrerCode.trim(),
      bank,
      isAdmin: false,
    });

    const { token, expiresAt } = await createSession(db, user.id, c.req.header("user-agent") ?? null);
    setSessionCookie(c, token, expiresAt);
    auditEntityId(c, marketer.id);

    // The join form says so. Never fatal: the account exists either way.
    try {
      await deps.subscribe?.(db, address, {
        origin: requestOrigin(c.req),
        requestId: c.get("requestId"),
        route: "POST /public/marketing/join",
      });
    } catch (err) {
      console.error("[marketing]", JSON.stringify({ requestId: c.get("requestId"), subscribe: String(err) }));
    }

    try {
      await welcomePartner(deps, db, marketer, requestOrigin(c.req), {
        requestId: c.get("requestId"),
        route: "POST /public/marketing/join",
      });
    } catch (err) {
      console.error("[marketing]", JSON.stringify({ requestId: c.get("requestId"), welcome: String(err) }));
    }

    if (marketer.parentId) {
      await tellMarketers(deps, db, [
        {
          marketerId: marketer.parentId,
          message: {
            kind: "partner-joined",
            title: `${firstName(marketer.displayName)} joined your network`,
            body: "You earn a share of every deal they close.",
            url: "/m/team",
          },
        },
      ]);
    }
    return c.json({ marketer }, 201);
  });

  /**
   * The marketer's own door.
   *
   * Separate from the console's door on purpose: which door the console uses is
   * a deployment setting, and a marketer must be able to sign in either way.
   * Console accounts are refused here and sent to the console's own sign in.
   */
  routes.post("/public/marketing/sign-in", async (c) => {
    const body = await readJson(c, SignInBody);
    const db = await currentDb(c);
    const ip = clientIp(c);
    await limit(db, `mktlogin:${ip}`, 10, JOIN_WINDOW_MS);

    const found = await findCredentialByEmail(db, body.email);
    if (!found) {
      // Pay for a hash anyway, so an unknown address takes as long as a known one.
      await burnPasswordTime(body.password);
      throw new UnauthenticatedError("no account for that address, or the password is wrong");
    }
    if (found.disabledAt != null) {
      throw new ForbiddenError("this account has been closed");
    }
    if (!(await verifyPassword(body.password, found.passwordHash))) {
      throw new UnauthenticatedError("no account for that address, or the password is wrong");
    }

    // A partner has no app here, and this cookie would open the console past a suspension.
    if (isScopedRole(found.user.role)) {
      throw new ForbiddenError("partner accounts sign in at /admin/sign-in");
    }

    const { token, expiresAt } = await createSession(
      db,
      found.user.id,
      c.req.header("user-agent") ?? null,
    );
    setSessionCookie(c, token, expiresAt);
    return c.json({ user: found.user });
  });

  return routes;
}

/* ═════════════════════════════════════════════════════════════════════ APP ══ */

/**
 * The marketer behind this request.
 *
 * An admin who has never opened the app gets a profile made on the spot, under
 * the founder, because the owner asked that every admin be a marketer without
 * having to sign up for it.
 */
export async function currentMarketer(db: Db, c: Parameters<typeof currentUser>[0]): Promise<Marketer> {
  const user = currentUser(c);
  /*
   * A PARTNER LISTER IS NOT A MARKETER, and is refused before any profile is read.
   *
   * Every `/marketing/*` route is sign-in only, since the domain gate does not
   * cover that prefix, and the session cookie is the console's. Below, any account
   * without a profile that is not a marketer is minted an ADMIN profile, which is
   * right for AV Homes staff and was handed to partners too: a third party could
   * open the app, report deals on any listing and be paid commission on them.
   * Checked before the lookup, so a profile minted that way before this line
   * existed is inert rather than grandfathered.
   */
  if (isScopedRole(user.role)) {
    throw new ForbiddenError("partner accounts do not use the marketer app");
  }
  const found = await findMarketerByUser(db, user.id);
  if (found) return found;

  if (user.role === "marketer") {
    // A marketer account with no profile cannot happen through the join route.
    throw new NotFoundError("marketer profile");
  }
  return createMarketer(db, {
    userId: user.id,
    displayName: user.displayName,
    email: user.email,
    phone: "",
    state: "",
    referrerCode: "",
    bank: null,
    isAdmin: true,
  });
}

export function assertActive(marketer: Marketer): void {
  if (marketer.status === "active") return;
  throw new ForbiddenError(
    marketer.status === "paused"
      ? "your account is paused, so you cannot report a deal right now"
      : "your account has been closed",
  );
}

/** A deal as one marketer reads it: their own share, and a buyer only if the buyer is theirs. */
export function dealView(deal: Deal, marketerId: string) {
  const mine = deal.reporterId === marketerId;
  return {
    // Somebody else's buyer is not this marketer's business.
    deal: mine ? deal : { ...deal, buyerName: "", buyerPhone: "", buyerEmail: "" },
    myShare: deal.shares.find((share) => share.marketerId === marketerId) ?? null,
  };
}

/** A new listing's card. Made on every read and never stored, so a withdrawn listing loses it at once. */
function listingCard(listing: RecentListing): MarketingUpdate {
  const city = listing.city.trim();
  return {
    id: listing.id,
    // The home's name is what a marketer scans a banner for; "new" is the small print.
    title: listing.title.trim() || "New on AV Homes",
    body: city !== "" ? `Just listed in ${city}` : "Just listed on AV Homes",
    imageUrl: listing.imageUrl,
    linkLabel: "Share it",
    linkHref: `/m/listings?focus=${encodeURIComponent(listing.id)}`,
    tone: "gold",
    pinned: false,
    status: "live",
    startsAt: listing.publishedAt,
    endsAt: listing.publishedAt + LISTING_CARD_DAYS * DAY_MS,
    createdByName: "AV Homes",
    createdAt: listing.publishedAt,
    updatedAt: listing.publishedAt,
    source: "listing",
  };
}

/**
 * The fallbacks for the fund ports.
 *
 * A no-op rather than a throw, deliberately. These are called AFTER a deal is
 * settled and its ledger lines are written; throwing here would turn a
 * misconfigured deployment into a half-settled deal, which is the worst of the
 * available outcomes. A missing accrual is what `reconcile` exists to report.
 */
export const noAccrual: FundAccrual = async () => {};
const noReversal: FundReversal = async () => 0;

/** How long a newsletter stays in Alerts after it went out. */
const NEWS_SHOWN_MS = 14 * 24 * 60 * 60 * 1000;

/** A failure to read the news never costs the screen that asked. */
async function newsFor(deps: MarketingDeps, db: Db, email: string): Promise<NewsItem[]> {
  if (!deps.recentNews) return [];
  try {
    return await deps.recentNews(db, email, Date.now() - NEWS_SHOWN_MS, 3);
  } catch (err) {
    console.error("[marketing]", JSON.stringify({ news: email, message: err instanceof Error ? err.message : String(err) }));
    return [];
  }
}

export function marketingAppRoutes(deps: MarketingDeps = {}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  /* Only the reversal, because nothing a marketer does from the app settles money:
     they report a deal and an admin approves it. Leaving a lead is the one write
     here that can un-mint a settled one. */
  const reverseFunds = deps.reverseFunds ?? noReversal;

  /** Everything the app's home screen needs, in one read. */
  routes.get("/marketing/me", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const settings = await readMarketingSettings(db);
    const bankCheck = (await providerState(db)).ready;
    const news = await newsFor(deps, db, marketer.email);
    const [balance, team, alerts] = await Promise.all([
      balanceFor(db, marketer.id, settings.currency, settings.selfPurchaseCommission),
      teamFor(db, marketer.id),
      alertsFor(db, marketer, settings, { bankCheck, news }),
    ]);
    return c.json({
      marketer,
      balance,
      levels: team.levels,
      /* Both ownership classes, because the app now shows a different number on a
         Non-AV listing and the team screen explains where both come from. */
      rates: {
        sale: personRates(splitFor(settings.commission, "av", "sale")),
        rent: personRates(splitFor(settings.commission, "av", "rent")),
        partnerSale: personRates(splitFor(settings.commission, "partner", "sale")),
        partnerRent: personRates(splitFor(settings.commission, "partner", "rent")),
      },
      supportPhone: settings.supportPhone,
      bankCheck,
      selfPurchasePays: settings.selfPurchaseCommission,
      // AV Homes staff, not merely "not a marketer": a partner is neither, and is refused above anyway.
      isAdmin: isConsoleRole(currentUser(c).role) && !isScopedRole(currentUser(c).role),
      // The bell's number: only what they must act on.
      alertCount: alerts.filter((alert) => alert.tone === "act").length,
    });
  });

  /** What the marketer should handle, act first. Worked out on every read. */
  routes.get("/marketing/alerts", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const settings = await readMarketingSettings(db);
    const news = await newsFor(deps, db, marketer.email);
    return c.json({
      items: await alertsFor(db, marketer, settings, { bankCheck: (await providerState(db)).ready, news }),
    });
  });

  /** A newsletter opened from Alerts or a notification, read inside the app. */
  routes.get("/marketing/news/:id", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const id = pathParam(c, "id");
    const article = deps.newsletterFor
      ? await deps.newsletterFor(db, { id, email: marketer.email, origin: requestOrigin(c.req) })
      : null;
    if (!article) throw new NotFoundError(`newsletter ${id}`);
    return c.json(article);
  });

  /**
   * The Updates carousel.
   *
   * What an admin wrote and set live comes first, pinned cards leading, then a
   * card for each listing published in the last three weeks. A listing an admin
   * already wrote a card linking to does not get a second one.
   */
  routes.get("/marketing/updates", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const now = Date.now();
    const group = await whatsappCard(db, marketer, requestOrigin(c.req));
    const written = [...(group ? [group] : []), ...(await liveUpdates(db, now, FEED_MAX))];
    const room = Math.min(LISTING_CARDS_MAX, FEED_MAX - written.length);
    const listings =
      room > 0 && deps.recentListings
        ? await deps.recentListings(db, now - LISTING_CARD_DAYS * DAY_MS, room)
        : [];
    const linked = new Set(written.map((update) => update.linkHref));
    const cards = listings.map(listingCard).filter((card) => !linked.has(card.linkHref));
    return c.json({ items: [...written, ...cards].slice(0, FEED_MAX) });
  });

  /** The partner's own link to the WhatsApp group, which is the only form of it they ever see. */
  routes.get("/marketing/whatsapp", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const settings = await readMarketingSettings(db);
    return c.json({
      link: isWhatsappGroupUrl(settings.whatsappGroupUrl) ? whatsappLink(requestOrigin(c.req), marketer.code) : null,
      joined: await hasJoinedWhatsapp(db, marketer.id),
    });
  });

  routes.patch("/marketing/me", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const body = await readJson(
      c,
      z
        .object({
          displayName: str().min(2).max(120).optional(),
          phone: str().max(30).optional(),
          state: str().max(80).optional(),
          showPhoneToTeam: z.boolean().optional(),
        })
        .strict(),
    );
    return c.json({ marketer: await updateMarketerProfile(db, marketer.id, body) });
  });

  routes.put("/marketing/me/bank", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const body = await readJson(c, BankBody);
    if (!isNuban(body.accountNumber)) {
      throw new BadRequestError("accountNumber", [
        { path: "accountNumber", message: "an account number is ten digits" },
      ]);
    }
    /*
     * A check that found nothing is an ANSWER and has to reach the screen.
     *
     * Saving succeeds either way, on purpose: refusing to store an account over
     * a failed name check would lock somebody out of being paid. But the caller
     * gets `checked` back, because the bug this replaces was a button that spun,
     * returned 200, and left the card reading "Not checked" with nothing said.
     */
    let resolved: Awaited<ReturnType<typeof resolveAccount>> = null;
    let reachable = true;
    try {
      resolved = await resolveAccount(db, body.accountNumber, body.bankCode, body.bankName);
    } catch {
      // The provider is down or refused. Different from "no such account", and
      // the marketer must not be told their own details are wrong.
      reachable = false;
    }

    const bank: MarketerBank = {
      bankCode: resolved?.bankCode ?? body.bankCode,
      bankName: body.bankName,
      accountNumber: body.accountNumber,
      accountName: resolved?.accountName ?? marketer.bank?.accountName ?? "",
      verifiedAt: resolved?.verifiedAt ?? null,
    };
    const after = await updateMarketerBank(db, marketer.id, bank);
    if (deps.notify) {
      await deps.notify(db, {
        kind: "marketing-bank",
        title: `${marketer.displayName} changed their bank account`,
        body: `${bank.bankName}, account ending ${bank.accountNumber.slice(-4)}.`,
        href: `/admin/marketers/${marketer.id}`,
        actorId: marketer.userId,
        actorName: marketer.displayName,
      });
    }
    return c.json({
      marketer: after,
      checked: resolved !== null,
      detail: resolved
        ? ""
        : reachable
          ? "That number and bank did not match any account. Check both and try again."
          : "The bank check is not answering right now. Your account is saved; try again shortly.",
    });
  });

  routes.get("/marketing/team", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const settings = await readMarketingSettings(db);
    const [team, officeEmail] = await Promise.all([
      teamFor(db, marketer.id),
      deps.officeEmail ? deps.officeEmail(db) : Promise.resolve(""),
    ]);
    const upline = await uplineFor(db, marketer, { email: officeEmail, phone: settings.supportPhone });
    return c.json({ levels: team.levels, members: team.members, upline });
  });

  routes.get("/marketing/leaderboard", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    return c.json(
      await leaderboardFor(db, marketer, {
        period: c.req.query("period"),
        metric: c.req.query("metric"),
        scope: c.req.query("scope"),
        state: c.req.query("state"),
      }),
    );
  });

  routes.get("/marketing/insights", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const { period, from, to } = readQuery(
      c,
      z.object({ period: str().max(20).optional(), from: z.coerce.number().int().min(0).optional(), to: z.coerce.number().int().min(0).optional() }),
    );
    return c.json(await insightsFor(db, marketer, period, undefined, from !== undefined && to !== undefined && from < to ? { from, to } : undefined));
  });

  routes.get("/marketing/deals", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const scope = c.req.query("scope") === "team" ? "team" : "mine";
    const page = await listDeals(db, {
      limit: 50,
      ...(scope === "mine" ? { reporterId: marketer.id } : { sharedWith: marketer.id }),
    });
    // A team deal shows what THIS marketer earned from it, not the whole deal.
    const items = page.items.map((deal) => ({
      ...deal,
      myShare: deal.shares.find((share) => share.marketerId === marketer.id) ?? null,
      // Somebody else's buyer is not this marketer's business.
      buyerName: deal.reporterId === marketer.id ? deal.buyerName : "",
      buyerPhone: deal.reporterId === marketer.id ? deal.buyerPhone : "",
      buyerEmail: deal.reporterId === marketer.id ? deal.buyerEmail : "",
    }));
    return c.json({ items, total: page.total });
  });

  /** What this deal would pay, before it is sent. The app shows it as a promise of nothing. */
  routes.post("/marketing/deals/preview", requireAuth(), async (c) => {
    const db = await currentDb(c);
    await currentMarketer(db, c);
    const body = await readJson(
      c,
      z
        .object({
          amountMinor: z.number().int().min(0),
          listingType: z.enum(DEAL_KINDS),
          /* Defaults to AV Homes when the caller does not say, because every
             listing was AV Homes' own before this field existed and an old app
             build must not start quoting the smaller Non-AV number by accident. */
          ownership: z.enum(OWNERSHIPS).optional(),
        })
        .strict(),
    );
    const settings = await readMarketingSettings(db);
    const cell = splitFor(settings.commission, body.ownership ?? "av", body.listingType);
    return c.json({
      amountMinor: previewEarning(body.amountMinor, cell),
      rate: cell.level1,
    });
  });

  routes.post("/marketing/deals", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    assertActive(marketer);
    const body = await readJson(c, DealBody);
    const settings = await readMarketingSettings(db);
    if (body.leadId) {
      const lead = body.selfPurchase ? await openSelfLead(db, body.leadId, marketer.id) : null;
      if (!lead) {
        throw new BadRequestError("leadId", [
          { path: "leadId", message: "That interest is not open any more. Register your interest again from the listing." },
        ]);
      }
    }

    const claim = await claimOn(db, body.listingId, body.unitKey);
    /*
     * Whose property it is comes from the LISTING, never from `body`. See
     * `listingFacts`: taking it from the snapshot the app posted would let the
     * person being paid choose their own rate.
     */
    const facts = deps.listingFacts ? await deps.listingFacts(db, body.listingId) : null;
    if (facts) {
      assertUnit(facts, body.unitKey);
      const unit = facts.units.find((u) => u.key === body.unitKey);
      if (unit && !unit.available) {
        throw new PreconditionFailedError("unit_taken", {
          detail: `${unit.name} is already taken. Pick another, or ask the office if this sale is the one that took it.`,
        });
      }
    }
    const deal = await createDeal(
      db,
      marketer,
      { ...body, currency: settings.currency, ownership: facts?.ownership ?? "av" },
      settings,
    );
    auditEntityId(c, deal.id);

    if (deps.notify) {
      await deps.notify(db, {
        kind: "marketing-deal",
        title: body.selfPurchase
          ? `${marketer.displayName} paid for a property themselves`
          : `${marketer.displayName} reported a deal`,
        body: `${body.listingTitle}. Check the proof and approve it.`,
        href: "/admin/marketers/deals",
        actorId: marketer.userId,
        actorName: marketer.displayName,
      });
    }
    if (body.selfPurchase) {
      await tellPurchase(deps, db, {
        marketerId: marketer.id,
        property: body.listingTitle,
        step: "payment-received",
        origin: requestOrigin(c.req),
        requestId: c.get("requestId"),
      });
    }
    return c.json(
      {
        deal,
        // Said plainly rather than refused: an admin decides between two claims.
        alsoClaimed: claim && claim.reporterId !== marketer.id ? true : false,
      },
      201,
    );
  });

  /** One deal, for the marketer who reported it or one it pays. Anyone else gets the 404 a missing id gets. */
  routes.get("/marketing/deals/:id", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const id = pathParam(c, "id");
    const deal = await getDealFor(db, id, marketer.id);
    if (!deal) throw new NotFoundError(`deal ${id}`);
    return c.json(dealView(deal, marketer.id));
  });

  /** The answer to "Need more info": new proof, a line of explanation, and back in the queue. */
  routes.post("/marketing/deals/:id/resubmit", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    assertActive(marketer);
    const id = pathParam(c, "id");
    const body = await readJson(c, ResubmitBody);
    const deal = await resubmitDeal(db, id, marketer, body);
    auditEntityId(c, deal.id);

    if (deps.notify) {
      await deps.notify(db, {
        kind: "marketing-deal",
        title: `${marketer.displayName} sent more for a deal`,
        body: `${deal.listingTitle}. They answered what you asked for, so it is waiting to be checked again.`,
        href: `/admin/marketers/deals/${deal.id}`,
        actorId: marketer.userId,
        actorName: marketer.displayName,
      });
    }
    return c.json(dealView(deal, marketer.id));
  });

  /* ═══ BUYERS ════════════════════════════════════════════════════════════ */

  /** One lead, with this marketer's share on it. Same shape the list returns. */
  async function one(db: Db, lead: Lead, marketerId: string) {
    const [row] = await withShares(db, [lead], marketerId);
    return row;
  }

  /** Everyone this marketer handed over, newest movement first. */
  routes.get("/marketing/leads", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const page = await listLeads(db, { reporterId: marketer.id, limit: 100 });
    const items = await withShares(db, page.items, marketer.id);
    return c.json({ items, total: page.total });
  });

  routes.post("/marketing/leads", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    assertActive(marketer);
    const body = await readJson(c, LeadBody);
    const refusal = leadRefusal(body);
    if (refusal) throw new BadRequestError(refusal.message, [refusal]);

    const settings = await readMarketingSettings(db);
    const lead = await createLead(db, marketer, body, settings);
    auditEntityId(c, lead.id);

    if (deps.notify) {
      await deps.notify(db, {
        kind: "marketing-deal",
        title: body.self ? `${marketer.displayName} wants to buy a property` : `${marketer.displayName} logged a buyer`,
        body: body.self
          ? `${body.listingTitle || "A property"}, for themselves. Reach them and move it along.`
          : `${lead.buyerName}. Reach them and move it along.`,
        href: `/admin/marketers/buyers/${lead.id}`,
        actorId: marketer.userId,
        actorName: marketer.displayName,
      });
    }
    if (body.self) {
      await tellPurchase(deps, db, {
        marketerId: marketer.id,
        property: body.listingTitle || "your property",
        step: "interest",
        origin: requestOrigin(c.req),
        requestId: c.get("requestId"),
      });
    }
    return c.json(await one(db, lead, marketer.id), 201);
  });

  /** Theirs, or the 404 a missing id gets. Somebody else's buyer is not their business. */
  routes.get("/marketing/leads/:id", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const id = pathParam(c, "id");
    const lead = await getLeadFor(db, id, marketer.id);
    if (!lead) throw new NotFoundError(`lead ${id}`);
    return c.json(await one(db, lead, marketer.id));
  });

  /**
   * The marketer closing their own buyer.
   *
   * Only `lost`, and `moveLead` enforces that rather than trusting this route:
   * the rule belongs next to the write, where the admin path cannot route
   * around it either.
   */
  routes.post("/marketing/leads/:id/state", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    assertActive(marketer);
    const id = pathParam(c, "id");
    const found = await getLeadFor(db, id, marketer.id);
    if (!found) throw new NotFoundError(`lead ${id}`);

    const body = await readJson(c, MoveBody);
    const lead = await moveLead(
      db,
      id,
      body.to,
      body,
      { id: marketer.id, name: marketer.displayName, side: "marketer" },
      reverseFunds,
    );
    auditEntityId(c, lead.id);

    if (deps.notify) {
      await deps.notify(db, {
        kind: "marketing-deal",
        title: `${marketer.displayName} closed a buyer`,
        body: `${lead.buyerName}. ${body.reason}.`,
        href: `/admin/marketers/buyers/${lead.id}`,
        actorId: marketer.userId,
        actorName: marketer.displayName,
      });
    }
    return c.json(await one(db, lead, marketer.id));
  });

  routes.post("/marketing/leads/:id/note", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    assertActive(marketer);
    const id = pathParam(c, "id");
    const found = await getLeadFor(db, id, marketer.id);
    if (!found) throw new NotFoundError(`lead ${id}`);

    const body = await readJson(c, LeadNoteBody);
    const lead = await noteOnLead(db, id, body.note, {
      id: marketer.id,
      name: marketer.displayName,
      side: "marketer",
    });
    auditEntityId(c, lead.id);
    return c.json(await one(db, lead, marketer.id));
  });

  routes.get("/marketing/money", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const settings = await readMarketingSettings(db);
    const [balance, lines, payments] = await Promise.all([
      balanceFor(db, marketer.id, settings.currency, settings.selfPurchaseCommission),
      listLedger(db, marketer.id, 60),
      payHistoryFor(db, marketer.id, 24),
    ]);
    return c.json({
      balance,
      lines,
      payments,
      bank: marketer.bank,
      issueWindowDays: settings.issueWindowDays,
      month: payMonth(Date.now()),
    });
  });

  /** Every money event, for the history screen. Filtered on the client: a
      marketer's statement is small enough that a round trip per filter tap
      would be slower than the filter itself. */
  routes.get("/marketing/statement", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const items = await statementFor(db, marketer.id, 400);
    return c.json({ items, joinedAt: marketer.joinedAt });
  });

  routes.post("/marketing/issues", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const body = await readJson(
      c,
      z.object({ payRunId: str().max(64), text: str().max(600).default("") }).strict(),
    );
    const settings = await readMarketingSettings(db);
    const issue = await openIssue(db, marketer, body.payRunId, body.text, settings);
    auditEntityId(c, issue.id);
    if (deps.notify) {
      await deps.notify(db, {
        kind: "marketing-issue",
        title: `${marketer.displayName} did not get their payment`,
        body: `${issue.month}. They say the transfer never arrived.`,
        href: "/admin/marketers/problems",
        actorId: marketer.userId,
        actorName: marketer.displayName,
      });
    }
    return c.json({ issue }, 201);
  });

  routes.get("/marketing/issues", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    return c.json({ items: await listIssues(db, { marketerId: marketer.id, limit: 20 }) });
  });

  routes.post("/marketing/issues/:id/reply", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const id = pathParam(c, "id");
    const issue = await getIssue(db, id);
    if (!issue || issue.marketerId !== marketer.id) throw new NotFoundError(`payment problem ${id}`);
    const body = await readJson(c, z.object({ text: str().min(1).max(600) }).strict());
    return c.json({
      issue: await replyToIssue(db, id, {
        byName: marketer.displayName,
        bySide: "marketer",
        text: body.text,
        proof: [],
      }),
    });
  });

  routes.post("/marketing/issues/:id/close", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    const id = pathParam(c, "id");
    const issue = await getIssue(db, id);
    if (!issue || issue.marketerId !== marketer.id) throw new NotFoundError(`payment problem ${id}`);
    await readJsonOrEmpty(c, z.object({}).strict());
    return c.json({
      issue: await resolveIssue(db, id, {
        byName: marketer.displayName,
        bySide: "marketer",
        text: "Got it now, thank you.",
      }),
    });
  });

  /**
   * Proof of a deal, straight from a phone camera.
   *
   * The console's image library is an admin surface a marketer cannot reach, so
   * this is its own upload: same storage, same byte sniffing, but the file is
   * not added to anybody's media library.
   */
  routes.post("/marketing/uploads", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const marketer = await currentMarketer(db, c);
    assertActive(marketer);
    if (!deps.storage || !deps.sniff) {
      throw new PreconditionFailedError("uploads_unavailable", {
        detail: "File storage is not set up on this site yet.",
      });
    }
    deps.storage.assertConfigured();

    const form = await c.req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      throw new BadRequestError("file", [{ path: "file", message: "a file is required" }]);
    }
    if (file.size > MAX_PROOF_BYTES) {
      throw new BadRequestError("file", [
        { path: "file", message: "that photo is over 12MB. Take it again at a smaller size." },
      ]);
    }
    const buffer = await file.arrayBuffer();
    const sniffed = deps.sniff(buffer);
    const key = `marketing/${newId("deal", Date.now())}.${sniffed.extension}`;
    const stored = await deps.storage.put(key, buffer, sniffed.contentType);
    return c.json({ url: stored.url }, 201);
  });

  return routes;
}

/* ═══════════════════════════════════════════════════════════════════ ADMIN ══ */

/* No deps: everything the console does here is a database write. The app's
   own routes are the ones that have to tell somebody. */
export function marketingAdminRoutes(deps: MarketingDeps = {}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const accrue = deps.accrue ?? noAccrual;
  const reverseFunds = deps.reverseFunds ?? noReversal;

  routes.get("/admin/marketing/counts", requireAuth(), async (c) => {
    const db = await currentDb(c);
    return c.json({ counts: await marketingCounts(db) });
  });

  routes.get("/admin/marketing/settings", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const [settings, provider, keySaved] = await Promise.all([
      readMarketingSettings(db),
      providerState(db),
      paystackKeySaved(db),
    ]);
    // The key itself never leaves the server; the console only needs to know
    // whether one is saved so it can say so and offer to replace it.
    return c.json({ settings, bankCheck: provider.ready, paystackKeySaved: keySaved });
  });

  routes.patch("/admin/marketing/settings", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const body = await readJson(c, SettingsBody);
    if (body.commission) {
      /* One refusal over the whole matrix, naming the cell. Five shares that are
         each legal can still add up past the deal, which is exactly the case the
         old three-rate check could not see. */
      const refusal = matrixRefusal(body.commission as CommissionMatrix);
      if (refusal) {
        throw new BadRequestError("commission", [{ path: "commission", message: refusal }]);
      }
    }
    const { paystackKey, ...rest } = body;
    if (paystackKey !== undefined) await writePaystackKey(db, paystackKey);
    const settings = await writeMarketingSettings(db, rest as Partial<MarketingSettings>);
    const [provider, keySaved] = await Promise.all([providerState(db), paystackKeySaved(db)]);
    return c.json({ settings, bankCheck: provider.ready, paystackKeySaved: keySaved });
  });

  routes.get("/admin/marketing/marketers", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const q = readQuery(
      c,
      z
        .object({
          status: z.enum(MARKETER_STATUSES).optional(),
          q: str().max(120).optional(),
        })
        .strict(),
    );
    const page = await listMarketers(db, { status: q.status, q: q.q, limit: 100 });
    return c.json(page);
  });

  routes.get("/admin/marketing/marketers/:id", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const id = pathParam(c, "id");
    const marketer = await findMarketerById(db, id);
    if (!marketer) throw new NotFoundError(`marketer ${id}`);
    const settings = await readMarketingSettings(db);
    const [balance, team, chain, deals, lines, payments, messages] = await Promise.all([
      balanceFor(db, id, settings.currency, settings.selfPurchaseCommission),
      teamFor(db, id),
      chainFor(db, id),
      listDeals(db, { reporterId: id, limit: 25 }),
      listLedger(db, id, 25),
      payHistoryFor(db, id, 12),
      listMessages(db, id, 20),
    ]);
    return c.json({
      marketer,
      balance,
      levels: team.levels,
      members: team.members,
      upline: chain.slice(1),
      deals: deals.items,
      lines,
      payments,
      messages,
    });
  });

  /** A private email to one partner, from their page, answered straight back to the admin who wrote it. */
  routes.post("/admin/marketing/marketers/:id/message", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const id = pathParam(c, "id");
    const body = await readJson(
      c,
      z.object({ subject: str().trim().min(1).max(200), message: str().trim().min(1).max(5000) }).strict(),
    );
    const marketer = await findMarketerById(db, id);
    if (!marketer) throw new NotFoundError(`marketer ${id}`);
    if (marketer.email.trim() === "") throw new BadRequestError("This partner has no email address on their profile.");

    const outcome = deps.directMail
      ? await deps.directMail(
          db,
          {
            to: marketer.email,
            replyTo: user.email,
            text: {
              name: marketer.displayName.split(/\s+/u)[0] ?? marketer.displayName,
              subject: body.subject,
              message: body.message,
              senderName: user.displayName,
            },
          },
          { requestId: c.get("requestId"), route: "partner message" },
        )
      : "unconfigured";
    if (outcome === "unconfigured") {
      throw new BadRequestError("Email is not set up yet, so nothing was sent. Connect a mailbox in the console's mail settings first.");
    }
    const message = await recordMessage(db, {
      marketerId: id,
      subject: body.subject,
      body: body.message,
      sentById: user.id,
      sentByName: user.displayName,
      delivered: outcome === "sent",
    });
    auditEntityId(c, id);
    if (outcome === "failed") throw new UpstreamError("mail", "The mail provider refused the message. Try again in a minute.");
    return c.json({ message }, 201);
  });

  /** Every partner as a zip of a styled workbook and a CSV, in the columns the admin ticked. */
  routes.post("/admin/marketing/marketers/export", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const body = await readJson(
      c,
      z
        .object({
          fields: z.array(z.enum(MARKETER_EXPORT_FIELDS)).min(1).max(MARKETER_EXPORT_FIELDS.length),
          fullAccountNumbers: z.boolean().default(false),
        })
        .strict(),
    );
    const settings = await readMarketingSettings(db);
    const fields = MARKETER_EXPORT_FIELDS.filter(
      (field) => body.fields.includes(field) && settings.exportableFields.includes(field),
    );
    if (fields.length === 0) throw new BadRequestError("None of the ticked fields may be exported. Change that under Commission settings.");
    await writeMarketingSettings(db, { exportFields: fields });
    const rows = await marketerExportRows(db, { fullAccountNumbers: body.fullAccountNumbers });
    const stamp = new Date().toISOString().slice(0, 10);
    const file = exportZip(fields, rows, settings.currency, stamp);
    return new Response(new Uint8Array(file), {
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="av-partners-${stamp}.zip"`,
        "cache-control": "no-store",
      },
    });
  });

  routes.post("/admin/marketing/marketers/:id/status", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const id = pathParam(c, "id");
    const body = await readJson(
      c,
      z.object({ status: z.enum(MARKETER_STATUSES), reason: str().max(300).default("") }).strict(),
    );
    const before = await findMarketerById(db, id);
    const marketer = await setMarketerStatus(db, id, body.status, body.reason);
    // Only a change is news. A closed account is told by whoever closed it, not by a lock screen.
    if (before && before.status !== marketer.status && marketer.status !== "banned") {
      const paused = marketer.status === "paused";
      await tellMarketers(deps, db, [
        {
          marketerId: marketer.id,
          urgent: paused,
          message: {
            kind: paused ? "account-paused" : "account-active",
            title: paused ? "Your account is paused" : "Your account is back on",
            body: paused
              ? body.reason.trim() || "Talk to AV Homes to turn it back on."
              : "You can report deals and earn again.",
            url: "/m",
            tag: "account",
          },
        },
      ]);
    }
    return c.json({ marketer });
  });

  routes.get("/admin/marketing/deals", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const q = readQuery(
      c,
      z
        .object({
          status: z.enum(["pending", "approved", "rejected", "info", "cancelled"]).optional(),
          q: str().max(120).optional(),
          listingId: str().max(64).optional(),
        })
        .strict(),
    );
    const page = await listDeals(db, { status: q.status, q: q.q, listingId: q.listingId, limit: 60 });
    return c.json(page);
  });

  /**
   * Check a marketer's bank account, now, from the console.
   *
   * THE ACCOUNT RESOLVING IS THE VERIFICATION. Whether the returned name looks
   * like the marketer's name is reported and never enforced: a wife's account,
   * a business name, a middle name nobody uses and a bank that puts the surname
   * first are all ordinary, and refusing those would send an admin back to
   * typing names by hand. So the name is saved either way and the console shows
   * both, with `matches` as advice.
   */
  routes.post("/admin/marketing/marketers/:id/verify-bank", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const id = pathParam(c, "id");
    const marketer = await findMarketerById(db, id);
    if (!marketer) throw new NotFoundError(`marketer ${id}`);
    if (!marketer.bank) {
      throw new PreconditionFailedError("no_bank", {
        detail: "This marketer has not added a bank account yet.",
      });
    }

    const resolved = await resolveAccount(
      db,
      marketer.bank.accountNumber,
      marketer.bank.bankCode,
      marketer.bank.bankName,
    );
    if (!resolved) {
      return c.json({
        marketer,
        found: false,
        matches: false,
        accountName: "",
        detail: "That account number and bank did not match any account.",
      });
    }

    const bank: MarketerBank = {
      ...marketer.bank,
      bankCode: resolved.bankCode,
      accountName: resolved.accountName,
      verifiedAt: resolved.verifiedAt,
    };
    const after = await updateMarketerBank(db, marketer.id, bank);
    auditEntityId(c, marketer.id);

    return c.json({
      marketer: after,
      found: true,
      accountName: resolved.accountName,
      matches: namesMatch(resolved.accountName, marketer.displayName),
      detail: "",
    });
  });

  routes.get("/admin/marketing/deals/:id", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const id = pathParam(c, "id");
    const deal = await getDeal(db, id);
    if (!deal) throw new NotFoundError(`deal ${id}`);
    const settings = await readMarketingSettings(db);
    const [split, other] = await Promise.all([
      /* A settled deal reports what it actually paid; an unsettled one reports
         what it WOULD pay at today's rates, which is the number an admin is about
         to approve. Never both, and the screen labels which it is showing. */
      deal.status === "approved"
        ? Promise.resolve({
            people: deal.shares,
            funds: deal.fundShares,
            keptMinor: deal.keptMinor,
          })
        : previewSplit(
            db,
            {
              closerKind: deal.selfPurchase && !settings.selfPurchaseCommission ? "direct" : deal.closerKind,
              closerId: deal.closerId,
              ownership: deal.ownership,
              kind: deal.listingType,
              amountMinor: deal.amountMinor,
            },
            settings,
          ),
      listDeals(db, { limit: 5, q: "" }).then((page) =>
        page.items.filter(
          (row) =>
            row.id !== deal.id &&
            row.listingId === deal.listingId &&
            row.unitKey === deal.unitKey &&
            ["pending", "approved"].includes(row.status),
        ),
      ),
    ]);
    return c.json({
      deal,
      split,
      /* Kept as `shares` too, so the screen's existing reader does not break on a
         deploy where the page has not shipped yet. */
      shares: split.people,
      alsoClaimed: other,
      // The page reads today's commission only; the rest of the settings are marketing's.
      rates: { commission: settings.commission },
      fundNames: { reward: settings.rewardPoolName, foundation: settings.foundationName },
    });
  });

  /* ═══ RECORDING A SALE ═══════════════════════════════════════════════════ */

  /**
   * The closer picker's search. Code or name, at most eight.
   *
   * Two characters minimum, so an empty box does not return the whole network.
   */
  routes.get("/admin/marketing/closers", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const q = readQuery(c, z.object({ q: str().max(80).default("") }).strict());
    return c.json({ closers: await findClosers(db, q.q) });
  });

  /**
   * What the sale would pay, before anything is written.
   *
   * The sheet's live breakdown reads this on every amount and closer change, so
   * the number somebody confirms is the number the server would produce. It
   * writes nothing.
   */
  routes.post("/admin/marketing/sales/preview", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const body = await readJson(c, SalePreviewBody);
    const settings = await readMarketingSettings(db);
    const facts = deps.listingFacts ? await deps.listingFacts(db, body.listingId) : null;
    if (!facts) throw new NotFoundError(`listing ${body.listingId}`);
    const split = await previewSplit(
      db,
      {
        closerKind: body.closer.kind,
        closerId: body.closer.kind === "marketer" ? body.closer.marketerId : "",
        ownership: facts.ownership,
        kind: body.kind,
        amountMinor: body.amountMinor,
      },
      settings,
    );
    return c.json({
      split,
      ownership: facts.ownership,
      currency: settings.currency,
      fundNames: { reward: settings.rewardPoolName, foundation: settings.foundationName },
    });
  });

  /**
   * The ONE door from live to closed.
   *
   * Two writes in sequence, in one handler, and the ordering is the point: the
   * deal and its money first, then the listing. A crash between them leaves a
   * recorded sale on a listing that still says live, which the sold-still-listed
   * alert names and `close-listing` below finishes without writing money again. A
   * retry of THIS route would be refused, since the listing now has an approved
   * deal. The other order would take a
   * property off the market with no record of who sold it or for how much, which
   * is the exact hole this whole flow exists to close.
   *
   * `closeListing` is a port: this package may not write another's collection.
   */
  routes.post("/admin/marketing/sales", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const body = await readJson(c, RecordSaleBody);
    const settings = await readMarketingSettings(db);

    const facts = deps.listingFacts ? await deps.listingFacts(db, body.listingId) : null;
    if (!facts) throw new NotFoundError(`listing ${body.listingId}`);
    assertUnit(facts, body.unitKey);

    const deal = await recordSale(
      db,
      {
        listingId: body.listingId,
        unitKey: body.unitKey,
        kind: body.kind,
        amountMinor: body.amountMinor,
        currency: settings.currency,
        buyerName: body.buyerName,
        buyerPhone: body.buyerPhone,
        buyerEmail: body.buyerEmail,
        closedOn: body.closedOn || Date.now(),
        proof: body.proof,
        note: body.note,
        closer: body.closer,
        dealId: body.dealId ?? null,
        plan: body.plan,
        actorId: user.id,
        actorName: user.displayName,
      },
      settings,
      {
        ownership: facts.ownership,
        title: facts.title,
        location: facts.location,
        estate: facts.estate,
      },
      accrue,
    );
    auditEntityId(c, deal.id);

    if (deps.closeListing) {
      await deps.closeListing(db, {
        listingId: body.listingId,
        unitKey: deal.unitKey,
        dealId: deal.id,
        actorId: user.id,
        actorName: user.displayName,
      });
    }
    // Settling a deal a marketer reported reads as an approval; a sale typed in here, as one recorded for them.
    await tellMarketers(deps, db, decisionNotes(deal, !body.dealId));
    await greetBuyer(deps, db, deal, requestOrigin(c.req), c.get("requestId"));

    return c.json({ deal }, 201);
  });

  /*
   * TAKE A SOLD LISTING OFF THE MARKET, for a deal already on the record.
   *
   * Approving a marketer's deal writes the commission and both fund shares, and
   * leaves the listing live, because checking proof and taking a house down are
   * two decisions. This is the second one. It writes NO money: the money is
   * already written, and running `recordSale` again for the same deal would pay
   * every marketer in the chain twice.
   *
   * It is also the recovery for a crash between the two writes in the route
   * above: a sale on the record whose listing still says live.
   *
   * Which deals are waiting is `/admin/marketing/awaiting-close`, answered at the
   * composition root because it needs both collections.
   */
  routes.post("/admin/marketing/deals/:id/close-listing", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const id = pathParam(c, "id");
    const deal = await getDeal(db, id);
    if (!deal) throw new NotFoundError(`deal ${id}`);
    if (deal.status !== "approved") {
      throw new PreconditionFailedError("not_settled", {
        detail: "Approve the deal first. A listing comes off the market once its sale is on the record.",
      });
    }
    const facts = deps.listingFacts ? await deps.listingFacts(db, deal.listingId) : null;
    if (!facts) throw new NotFoundError(`listing ${deal.listingId}`);
    // A unit: only that unit comes off, and the rest stay on the market.
    if (deal.unitKey !== "") {
      if (!deps.closeListing) throw new Error("closeListing port is not wired");
      const unit = facts.units.find((u) => u.key === deal.unitKey);
      if (unit && !unit.available) return c.json({ closed: true, already: true });
      await deps.closeListing(db, {
        listingId: deal.listingId,
        unitKey: deal.unitKey,
        dealId: deal.id,
        actorId: user.id,
        actorName: user.displayName,
      });
      auditEntityId(c, deal.id);
      return c.json({ closed: true, already: false });
    }
    // Already down is the answer the caller wanted, so it is not an error.
    if (facts.status === "closed") return c.json({ closed: true, already: true });
    if (facts.status !== "live" && facts.status !== "under-offer") {
      throw new PreconditionFailedError("not_on_market", {
        detail: "This listing is not on the market, so there is nothing to take down.",
      });
    }
    if (!deps.closeListing) throw new Error("closeListing port is not wired");
    await deps.closeListing(db, {
      listingId: deal.listingId,
      unitKey: "",
      dealId: deal.id,
      actorId: user.id,
      actorName: user.displayName,
    });
    auditEntityId(c, deal.id);
    return c.json({ closed: true, already: false });
  });

  routes.post("/admin/marketing/deals/:id/review", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const id = pathParam(c, "id");
    const body = await readJson(c, ReviewBody);
    const settings = await readMarketingSettings(db);
    const deal = await reviewDeal(
      db,
      id,
      { ...body, actorId: user.id, actorName: user.displayName },
      settings,
      accrue,
    );
    await settleDeal(deps, db, deal, { id: user.id, name: user.displayName });
    await tellMarketers(deps, db, decisionNotes(deal));
    await greetBuyer(deps, db, deal, requestOrigin(c.req), c.get("requestId"));
    if (deal.selfPurchase && deal.status === "approved") {
      if (deal.leadId) {
        await closeSelfLead(db, { leadId: deal.leadId, dealId: deal.id, onPlan: Boolean(deal.plan) }, {
          id: user.id,
          name: user.displayName,
          side: "admin",
        });
      }
      const step = { marketerId: deal.reporterId, property: deal.listingTitle, origin: requestOrigin(c.req), requestId: c.get("requestId") };
      if (deal.paidMinor > 0) await tellPurchase(deps, db, { ...step, step: "payment-verified" });
      if (deal.paidMinor >= deal.amountMinor) await tellPurchase(deps, db, { ...step, step: "owner" });
    }
    return c.json({ deal });
  });

  routes.post("/admin/marketing/deals/:id/cancel", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const id = pathParam(c, "id");
    const body = await readJson(c, z.object({ reason: str().max(400).default("") }).strict());
    const before = await getDeal(db, id);
    const deal = await cancelDeal(
      db,
      id,
      body.reason,
      { id: user.id, name: user.displayName },
      reverseFunds,
    );
    if (before?.status === "approved") await unsettleDeal(deps, db, deal);
    return c.json({ deal });
  });

  /* ═══ BUYERS ════════════════════════════════════════════════════════════ */

  routes.get("/admin/marketing/leads", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const query = readQuery(c, LeadQuery);
    const [page, counts] = await Promise.all([
      listLeads(db, { limit: query.limit, q: query.q, ...(query.state ? { state: query.state } : {}) }),
      leadCounts(db),
    ]);
    return c.json({ items: page.items, total: page.total, counts });
  });

  routes.get("/admin/marketing/leads/:id", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const id = pathParam(c, "id");
    const lead = await getLead(db, id);
    if (!lead) throw new NotFoundError(`lead ${id}`);
    return c.json(lead);
  });

  /**
   * Any state but `won`, which needs an amount and goes through `convert`.
   *
   * Leaving `won` un-mints the money, and `moveLead` does that by cancelling the
   * deal rather than by deleting anything: the marketer keeps a readable history
   * and a clawback line if they had already been paid.
   */
  routes.post("/admin/marketing/leads/:id/state", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const id = pathParam(c, "id");
    const before = await getLead(db, id);
    if (!before) throw new NotFoundError(`lead ${id}`);
    auditBefore(c, before as unknown as Record<string, unknown>);

    const body = await readJson(c, MoveBody);
    const wonDeal = before.state === "won" && before.dealId ? await getDeal(db, before.dealId) : null;
    const lead = await moveLead(
      db,
      id,
      body.to,
      body,
      { id: user.id, name: user.displayName, side: "admin" },
      reverseFunds,
    );
    // Leaving won cancels its deal, so its unit or listing goes back on the market.
    if (wonDeal?.status === "approved" && lead.state !== "won") await unsettleDeal(deps, db, wonDeal);
    auditEntityId(c, lead.id);
    return c.json(lead);
  });

  routes.post("/admin/marketing/leads/:id/note", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const id = pathParam(c, "id");
    const body = await readJson(c, LeadNoteBody);
    const lead = await noteOnLead(db, id, body.note, {
      id: user.id,
      name: user.displayName,
      side: "admin",
    });
    auditEntityId(c, lead.id);
    return c.json(lead);
  });

  /** They bought. Mints the deal, approves it, and the ledger does the rest. */
  routes.post("/admin/marketing/leads/:id/convert", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const id = pathParam(c, "id");
    const before = await getLead(db, id);
    if (!before) throw new NotFoundError(`lead ${id}`);
    auditBefore(c, before as unknown as Record<string, unknown>);

    const reporter = await findMarketerById(db, before.reporterId);
    if (!reporter) throw new NotFoundError(`marketer ${before.reporterId}`);
    const already = await openDealForLead(db, id);
    if (already) {
      throw new PreconditionFailedError("lead_has_deal", {
        detail: `${firstName(reporter.displayName)} already sent payment proof for this. Check that deal instead of marking it bought again.`,
      });
    }

    const body = await readJson(c, WinBody);
    const settings = await readMarketingSettings(db);
    /* Whose property it is comes from the listing, not the body, for the same
       reason a reported deal's does: it decides the commission. */
    const facts = deps.listingFacts ? await deps.listingFacts(db, body.listingId) : null;
    if (facts) assertUnit(facts, body.unitKey);
    const { lead, dealId } = await winLead(
      db,
      id,
      {
        ...body,
        closedOn: body.closedOn || Date.now(),
        ownership: facts?.ownership ?? "av",
      },
      reporter,
      { id: user.id, name: user.displayName, side: "admin" },
      settings,
      accrue,
    );
    const won = dealId ? await getDeal(db, dealId) : null;
    if (won) await settleDeal(deps, db, won, { id: user.id, name: user.displayName });
    await greetBuyer(deps, db, won, requestOrigin(c.req), c.get("requestId"));
    if (won?.selfPurchase) {
      const step = { marketerId: won.reporterId, property: won.listingTitle, origin: requestOrigin(c.req), requestId: c.get("requestId") };
      // A plan with no deposit has nothing verified yet.
      if (won.paidMinor > 0) await tellPurchase(deps, db, { ...step, step: "payment-verified" });
      if (won.paidMinor >= won.amountMinor) await tellPurchase(deps, db, { ...step, step: "owner" });
    }
    auditEntityId(c, lead.id);
    return c.json({ lead, dealId });
  });

  routes.get("/admin/marketing/pay-runs", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const settings = await readMarketingSettings(db);
    const [runs, counts] = await Promise.all([listPayRuns(db, 24), marketingCounts(db)]);
    return c.json({ items: runs, counts, settings });
  });

  routes.post("/admin/marketing/pay-runs", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const body = await readJsonOrEmpty(
      c,
      z.object({ month: str().max(7).optional() }).strict(),
    );
    const settings = await readMarketingSettings(db);
    const month = body.month && body.month !== "" ? body.month : payMonth(Date.now());
    const run = await buildPayRun(db, month, settings, user.displayName);
    auditEntityId(c, run.id);
    return c.json({ run }, 201);
  });

  routes.get("/admin/marketing/pay-runs/:id", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const id = pathParam(c, "id");
    const run = await getPayRun(db, id);
    if (!run) throw new NotFoundError(`pay run ${id}`);
    return c.json({ run, check: await reconcile(db) });
  });

  routes.post("/admin/marketing/pay-runs/:id/pay", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const id = pathParam(c, "id");
    const body = await readJson(
      c,
      z
        .object({
          marketerId: str().max(64),
          reference: str().max(120).default(""),
          proof: z.array(str().max(600)).max(3).default([]),
        })
        .strict(),
    );
    const run = await markPayItem(db, id, body.marketerId, {
      proof: body.proof,
      reference: body.reference,
      paidByName: user.displayName,
    });
    await tellMarketers(deps, db, paidNote(run, body.marketerId));
    return c.json({ run });
  });

  routes.post("/admin/marketing/pay-runs/:id/hold", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const id = pathParam(c, "id");
    const body = await readJson(
      c,
      z.object({ marketerId: str().max(64), note: str().max(300).default("") }).strict(),
    );
    return c.json({ run: await holdPayItem(db, id, body.marketerId, body.note) });
  });

  routes.post("/admin/marketing/pay-runs/:id/close", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const id = pathParam(c, "id");
    await readJsonOrEmpty(c, z.object({}).strict());
    return c.json({ run: await closePayRun(db, id) });
  });

  routes.get("/admin/marketing/issues", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const status = c.req.query("status");
    return c.json({
      items: await listIssues(db, {
        status: status === "resolved" ? "resolved" : status === "open" ? "open" : undefined,
        limit: 50,
      }),
    });
  });

  routes.post("/admin/marketing/issues/:id/reply", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const id = pathParam(c, "id");
    const body = await readJson(
      c,
      z
        .object({ text: str().min(1).max(600), proof: z.array(str().max(600)).max(3).default([]) })
        .strict(),
    );
    const issue = await replyToIssue(db, id, {
      byName: user.displayName,
      bySide: "admin",
      text: body.text,
      proof: body.proof,
    });
    await tellMarketers(deps, db, issueNote(issue, false));
    return c.json({ issue });
  });

  routes.post("/admin/marketing/issues/:id/resolve", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const id = pathParam(c, "id");
    const body = await readJson(c, z.object({ text: str().max(600).default("") }).strict());
    const issue = await resolveIssue(db, id, {
      byName: user.displayName,
      bySide: "admin",
      text: body.text || "Sorted.",
    });
    await tellMarketers(deps, db, issueNote(issue, true));
    return c.json({ issue });
  });

  /* ──────────────────────────── whatsapp group ─────────────────────────── */

  routes.get("/admin/marketing/whatsapp", requireAuth(), async (c) => {
    return c.json(await whatsappReport(await currentDb(c)));
  });

  routes.get("/admin/marketing/whatsapp/history", requireAuth(), async (c) => {
    return c.json({ items: await listLinkChanges(await currentDb(c)) });
  });

  /*
   * Changing the link is recorded with who, when and why, because every partner's
   * short link follows it the moment it is saved, and "why did the group move"
   * is the first question anybody asks afterwards.
   */
  routes.put("/admin/marketing/whatsapp", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const body = await readJson(
      c,
      z
        .object({
          url: str().trim().max(300),
          reason: z.enum(WHATSAPP_CHANGE_REASONS),
          note: str().trim().max(WHATSAPP_NOTE_MAX).default(""),
        })
        .strict(),
    );
    if (body.url !== "" && !isWhatsappGroupUrl(body.url)) {
      throw new BadRequestError("url", [
        { path: "url", message: "Paste the group's invite link, which starts https://chat.whatsapp.com/" },
      ]);
    }
    if (body.reason === "other" && body.note.length < 3) {
      throw new BadRequestError("note", [{ path: "note", message: "Say in a few words why the link is changing." }]);
    }
    const previous = (await readMarketingSettings(db)).whatsappGroupUrl;
    if (previous === body.url) {
      throw new BadRequestError("url", [{ path: "url", message: "That is already the group link." }]);
    }

    await writeMarketingSettings(db, { whatsappGroupUrl: body.url });
    const { invited } = await inviteUninvited(deps, db, requestOrigin(c.req), {
      requestId: c.get("requestId"),
      route: "PUT /admin/marketing/whatsapp",
    });
    await recordLinkChange(db, {
      url: body.url,
      previousUrl: previous,
      reason: body.url === "" ? "removed" : body.reason,
      note: body.note,
      byId: user.id,
      byName: user.displayName,
      invited,
    });
    return c.json({ ...(await whatsappReport(db)), justInvited: invited });
  });

  routes.post("/admin/marketing/whatsapp/remind", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const result = await remindPartners(deps, db, requestOrigin(c.req), {
      requestId: c.get("requestId"),
      route: "POST /admin/marketing/whatsapp/remind",
    });
    return c.json(result);
  });

  /* ─────────────────────────────── updates ─────────────────────────────── */

  routes.get("/admin/marketing/updates", requireAuth(), async (c) => {
    const db = await currentDb(c);
    return c.json({ items: await listUpdates(db, 100) });
  });

  routes.post("/admin/marketing/updates", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const user = currentUser(c);
    const body = await readJson(c, CreateUpdateBody);
    const input = { ...body, startsAt: body.startsAt === 0 ? Date.now() : body.startsAt };
    assertUpdate(input);
    const update = await createUpdate(db, input, { id: user.id, name: user.displayName });
    auditEntityId(c, update.id);
    await announceUpdate(deps, db, update, null);
    return c.json({ update }, 201);
  });

  routes.patch("/admin/marketing/updates/:id", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const id = pathParam(c, "id");
    const body = await readJson(c, PatchUpdateBody);
    const current = await getUpdate(db, id);
    if (!current) throw new NotFoundError(`update ${id}`);
    auditBefore(c, current as unknown as Record<string, unknown>);
    const patch = body.startsAt === 0 ? { ...body, startsAt: Date.now() } : body;
    // Checked as the card will stand after the write, not as the patch alone.
    assertUpdate({ ...toMarketingUpdate(current), ...patch });
    const update = await saveUpdate(db, id, patch);
    await announceUpdate(deps, db, update, toMarketingUpdate(current));
    return c.json({ update });
  });

  routes.delete("/admin/marketing/updates/:id", requireAuth(), async (c) => {
    const db = await currentDb(c);
    const id = pathParam(c, "id");
    const current = await getUpdate(db, id);
    if (!current) throw new NotFoundError(`update ${id}`);
    auditBefore(c, current as unknown as Record<string, unknown>);
    await deleteUpdate(db, id);
    return c.json({ ok: true });
  });

  return routes;
}
