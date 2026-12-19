import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import { mintInviteCode, resetCodeHash, sameResetCode } from "../crypto";
import {
  RESET_CODE_MAX_ATTEMPTS,
  RESET_CODE_MAX_SENDS,
  RESET_CODE_RESEND_MS,
  RESET_CODE_TTL_MS,
  type UserDoc,
} from "../schema";

/**
 * The mailed password-reset code, held on the user row.
 *
 * Every function here is the invite-code counterpart in `repo/invites.ts` with
 * the document swapped: the same cooldown-and-cap-in-the-filter trick, the same
 * count-before-compare guess budget, the same spend-and-unset. Copying the shape
 * is deliberate. Two code systems that work differently is two systems to get
 * wrong, and the invite one has been running in production since it shipped.
 */

function users(db: Db) {
  return collection<UserDoc>(db, COLLECTIONS.users);
}

/** The reset fields, read without the hash or the email riding along. */
const RESET_PROJECTION = {
  _id: 1,
  disabledAt: 1,
  resetCodeHash: 1,
  resetCodeExpiresAt: 1,
  resetCodeAttempts: 1,
} as const;

/**
 * A fresh code to mail, or null when nothing may be mailed.
 *
 * Three refusals, all of them in the filter rather than in a read beforehand, so
 * two requests racing inside the cooldown cannot both mint and mail a code:
 *
 * - the resend cooldown and the lifetime send cap;
 * - `disabledAt: null`, because a revoked account is not getting back in;
 * - `passwordHash: { $ne: null }`, because an account that has never set a
 *   password has no password to reset — its way in is the invite claim, and
 *   letting a reset set the first one would skip the membership decision the
 *   claim route makes. MongoDB reads an absent field as null, so this also
 *   refuses a row older than the column.
 */
export async function issueMailedResetCode(
  db: Db,
  userId: string,
  now: number = Date.now(),
): Promise<string | null> {
  const code = mintInviteCode();
  const result = await users(db).updateOne(
    {
      _id: userId,
      disabledAt: null,
      passwordHash: { $ne: null },
      $and: [
        { $or: [{ resetCodeSentAt: { $exists: false } }, { resetCodeSentAt: null }, { resetCodeSentAt: { $lte: now - RESET_CODE_RESEND_MS } }] },
        { $or: [{ resetCodeSends: { $exists: false } }, { resetCodeSends: { $lt: RESET_CODE_MAX_SENDS } }] },
      ],
    },
    {
      $set: {
        resetCodeHash: resetCodeHash(userId, code),
        resetCodeExpiresAt: now + RESET_CODE_TTL_MS,
        resetCodeAttempts: 0,
        resetCodeSentAt: now,
      },
      $inc: { resetCodeSends: 1 },
    },
  );
  return result.modifiedCount === 1 ? code : null;
}

/**
 * Spends the pending code for an account, and says whether it was the right one.
 *
 * The guess is COUNTED before it is compared, in one atomic update, so a burst of
 * parallel guesses cannot all read "no attempts yet" and share one budget. The
 * spend then names the hash it checked, so a code mailed in between wins over the
 * one just typed rather than being guessed at twice.
 *
 * A wrong, expired, used-up and never-issued code all return false: the caller
 * answers them with one message, so this route cannot be asked who has an account.
 */
export async function consumeResetCode(
  db: Db,
  userId: string,
  code: string,
  now: number = Date.now(),
): Promise<boolean> {
  const held = await users(db).findOne({ _id: userId }, { projection: RESET_PROJECTION });
  if (!held?.resetCodeHash || held.disabledAt != null) return false;

  const counted = await users(db).findOneAndUpdate(
    {
      _id: userId,
      resetCodeHash: held.resetCodeHash,
      resetCodeExpiresAt: { $gt: now },
      $or: [{ resetCodeAttempts: { $exists: false } }, { resetCodeAttempts: { $lt: RESET_CODE_MAX_ATTEMPTS } }],
    },
    { $inc: { resetCodeAttempts: 1 } },
    { returnDocument: "after", projection: RESET_PROJECTION },
  );
  if (!counted?.resetCodeHash || !sameResetCode(userId, code, counted.resetCodeHash)) return false;

  const spent = await users(db).updateOne(
    { _id: userId, resetCodeHash: counted.resetCodeHash },
    {
      $set: { updatedAt: now },
      $unset: { resetCodeHash: "", resetCodeExpiresAt: "", resetCodeAttempts: "", resetCodeSentAt: "" },
    },
  );
  return spent.modifiedCount === 1;
}

/**
 * Drops a pending code without changing the password.
 *
 * The compensating half, for the window between spending a code and writing the
 * hash: if the write fails the caller has already burned the code, and leaving a
 * half-consumed one on the row would strand the person mid-reset with a stale
 * cooldown running. Idempotent, and it never touches `resetCodeSends` — the
 * lifetime cap stays spent, because mailing is the expensive part.
 */
export async function clearResetCode(db: Db, userId: string): Promise<void> {
  await users(db).updateOne(
    { _id: userId },
    { $unset: { resetCodeHash: "", resetCodeExpiresAt: "", resetCodeAttempts: "", resetCodeSentAt: "" } },
  );
}
