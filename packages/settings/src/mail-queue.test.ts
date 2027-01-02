/*
 * Email the provider cannot take yet waits instead of being lost. Needs MONGODB_URI.
 */
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { MongoClient, type Db } from "mongodb";
import { UpstreamError, type MailMessage, type Mailer } from "@avhomes/core";
import {
  bulkCounts,
  drainMailQueue,
  enqueueBulk,
  queueingMailer,
  readMailQueue,
  type BulkSource,
} from "./mail-queue";

const uri = process.env.MONGODB_URI;
process.env.SESSION_SECRET ??= "test-only-secret-that-is-long-enough-123";

const limited = (retryAfterMs?: number) => new UpstreamError("hostinger", "429 ERR_RATE_LIMITED", { status: 429, retryAfterMs });
const mail = (extra: Partial<MailMessage> = {}): MailMessage => ({ to: "a@example.com", subject: "Hello", text: "Code 123456", ...extra });

let client: MongoClient;
let db: Db;

function provider() {
  const box = { sent: [] as MailMessage[], fail: null as unknown, mailer: null as unknown as Mailer };
  box.mailer = {
    assertConfigured: () => {},
    send: async (message) => {
      if (box.fail) throw box.fail;
      box.sent.push(message);
    },
  };
  return box;
}

const bulk: BulkSource = {
  render: async (_db, ref) => (ref.refId === "gone" ? null : mail({ to: `${ref.refId}@example.com` })),
  sync: async () => {},
};
const people = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, email: `p${i}@example.com` }));
const queue = () => db.collection<{ _id: string; [key: string]: unknown }>("mail_queue");
const settings = () => db.collection<{ _id: string; [key: string]: unknown }>("settings");
const dueNow = async () => {
  await queue().updateMany({ state: "waiting" }, { $set: { nextAt: 0 } });
  await settings().updateOne({ _id: "mail-queue" }, { $set: { pausedUntil: 1 } });
};
const limitTo = (dailyLimit: number) => settings().updateOne({ _id: "mail" }, { $set: { dailyLimit } }, { upsert: true });

