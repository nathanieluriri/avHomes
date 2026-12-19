import type { AssignableRole, PartnerLimitOverrides, PartnerRole, PartnerStatus, Role } from "@avhomes/contracts";

/** The stored shapes. The wire shapes live in @avhomes/contracts. */

export interface UserDoc {
  _id: string;
  /** Lowercased on write, so the unique index is the whole constraint. */
  email: string;
  displayName: string;
  role: Role;
  /** Null under the Clerk door, and until a password claim under the other. */
  passwordHash: string | null;
  /**
   * The profile a buyer meets. Absent on every account created before these
   * existed, which is why every read below coalesces rather than assuming.
   */
  avatarUrl?: string | null;
  title?: string | null;
  phone?: string | null;
  /** Absent on every account made before partner companies; reads as null. */
  partnerId?: string | null;
  partnerRole?: PartnerRole | null;
  createdAt: number;
  updatedAt: number;
  /** Non-null means revoked. Sessions were destroyed with it. */
  disabledAt: number | null;
  /**
   * The mailed password-reset code. Same shape as the invite code on `InviteDoc`,
   * and only ever written by `repo/password-resets.ts`.
   *
   * Optional rather than migrated: an account that has never asked for a reset has
   * no key at all here, which every read below treats as "no code pending". Only
   * the keyed HMAC of the six digits is kept, never the code.
   *
   * Present only while the deployment can actually mail (see the dated rule in
   * `routes/doors.ts`): with no mail provider these fields stay empty forever,
   * because a reset nobody can complete is worse than an absent one.
   */
  resetCodeHash?: string | null;
  resetCodeExpiresAt?: number | null;
  /** Guesses spent on the current code, the right one included. */
  resetCodeAttempts?: number;
  /** When a code was last mailed, for the resend cooldown. */
  resetCodeSentAt?: number | null;
  /** Mailed codes over the account's life. Never reset, so the cap holds. */
  resetCodeSends?: number;
}

export interface SessionDoc {
  /** The HMAC of the token under SESSION_SECRET. The raw token is never stored. */
  _id: string;
  userId: string;
  createdAt: number;
  lastSeenAt: number;
  /** The sliding window. The authority on whether this session is alive. */
  expiresAt: number;
  /** The hard ceiling a slide can never push past. */
  absoluteExpiresAt: number;
  /** Written only so a TTL index can sweep the row. Never read by the app. */
  expiresAtDate: Date;
  userAgent: string | null;
}

export interface InviteDoc {
  _id: string;
  email: string;
  role: Role;
  invitedBy: string;
  createdAt: number;
  expiresAt: number;
  acceptedAt: number | null;
  /** The company a partner invite joins, and which seat. Absent on a team invite. */
  partnerId?: string | null;
  partnerRole?: PartnerRole | null;
  /** An owner invite only: the role the inviting owner takes once it is accepted. */
  stepDownTo?: AssignableRole | null;
  /**
   * The password door's proof that the claimant reads this inbox. Only a keyed
   * HMAC of the six digits is kept. Absent until a code is first asked for.
   */
  codeHash?: string | null;
  codeExpiresAt?: number | null;
  /** Guesses spent on the current code, the right one included. */
  codeAttempts?: number;
  /** When a code was last MAILED, for the resend cooldown. Handed-out codes do not count. */
  codeSentAt?: number | null;
  /** Mailed codes over the invite's life. Never reset, so the cap holds across claims. */
  codeSends?: number;
}

export interface PartnerDoc {
  _id: string;
  name: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string;
  status: PartnerStatus;
  statusReason: string;
  limits: PartnerLimitOverrides;
  mainUserId: string | null;
  applicationId: string | null;
  createdAt: number;
  updatedAt: number;
  revision: number;
}

export interface AuthAttemptDoc {
  _id: string;
  key: string;
  windowStart: number;
  count: number;
  expiresAtDate: Date;
}

/** Sliding window, refreshed on use. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** The ceiling. A slide never pushes past this, so a session cannot live forever. */
export const SESSION_ABSOLUTE_MAX_MS = 90 * 24 * 60 * 60 * 1000;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The invite code. Five guesses at a million, times ten mailed codes, is a
 * 1 in 20,000 chance for someone who never sees the inbox.
 */
export const INVITE_CODE_TTL_MS = 10 * 60 * 1000;
export const INVITE_CODE_MAX_ATTEMPTS = 5;
export const INVITE_CODE_RESEND_MS = 60 * 1000;
export const INVITE_CODE_MAX_SENDS = 10;

/**
 * The password-reset code.
 *
 * Same guess budget as the invite code, and the same ten-minute life, but half
 * the sends: an invite is one address joining once, while a reset can be asked
 * for by anyone typing an address, and each ask is an email from this domain.
 * Five is a person who lost two emails and a colleague who mistypes an address,
 * and nothing for a script.
 */
