/*
 * A newsletter's own half of the mail queue. Needs MONGODB_URI.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { MongoClient, type Db } from "mongodb";
import { emptyDoc } from "@avhomes/contracts";
import type { MailMessage } from "@avhomes/core";
import { drainMailQueue, enqueueBulk } from "@avhomes/settings";
import { missedNewsletters, newsletterSource } from "./admin";

const uri = process.env.MONGODB_URI;
process.env.SESSION_SECRET ??= "test-only-secret-that-is-long-enough-123";

let client: MongoClient;
let db: Db;

before(async () => {
  if (!uri) return;
  client = await MongoClient.connect(uri);
  db = client.db(`avhomes_test_nq_${Date.now()}`);
});
after(async () => {
  await db?.dropDatabase();
  await client?.close();
});

test("each reader gets their own unsubscribe link, a late leaver gets nothing, and it ends as sent", { skip: !uri }, async () => {
  const ids = ["sub_a", "sub_b"];
  await db.collection<{ _id: string }>("subscribers").insertMany(
    ids.map((_id) => ({ _id, email: `${_id}@example.com`, unsubscribedAt: null }) as { _id: string }),
  );
  await db.collection<{ _id: string }>("newsletters").insertOne({
    _id: "nwsl_1", subject: "News", preheader: "", content: emptyDoc(), status: "sending",
    sentAt: Date.now(), sentCount: 0, failedCount: 0, queuedCount: 2, revision: 1,
  } as { _id: string });
  await enqueueBulk(
    db,
    { batchId: "nwsl_1", origin: "https://avhomesltd.com", subject: "News" },
    ids.map((id) => ({ id, email: `${id}@example.com` })),
  );
  await db.collection<{ _id: string }>("subscribers").updateOne({ _id: "sub_b" }, { $set: { unsubscribedAt: Date.now() } });

  const sent: MailMessage[] = [];
  const transport = { assertConfigured: () => {}, send: async (m: MailMessage) => void sent.push(m) };
  await drainMailQueue(db, { transport, bulk: newsletterSource, spacingMs: 0 });

  assert.deepEqual(sent.map((m) => m.to), ["sub_a@example.com"]);
  assert.match(sent[0]!.html ?? "", /unsubscribe\?s=sub_a/u);
  const letter = await db.collection<{ _id: string; status?: string; sentCount?: number }>("newsletters").findOne({ _id: "nwsl_1" });
  assert.equal(letter?.status, "sent");
  assert.equal(letter?.sentCount, 1);
});

test("sending a newsletter again reaches only the people it missed, and keeps the earlier count", { skip: !uri }, async () => {
  await db.collection<{ _id: string }>("subscribers").insertMany(
    ["sub_c", "sub_d", "sub_e"].map(
      (_id) => ({ _id, email: `${_id}@example.com`, unsubscribedAt: _id === "sub_e" ? Date.now() : null }) as { _id: string },
    ),
  );
  await db.collection<{ _id: string }>("newsletters").insertOne({
    _id: "nwsl_2", subject: "Happy New Year!", preheader: "", content: emptyDoc(), status: "sent",
    sentAt: Date.now(), sentCount: 100, failedCount: 3, revision: 1,
  } as { _id: string });

  const id = await missedNewsletters.find(db, "Happy New Year!");
  assert.equal(id, "nwsl_2");
  assert.equal(await missedNewsletters.find(db, "[Test] Happy New Year!"), null);
  const ctx = { origin: "https://avhomesltd.com", requestId: "r", route: "test" };
  assert.equal(await missedNewsletters.send(db, id!, ["sub_c", "sub_d", "sub_e"].map((x) => `${x}@example.com`), ctx), 2);

  const sent: string[] = [];
  const transport = { assertConfigured: () => {}, send: async (m: MailMessage) => void sent.push(m.to) };
  await drainMailQueue(db, { transport, bulk: newsletterSource, spacingMs: 0 });
  assert.deepEqual(sent.sort(), ["sub_c@example.com", "sub_d@example.com"]);
  const letter = await db
    .collection<{ _id: string; status?: string; sentCount?: number; failedCount?: number }>("newsletters")
    .findOne({ _id: "nwsl_2" });
  assert.deepEqual([letter?.status, letter?.sentCount, letter?.failedCount], ["sent", 102, 0]);
});