describe("mail queue", { skip: uri ? false : "set MONGODB_URI to run" }, () => {
  before(async () => {
    client = await MongoClient.connect(uri!);
  });
  after(async () => {
    await client?.close();
  });
  beforeEach(() => {
    db = client.db(`avhomes_test_mq_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  });
  afterEach(async () => {
    await db.dropDatabase();
  });

  test("a burst stops asking after the first refusal, and waits minutes rather than an hour", async () => {
    let asked = 0;
    const inner: Mailer = {
      assertConfigured: () => {},
      send: async () => {
        asked += 1;
        if (asked > 10) throw limited();
      },
    };
    const app = queueingMailer(inner, async () => db);
    const at = Date.now();
    for (const { email } of people(90)) await app.send(mail({ to: email }));

    assert.equal(asked, 11);
    assert.equal(await queue().countDocuments({ state: "waiting" }), 80);
    const { pausedUntil } = await readMailQueue(db);
    assert.ok(pausedUntil > at && pausedUntil <= Date.now() + 5 * 60_000);
  });

  test("a rate limited email waits for Retry-After, then goes out once, and is never stored in the clear", async () => {
    const p = provider();
    const app = queueingMailer(p.mailer, async () => db);
    p.fail = limited(90_000);
    const at = Date.now();
    await app.send(mail());

    const row = await queue().findOne({ state: "waiting" });
    assert.ok(Number(row?.nextAt) >= at + 90_000);
    assert.ok(!JSON.stringify(row).includes("123456"));

    p.fail = null;
    await drainMailQueue(db, { transport: p.mailer, spacingMs: 0 });
    assert.equal(p.sent.length, 0, "not before the provider said");

    await dueNow();
    await drainMailQueue(db, { transport: p.mailer, spacingMs: 0 });
    await drainMailQueue(db, { transport: p.mailer, spacingMs: 0 });
    assert.equal(p.sent.length, 1);
    assert.equal(p.sent[0]!.text, "Code 123456");
  });

  test("a refusal, an unknown outcome and a test email still fail out loud", async () => {
    const p = provider();
    const app = queueingMailer(p.mailer, async () => db);
    p.fail = new UpstreamError("hostinger", "422 bad address", { status: 422 });
    await assert.rejects(app.send(mail()));
    p.fail = new UpstreamError("hostinger", "timed out");
    await assert.rejects(app.send(mail()));
    p.fail = limited();
    await assert.rejects(app.send(mail({ neverQueue: true })));
    assert.equal(await queue().countDocuments({}), 0);
  });

  test("a spent budget holds ordinary mail and lets codes through", async () => {
    const p = provider();
    const app = queueingMailer(p.mailer, async () => db);
    await limitTo(2);
    await app.send(mail());
    await app.send(mail());
    await app.send(mail({ to: "held@example.com" }));
    await app.send(mail({ to: "code@example.com", urgent: true }));
    assert.deepEqual(p.sent.map((m) => m.to), ["a@example.com", "a@example.com", "code@example.com"]);
    assert.equal((await readMailQueue(db)).waiting, 1);

    await drainMailQueue(db, { transport: p.mailer, spacingMs: 0 });
    assert.equal(p.sent.length, 3);

    await queue().updateMany({ state: "sent" }, { $set: { sentAt: Date.now() - 25 * 60 * 60 * 1000 } });
    await drainMailQueue(db, { transport: p.mailer, spacingMs: 0 });
    assert.equal(p.sent.at(-1)!.to, "held@example.com");
  });

  test("newsletters stop at 80% of the day, skip leavers, and queue each person once", async () => {
    const p = provider();
    await limitTo(10);
    const batch = { batchId: "n1", origin: "https://avhomesltd.com", subject: "News" };
    await enqueueBulk(db, batch, [{ id: "gone", email: "gone@example.com" }, ...people(20)]);
    await enqueueBulk(db, batch, people(20));
    assert.equal(await queue().countDocuments({}), 21);

    for (let i = 0; i < 4; i += 1) await drainMailQueue(db, { transport: p.mailer, bulk, spacingMs: 0 });
    assert.equal(p.sent.length, 8);
    assert.equal(new Set(p.sent.map((m) => m.to)).size, 8);
    assert.deepEqual(await bulkCounts(db, "n1"), { sent: 8, failed: 0, left: 12 });
  });

  test("a rate limit mid-newsletter pauses the run and loses nobody", async () => {
    const p = provider();
    await enqueueBulk(db, { batchId: "n1", origin: "", subject: "News" }, people(3));
    p.fail = limited(60_000);
    await drainMailQueue(db, { transport: p.mailer, bulk, spacingMs: 0 });
    assert.deepEqual(await bulkCounts(db, "n1"), { sent: 0, failed: 0, left: 3 });
    assert.ok((await readMailQueue(db)).pausedUntil > Date.now());

    p.fail = null;
    await drainMailQueue(db, { transport: p.mailer, bulk, spacingMs: 0 });
    assert.equal(p.sent.length, 0);
    await dueNow();
    await drainMailQueue(db, { transport: p.mailer, bulk, spacingMs: 0 });
    assert.equal(p.sent.length, 3);
    assert.equal((await readMailQueue(db)).pausedUntil, 0);
  });

  test("a newsletter with an unknown outcome is reported, not repeated", async () => {
    const p = provider();
    await enqueueBulk(db, { batchId: "n1", origin: "", subject: "News" }, people(2));
    await queue().updateOne({ _id: "n1:p0" }, { $set: { state: "sending", leaseUntil: 1 } });
    p.fail = new UpstreamError("hostinger", "timed out");
    await drainMailQueue(db, { transport: p.mailer, bulk, spacingMs: 0 });
    assert.deepEqual(await bulkCounts(db, "n1"), { sent: 0, failed: 2, left: 0 });
    assert.equal(await db.collection("mail_failures").countDocuments({}), 2);
  });

  test("an expired code is dropped, and two runs at once send one copy", async () => {
    const p = provider();
    const app = queueingMailer(p.mailer, async () => db);
    p.fail = limited(1_000);
    await app.send(mail({ urgent: true, expiresAt: Date.now() - 1 }));
    await app.send(mail({ to: "b@example.com" }));
    p.fail = null;
    await dueNow();
    const runs = await Promise.all([1, 2, 3].map(() => drainMailQueue(db, { transport: p.mailer, spacingMs: 0 })));
    assert.deepEqual(p.sent.map((m) => m.to), ["b@example.com"]);
    assert.equal(runs.filter((run) => run.busy).length, 2);
  });
});
