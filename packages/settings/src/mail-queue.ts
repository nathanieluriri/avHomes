import { Hono } from "hono";
import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import {
  NotImplementedError,
  UnauthenticatedError,
  UpstreamError,
  currentDb,
  newId,
  openSecret,
  sealSecret,
  type AppEnv,
  type MailMessage,
  type Mailer,
} from "@avhomes/core";
import { DEFAULT_DAILY_MAIL_LIMIT, type MailQueueView } from "@avhomes/contracts";
import { requireAdmin } from "@avhomes/identity";
import { recordMailFailure, type MailFailureHook } from "./mail-failures";

/**
 * Email that has to wait for the provider.
 *
 * Ordinary mail is still sent at once. It lands here only when the provider is
 * rate limiting, is briefly down, or the day's budget is spent. Newsletters
 * always go through here. A cron drains the queue a few messages a minute.
 *
 * A send whose outcome is unknown (no answer, or a worker that died mid-send)
 * is not repeated, because a second newsletter is worse than a reported
 * failure. Urgent codes are the exception: a second copy does no harm.
 */

const URGENT = 0;
const NORMAL = 1;
const BULK = 2;
type Rank = typeof URGENT | typeof NORMAL | typeof BULK;

interface QueueDoc {
  _id: string;
  rank: Rank;
  state: "waiting" | "sending" | "sent" | "failed" | "skipped";
  to?: string;
  subject?: string;
  /** The signed message, sealed. Absent on newsletter rows, which are rendered when sent. */
  sealed?: string;
  batchId?: string;
  refId?: string;
  origin?: string;
  attempts?: number;
  nextAt?: number;
  leaseUntil?: number;
  deadlineAt?: number;
  sentAt?: number;
  createdAt: number;
  expiresAtDate?: Date;
}

interface StateDoc {
  _id: string;
  runUntil?: number;
  pausedUntil?: number;
  pauseReason?: string;
  limited?: boolean;
  strikes?: number;
}

const STATE_ID = "mail-queue";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LEASE_MS = 3 * MINUTE;
const RUN_MS = 45_000;
/** Hostinger took about ten in a burst before refusing, and a run starts every minute. */
const PER_RUN = 6;
/** Hostinger limits sends per second as well as per minute and per hour. */
const SPACING_MS = 1_200;
const MAX_ATTEMPTS = 6;
/** Newsletters stop here, which leaves the rest of the day's budget for replies and invites. */
const BULK_SHARE = 0.8;

function rows(db: Db) {
  return collection<QueueDoc>(db, COLLECTIONS.mailQueue);
}

function states(db: Db) {
  return collection<StateDoc>(db, COLLECTIONS.settings);
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/\s+/gu, " ").slice(0, 300);

/* ─────────────────────────────── the budget ─────────────────────────────── */

async function dailyLimit(db: Db): Promise<number> {
  const doc = await collection<{ _id: string; dailyLimit?: number }>(db, COLLECTIONS.settings).findOne(
    { _id: "mail" },
    { projection: { dailyLimit: 1 } },
  );
  return doc?.dailyLimit ?? DEFAULT_DAILY_MAIL_LIMIT;
}

function sentInLastDay(db: Db, now: number): Promise<number> {
  return rows(db).countDocuments({ sentAt: { $gt: now - DAY } });
}

function highestRank(sent: number, limit: number): Rank {
  if (sent >= limit) return URGENT;
  return sent >= Math.floor(limit * BULK_SHARE) ? NORMAL : BULK;
}

/* ───────────────────────────── what went wrong ──────────────────────────── */

type Verdict = "limited" | "blocked" | "retry" | "unknown" | "refused";

export function judge(err: unknown): Verdict {
  if (err instanceof NotImplementedError) return "blocked";
  if (!(err instanceof UpstreamError)) return "retry";
  const { status } = err.answer;
  if (status === undefined || status === 502 || status === 504) return "unknown";
  if (status === 429) return "limited";
  if (status === 401 || status === 402 || status === 403) return "blocked";
  return status >= 500 ? "retry" : "refused";
}

