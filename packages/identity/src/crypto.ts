import { createHmac, randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { sessionSecret } from "@avhomes/core";

const scrypt = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

/**
 * The session token, and the id derived from it.
 *
 * The RAW TOKEN IS NEVER STORED. `sessions._id` is a keyed HMAC of it, so a
 * stolen database dump cannot be attacked offline the way a plain hash of a
 * high-entropy token could not be anyway, but more importantly cannot be
 * REPLAYED: the attacker holds ids, and an id is not a token.
 */
export function mintSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function tokenId(token: string): string {
  return createHmac("sha256", sessionSecret()).update(token).digest("hex");
}

/**
 * The six digit code. `randomInt` rejects rather than takes a modulo, so every
 * code is equally likely. Serves both the invite claim and the password reset —
 * the two differ in what they are bound to below, not in how they are minted.
 */
export function mintInviteCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

/** Keyed and bound to the invite, so a leaked hash neither reverses nor transplants. */
export function inviteCodeHash(inviteId: string, code: string): string {
  return createHmac("sha256", sessionSecret()).update(`invite-code:${inviteId}:${code}`).digest("hex");
}

export function sameInviteCode(inviteId: string, code: string, stored: string): boolean {
  const given = Buffer.from(inviteCodeHash(inviteId, code), "hex");
  const expected = Buffer.from(stored, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * The reset code, keyed to the ACCOUNT rather than an invite, and under its own
 * prefix. Both halves matter: without the prefix an invite-code hash copied into
 * the reset slot would verify there, and without the id a leaked hash could be
 * transplanted onto another account and replayed against it.
 */
export function resetCodeHash(userId: string, code: string): string {
  return createHmac("sha256", sessionSecret()).update(`reset-code:${userId}:${code}`).digest("hex");
}

export function sameResetCode(userId: string, code: string, stored: string): boolean {
  const given = Buffer.from(resetCodeHash(userId, code), "hex");
  const expected = Buffer.from(stored, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Password hashing: scrypt from node:crypto.
 *
 * This is why the API function pins the Node runtime and never edge. The stored
 * form carries its own parameters so a later cost increase can be rolled out
 * without invalidating every existing hash.
 */
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = await scrypt(password, salt, SCRYPT_KEYLEN);
  return `scrypt$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

/**
 * Constant-time comparison, and a `false` for every malformed stored value.
 *
 * A user row with a null or corrupt hash must verify as "no" rather than throw,
 * because the caller is an unauthenticated login route and an exception there is
 * a 500 that distinguishes a real account from an absent one by timing alone.
 */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  try {
    const salt = Buffer.from(parts[1], "base64url");
    const expected = Buffer.from(parts[2], "base64url");
    const derived = await scrypt(password, salt, expected.length);
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/**
 * A dummy verify, run when no user matched.
 *
 * Without it, a login against an unknown address returns in microseconds while a
 * known one pays for scrypt, and the difference enumerates the user table.
 */
// A precomputed hash of a discarded random password. Verification still runs
// scrypt once, but importing this module performs no random or async work.
const DUMMY_HASH = "scrypt$BqoKu2o4wRz8NFzM41RWXg$4c4HWpT0NFTEU4vEdlaSjzpiPRHbRGDW3M52UQ5ptshPAmIfuPB9wBB3iFRdfoTlv48IrZUtSBlScRJB7T_r_w";

export async function burnPasswordTime(password: string): Promise<void> {
  await verifyPassword(password, DUMMY_HASH);
}