export const RESET_CODE_TTL_MS = 10 * 60 * 1000;
export const RESET_CODE_MAX_ATTEMPTS = 5;
export const RESET_CODE_RESEND_MS = 60 * 1000;
export const RESET_CODE_MAX_SENDS = 5;

/**
 * Only re-write `expiresAt` when it has moved enough to matter. A write on every
 * request would turn every authenticated read into a read plus a write.
 */
export const SESSION_SLIDE_THRESHOLD_MS = 60 * 60 * 1000;

export const LOGIN_IP_LIMIT = 20;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const ENQUIRY_IP_LIMIT = 10;
export const ENQUIRY_WINDOW_MS = 60 * 60 * 1000;

/**
 * A chat thread is not a contact form, so it does not get the contact form's
 * ceiling.
 *
 * OPENING one is the expensive act: it creates a document and mails somebody, so
 * it is counted against the enquiry bucket above alongside form posts. Sending a
 * MESSAGE into a thread that already exists appends to a document that is
 * already there, and a real conversation is dozens of short lines in a few
 * minutes. Ten an hour, the form's figure, would cut off the third exchange of
 * an ordinary chat, so messages get their own far looser bucket.
 *
 * It is still a bucket. Without one, a thread token is an unauthenticated append
 * to a document that this deployment then has to store and mail.
 */
export const CHAT_MESSAGE_IP_LIMIT = 120;
export const CHAT_MESSAGE_WINDOW_MS = 60 * 60 * 1000;

/**
 * How much of a conversation one thread will hold, and how long one line may be.
 *
 * The messages are EMBEDDED in the enquiry document, so the cap is not a
 * preference: MongoDB refuses a document over 16MB, and an unbounded array in a
 * record anyone on the internet can append to is that limit with a countdown on
 * it. At these figures a full thread is a few hundred KB.
 */
export const CHAT_MAX_MESSAGES = 300;
export const CHAT_MAX_BODY = 4000;
/**
 * TWO ceilings, because rate and growth are different problems.
 *
 * `PULSE_IP_LIMIT` bounds beacons per minute. It has to be generous: a browser
 * beacons on load, on every navigation and once a minute while the tab is
 * visible, and a whole office behind one NAT shares an address. Generous is
 * fine, because a beacon against a session that already exists only moves a
 * timestamp on a document that is already there.
 *
 * `PULSE_NEW_IP_LIMIT` bounds the creation of NEW session documents, and it is
 * the one that actually protects anything. A rate ceiling alone does not: at
 * 120 a minute a loop minting fresh ids writes 172,800 rows a day, sets the
 * Sessions tile to whatever it likes, and fills the collection. So new sessions
 * get their own, far tighter bucket.
 *
 * 60 an hour from one address is a lot for this site and nothing for a script.
 * The honest cost is that a very large carrier NAT can clip against it, and
 * when it does the beacon is refused and the visit goes UNCOUNTED. That
 * direction is deliberate: this figure should undercount under pressure rather
 * than overcount, because an operator can act on a number that is too low and
 * cannot act on one that has been set by a stranger.
 */
export const PULSE_IP_LIMIT = 120;
export const PULSE_WINDOW_MS = 60 * 1000;
export const PULSE_NEW_IP_LIMIT = 60;
export const PULSE_NEW_WINDOW_MS = 60 * 60 * 1000;

/**
 * Tighter than the enquiry ceiling, because a subscribe body is one field.
 *
 * An enquiry costs the sender a name and a paragraph, so the ceiling can afford
 * to be polite. An address costs a script nothing, and the damage is not load:
 * it is a list full of people who never asked, which is the thing that gets a
 * sending domain blocked. Five an hour from one address is a household signing
 * up together, and nothing else.
 */
export const SUBSCRIBE_IP_LIMIT = 5;
export const SUBSCRIBE_WINDOW_MS = 60 * 60 * 1000;

/**
 * The cookie name.
 *
 * `__Host-` is not decoration. The browser refuses a cookie with this prefix
 * unless it is Secure, has Path=/ and carries NO Domain attribute. That last one
 * is the point: without it any subdomain, including a preview deployment or
 * anything an attacker gets to host on the registrable domain, can set a cookie
 * the app then treats as a session. That is session fixation with no XSS needed.
 *
 * The prefix also requires HTTPS, so local development over http falls back to a
 * plain name. `secureCookieName()` is the one place that decides.
 */
export const SESSION_COOKIE_SECURE = "__Host-avhomes_session";
export const SESSION_COOKIE_INSECURE = "avhomes_session";