async function pause(db: Db, err: unknown, now: number): Promise<number> {
  const state = await states(db).findOne({ _id: STATE_ID });
  // Several refusals during one pause are one strike, or a burst would stretch it to an hour.
  const during = (state?.pausedUntil ?? 0) > now;
  const strikes = Math.max((state?.strikes ?? 0) - (during ? 1 : 0), 0);
  const asked = err instanceof UpstreamError ? err.answer.retryAfterMs : undefined;
  const wait = asked ?? Math.min(5 * MINUTE * 2 ** strikes, 60 * MINUTE);
  const until = now + Math.min(wait, DAY);
  await states(db).updateOne(
    { _id: STATE_ID },
    { $max: { pausedUntil: until }, $set: { pauseReason: reasonOf(err), limited: judge(err) === "limited", strikes: Math.min(strikes + 1, 10) } },
    { upsert: true },
  );
  return until;
}

/* ───────────────────────────── on the way in ────────────────────────────── */

async function enqueue(db: Db, message: MailMessage, nextAt: number, now: number): Promise<void> {
  await rows(db).insertOne({
    _id: newId("mlq", now),
    rank: message.urgent ? URGENT : NORMAL,
    state: "waiting",
    to: message.to,
    subject: message.subject,
    sealed: sealSecret(JSON.stringify(message)),
    attempts: 0,
    nextAt,
    deadlineAt: message.expiresAt ?? now + 3 * DAY,
    createdAt: now,
  });
}

/** Counted after the provider took it, so a failure here must never reach the caller. */
async function countSend(db: Db, rank: Rank): Promise<void> {
  const now = Date.now();
  try {
    await rows(db).insertOne({
      _id: newId("mlq", now),
      rank,
      state: "sent",
      sentAt: now,
      createdAt: now,
      expiresAtDate: new Date(now + 2 * DAY),
    });
  } catch (err) {
    console.error("[mail]", JSON.stringify({ counting: true, message: reasonOf(err) }));
  }
}

/** Sends at once, and queues what the provider cannot take yet. Throws only for a real refusal. */
export function queueingMailer(inner: Mailer, resolveDb: () => Promise<Db>): Mailer {
  return {
    assertConfigured: () => inner.assertConfigured(),
    async send(message) {
      const db = await resolveDb().catch(() => null);
      if (!db) return inner.send(message);
      const rank = message.urgent ? URGENT : NORMAL;
      const now = Date.now();

      if (rank === NORMAL && !message.neverQueue) {
        const nextAt = await Promise.all([sentInLastDay(db, now), dailyLimit(db), states(db).findOne({ _id: STATE_ID })]).then(
          ([sent, limit, state]) => {
            if (state?.limited && (state.pausedUntil ?? 0) > now) return state.pausedUntil!;
            return sent >= limit ? now : null;
          },
          () => null,
        );
        if (nextAt !== null) return enqueue(db, message, nextAt, now);
      }

      try {
        await inner.send(message);
      } catch (err) {
        const verdict = judge(err);
        const canWait = verdict === "limited" || verdict === "retry" || (verdict === "unknown" && rank === URGENT);
        if (!canWait || message.neverQueue) throw err;
        try {
          const until = verdict === "limited" ? await pause(db, err, now) : now + MINUTE;
          await enqueue(db, message, rank === URGENT ? Math.min(until, now + MINUTE) : until, now);
        } catch (queueErr) {
          console.error("[mail]", JSON.stringify({ queueing: true, message: reasonOf(queueErr) }));
          throw err;
        }
        return;
      }
      await countSend(db, rank);
    },
  };
}

/* ─────────────────────────────── newsletters ────────────────────────────── */

export interface BulkRef {
  batchId: string;
  refId: string;
  origin: string;
}

/** The newsletter side, joined in the app so this package need not know newsletters exist. */
export interface BulkSource {
  /** Null when this person should no longer get it, for example after unsubscribing. */
  render(db: Db, ref: BulkRef): Promise<MailMessage | null>;
  /** Brings every batch still going out up to date. Runs after each drain. */
  sync(db: Db): Promise<void>;
}

