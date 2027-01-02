import type { Db } from "mongodb";
import { COLLECTIONS } from "../collections";
import { ensureCollection, ensureIndex, type Migration } from "../migrate";

const STR = { bsonType: "string" };
const NUM = { bsonType: ["long", "int", "double"] };

export const migration0034: Migration = {
  tag: "0034_mail_queue",
  why: `Email waits here when the provider is rate limiting or the day's budget is
spent, instead of being dropped. Every accepted send also leaves a row, and
counting those over the last 24 hours is how the daily budget is kept. A
waiting message is sealed, because it can hold a sign-in code. Finished rows
expire through \`expiresAtDate\`.`,
  async up(db: Db): Promise<void> {
    await ensureCollection(db, COLLECTIONS.mailQueue, {
      $jsonSchema: {
        bsonType: "object",
        required: ["_id", "rank", "state", "createdAt"],
        properties: {
          _id: STR,
          rank: { enum: [0, 1, 2] },
          state: { enum: ["waiting", "sending", "sent", "failed", "skipped"] },
          to: STR,
          subject: STR,
          sealed: STR,
          batchId: STR,
          refId: STR,
          origin: STR,
          attempts: NUM,
          nextAt: NUM,
          leaseUntil: NUM,
          deadlineAt: NUM,
          sentAt: NUM,
          createdAt: NUM,
          expiresAtDate: { bsonType: "date" },
        },
      },
    });
    await ensureIndex(db, COLLECTIONS.mailQueue, { state: 1, rank: 1, nextAt: 1 }, { name: "mail_queue_due" });
    await ensureIndex(db, COLLECTIONS.mailQueue, { sentAt: 1 }, { name: "mail_queue_sent", sparse: true });
    await ensureIndex(db, COLLECTIONS.mailQueue, { batchId: 1, state: 1 }, { name: "mail_queue_batch", sparse: true });
    await ensureIndex(
      db,
      COLLECTIONS.mailQueue,
      { expiresAtDate: 1 },
      { name: "mail_queue_ttl", expireAfterSeconds: 0 },
    );
  },
};
