import type { Collection, Document } from "mongodb";
import type { Db } from "./client";

/**
 * Every collection name in one place.
 *
 * A name typed as a string literal at a call site is a name that gets misspelled
 * exactly once, and a misspelled collection in MongoDB is not an error: it is a
 * new, empty collection that reads as "all the data is gone".
 */
export const COLLECTIONS = {
  migrations: "migrations",
  users: "users",
  sessions: "sessions",
  invites: "invites",
  authAttempts: "auth_attempts",
  properties: "properties",
  testimonials: "testimonials",
  siteStats: "site_stats",
  posts: "posts",
  postRevisions: "post_revisions",
  categories: "categories",
  images: "images",
  enquiries: "enquiries",
  visits: "visits",
  subscribers: "subscribers",
  settings: "settings",
  designNotes: "design_notes",
  audit: "audit",
  tutorialProgress: "tutorial_progress",
  notifications: "notifications",
  quotaRequests: "quota_requests",
  emailTemplates: "email_templates",
  newsletters: "newsletters",
  templateRequests: "template_requests",
  marketers: "marketers",
  marketingDeals: "marketing_deals",
  marketingLedger: "marketing_ledger",
  marketingPayRuns: "marketing_pay_runs",
  marketingIssues: "marketing_issues",
  marketingUpdates: "marketing_updates",
  marketingLeads: "marketing_leads",
  whatsappClicks: "whatsapp_clicks",
  whatsappInvites: "whatsapp_invites",
  whatsappLinkHistory: "whatsapp_link_history",
  merchRequests: "merch_requests",
  marketerMessages: "marketer_messages",
  /* The two pots that belong to nobody. Their own collection rather than rows in
     marketing_ledger, because reconcile() proves that one balances against what
     marketers are owed and a row with no person behind it would break it. */
  fundLedger: "fund_ledger",
  rewardAwards: "reward_awards",
  listingViews: "listing_views",
  partnerApplications: "partner_applications",
  /* Partner companies. Their accounts are users rows carrying the company's id. */
  partners: "partners",
  /* The mail console: one row per member (where they left the page), their
     unsent drafts, and one row per mailbox of harvested correspondents. */
  mailPrefs: "mail_prefs",
  mailDrafts: "mail_drafts",
  mailContacts: "mail_contacts",
  /* Push: one row per subscribed browser, one per notification sent to a
     person, and one per email the site could not send. */
  pushDevices: "push_devices",
  pushLog: "push_log",
  mailFailures: "mail_failures",
  /* Email waiting for the provider's limits, and the sends counted against the daily one. */
  mailQueue: "mail_queue",
  assistantThreads: "assistant_threads",
  assistantMessages: "assistant_messages",
  assistantActions: "assistant_actions",
  assistantUsage: "assistant_usage",
  assistantFeedback: "assistant_feedback",
} as const;

export type CollectionName = (typeof COLLECTIONS)[keyof typeof COLLECTIONS];

/** Typed handle. The generic is the stored document shape, not the wire shape. */
export function collection<T extends Document>(db: Db, name: CollectionName): Collection<T> {
  return db.collection<T>(name);
}

/**
 * Documents carry a string `_id`, never an ObjectId.
 *
 * An ObjectId serialises differently depending on the path it takes to JSON, so
 * the id in a URL and the id in a document stop being the same bytes. A prefixed
 * lexicographically-sortable string is the same value everywhere and doubles as
 * the keyset tiebreaker with no conversion.
 */
export interface BaseDoc {
  _id: string;
  createdAt: number;
  updatedAt: number;
}

/** Mutable aggregates carry a monotonic revision. It is the CAS token. */
export interface VersionedDoc extends BaseDoc {
  revision: number;
  /** Non-null means in the trash. Soft delete is a timestamp, never a boolean. */
  deletedAt: number | null;
}