/** Safe to repeat: a person already queued or sent for this batch is left alone. */
export async function enqueueBulk(
  db: Db,
  batch: { batchId: string; origin: string; subject: string },
  people: { id: string; email: string }[],
): Promise<void> {
  const now = Date.now();
  for (let i = 0; i < people.length; i += 500) {
    await rows(db).bulkWrite(
      people.slice(i, i + 500).map((person) => ({
        updateOne: {
          filter: { _id: `${batch.batchId}:${person.id}` },
          update: {
            $setOnInsert: {
              rank: BULK,
              state: "waiting" as const,
              to: person.email,
              subject: batch.subject,
              batchId: batch.batchId,
              refId: person.id,
              origin: batch.origin,
              attempts: 0,
              nextAt: now,
              deadlineAt: now + 14 * DAY,
              createdAt: now,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }
}

/** Takes back what has not gone out yet. */
export async function dropWaitingBulk(db: Db, batchId: string): Promise<void> {
  await rows(db).deleteMany({ batchId, state: "waiting" });
}

/** Clears these people's failed rows, so queueing the batch again reaches them. */
export async function dropFailedBulk(db: Db, batchId: string, refIds: string[]): Promise<void> {
  await rows(db).deleteMany({ batchId, state: "failed", refId: { $in: refIds } });
}

export async function bulkCounts(db: Db, batchId: string): Promise<{ sent: number; failed: number; left: number }> {
  const [sent, failed, left] = await Promise.all([
    rows(db).countDocuments({ batchId, state: "sent" }),
    rows(db).countDocuments({ batchId, state: "failed" }),
    rows(db).countDocuments({ batchId, state: { $in: ["waiting", "sending"] } }),
  ]);
  return { sent, failed, left };
}

/* ─────────────────────────────── on the way out ─────────────────────────── */

export interface DrainDeps {
  /** The transport under the queue. Passing the app's mailer here would queue from the queue. */
  transport: Mailer;
  bulk?: BulkSource;
  onFailure?: MailFailureHook;
  spacingMs?: number;
}

async function takeRun(db: Db, now: number): Promise<boolean> {
  await states(db).updateOne({ _id: STATE_ID }, { $setOnInsert: { runUntil: 0 } }, { upsert: true });
  const res = await states(db).updateOne(
    { _id: STATE_ID, $or: [{ runUntil: { $lt: now } }, { runUntil: { $exists: false } }] },
    { $set: { runUntil: now + LEASE_MS } },
  );
  return res.modifiedCount === 1;
}

export async function drainMailQueue(db: Db, deps: DrainDeps): Promise<{ sent: number; failed: number; busy?: true }> {
  const started = Date.now();
  if (!(await takeRun(db, started))) return { sent: 0, failed: 0, busy: true };

  let sent = 0;
  let failed = 0;

  const finish = (doc: QueueDoc, state: "sent" | "failed" | "skipped") => {
    const now = Date.now();
    return rows(db).updateOne(
      { _id: doc._id },
      {
        $set: {
          state,
          ...(state === "sent" ? { sentAt: now } : {}),
          expiresAtDate: new Date(now + (doc.rank === BULK ? 30 : 2) * DAY),
        },
        $unset: { sealed: "", leaseUntil: "", nextAt: "" },
      },
    );
  };
  const fail = async (doc: QueueDoc, reason: string) => {
    failed += 1;
    await finish(doc, "failed");
    await recordMailFailure(async () => db, { to: doc.to ?? "", subject: doc.subject ?? "" }, new Error(reason), deps.onFailure);
  };
  const putBack = (doc: QueueDoc, nextAt: number, attempts = doc.attempts ?? 0) =>
    rows(db).updateOne({ _id: doc._id }, { $set: { state: "waiting", nextAt, attempts }, $unset: { leaseUntil: "" } });

  try {
    for (const doc of await rows(db).find({ state: "sending", leaseUntil: { $lt: started } }).toArray()) {
      if (doc.rank === URGENT) await putBack(doc, started);
      else await fail(doc, "Interrupted while sending. It may have been delivered, so it was not sent again.");
    }

    const [state, limit, already] = await Promise.all([
      states(db).findOne({ _id: STATE_ID }),
      dailyLimit(db),
      sentInLastDay(db, started),
    ]);
    const paused = (state?.pausedUntil ?? 0) > started;

    for (let i = 0; i < PER_RUN && Date.now() - started < RUN_MS; i += 1) {
      const now = Date.now();
      const top = paused ? URGENT : highestRank(already + sent, limit);
      const doc = await rows(db).findOneAndUpdate(
        { state: "waiting", rank: { $lte: top }, nextAt: { $lte: now } },
        { $set: { state: "sending", leaseUntil: now + LEASE_MS } },
        { sort: { rank: 1, nextAt: 1 }, returnDocument: "after" },
      );
      if (!doc) break;
      if (now > (doc.deadlineAt ?? Infinity)) {
        await fail(doc, "Waited too long for the mail provider and is out of date, so it was not sent.");
        continue;
      }

      let asked = false;
      try {
        const message = await messageFor(db, doc, deps.bulk);
        if (message === "unreadable") {
          await fail(doc, "The queued copy can no longer be read, usually because SESSION_SECRET changed.");
          continue;
        }
        if (message === null) {
          await finish(doc, "skipped");
          continue;
        }
        if (sent > 0) await new Promise((resolve) => setTimeout(resolve, deps.spacingMs ?? SPACING_MS));
        asked = true;
        await deps.transport.send(message);
      } catch (err) {
        const verdict = asked ? judge(err) : "retry";
        if (verdict === "limited" || verdict === "blocked") {
          const until = await pause(db, err, Date.now());
          await putBack(doc, doc.rank === URGENT ? Date.now() + MINUTE : until);
          break;
        }
        const attempts = (doc.attempts ?? 0) + 1;
        const again = verdict === "retry" || (verdict === "unknown" && doc.rank === URGENT);
        if (again && attempts < MAX_ATTEMPTS) await putBack(doc, Date.now() + MINUTE * 2 ** (attempts - 1), attempts);
        else if (verdict === "unknown") await fail(doc, `${reasonOf(err)}. It may have been delivered, so it was not sent again.`);
        else await fail(doc, reasonOf(err));
        continue;
      }
      await finish(doc, "sent");
      sent += 1;
    }

    if (sent > 0 && !paused) {
      await states(db).updateOne(
        { _id: STATE_ID, pausedUntil: { $lte: started } },
        { $set: { strikes: 0 }, $unset: { pausedUntil: "", pauseReason: "", limited: "" } },
      );
    }
    await deps.bulk?.sync(db);
  } finally {
    await states(db).updateOne({ _id: STATE_ID }, { $set: { runUntil: 0 } });
  }
  return { sent, failed };
}

async function messageFor(
  db: Db,
  doc: QueueDoc,
  bulk: BulkSource | undefined,
): Promise<MailMessage | null | "unreadable"> {
  if (doc.batchId !== undefined) {
    if (!bulk) return null;
    return bulk.render(db, { batchId: doc.batchId, refId: doc.refId ?? "", origin: doc.origin ?? "" });
  }
  const plain = openSecret(doc.sealed ?? "");
  // Signed before it was queued.
  return plain === null ? "unreadable" : { ...(JSON.parse(plain) as MailMessage), signature: false };
}

/* ─────────────────────────────── the routes ─────────────────────────────── */

export async function readMailQueue(db: Db): Promise<MailQueueView> {
  const now = Date.now();
  const waiting = (rank: Rank) => rows(db).countDocuments({ state: { $in: ["waiting", "sending"] }, rank });
  const [urgent, normal, newsletter, sent, limit, state] = await Promise.all([
    waiting(URGENT),
    waiting(NORMAL),
    waiting(BULK),
    sentInLastDay(db, now),
    dailyLimit(db),
    states(db).findOne({ _id: STATE_ID }),
  ]);
  const paused = (state?.pausedUntil ?? 0) > now;
  return {
    waiting: urgent + normal,
    waitingNewsletters: newsletter,
    sentLastDay: sent,
    dailyLimit: limit,
    newsletterLimit: Math.floor(limit * BULK_SHARE),
    pausedUntil: paused ? (state?.pausedUntil ?? 0) : 0,
    pauseReason: paused ? (state?.pauseReason ?? "") : "",
  };
}

export function mailQueueRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.get("/admin/mail/queue", requireAdmin(), async (c) => c.json({ queue: await readMailQueue(await currentDb(c)) }));
  return routes;
}

/** Called every minute by the Worker's cron. Its authority is the CRON_SECRET bearer; it reads no cookie. */
export function mailQueueCronRoutes(deps: DrainDeps): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.get("/cron/mail-queue", async (c) => {
    const secret = process.env.CRON_SECRET ?? "";
    const given = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/iu, "");
    if (secret === "" || given !== secret) throw new UnauthenticatedError("cron secret");
    return c.json(await drainMailQueue(await currentDb(c), deps));
  });
  return routes;
}
