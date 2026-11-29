import type { Db, Document } from "mongodb";
import { COLLECTIONS } from "../collections";
import { ensureCollection, ensureIndex, type Migration } from "../migrate";

const agentIds = ["general", "listings", "enquiries", "content", "analytics", "marketing"];
const actionStatuses = ["proposed", "executing", "succeeded", "failed", "cancelled", "expired"];
const methods = ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"];

function threadsValidator(): Document {
  return {
    $jsonSchema: {
      bsonType: "object",
      required: ["_id", "userId", "agentId", "title", "createdAt", "updatedAt", "activeAt", "archivedAt"],
      properties: {
        _id: { bsonType: "string" },
        userId: { bsonType: "string" },
        agentId: { enum: agentIds },
        title: { bsonType: "string", maxLength: 300 },
        createdAt: { bsonType: "number" },
        updatedAt: { bsonType: "number" },
        activeAt: { bsonType: ["number", "null"] },
        archivedAt: { bsonType: ["number", "null"] },
        messageSeq: { bsonType: "number", minimum: 0 },
        sequenceRepairOwner: { bsonType: "string" },
        sequenceRepairLeaseUntil: { bsonType: "number", minimum: 0 },
      },
      additionalProperties: false,
    },
  };
}

function messagesValidator(): Document {
  return {
    $jsonSchema: {
      bsonType: "object",
      required: ["_id", "threadId", "userId", "role", "parts", "createdAt"],
      properties: {
        _id: { bsonType: "string" },
        threadId: { bsonType: "string" },
        userId: { bsonType: "string" },
        role: { enum: ["user", "assistant"] },
        parts: { bsonType: "array", items: { bsonType: "object" } },
        metadata: { bsonType: "object" },
        createdAt: { bsonType: "number" },
        sequence: { bsonType: "number", minimum: 1 },
      },
      additionalProperties: false,
    },
  };
}

function actionsValidator(): Document {
  return {
    $jsonSchema: {
      bsonType: "object",
      required: [
        "_id",
        "userId",
        "sessionId",
        "threadId",
        "agentId",
        "toolId",
        "method",
        "path",
        "requestHash",
        "summary",
        "status",
        "idempotencyKey",
        "expiresAt",
        "expiresAtDate",
        "createdAt",
        "updatedAt",
      ],
      properties: {
        _id: { bsonType: "string" },
        userId: { bsonType: "string" },
        sessionId: { bsonType: "string" },
        threadId: { bsonType: "string" },
        agentId: { enum: agentIds },
        skillId: { bsonType: "string" },
        toolId: { bsonType: "string" },
        routeId: { bsonType: "string" },
        method: { enum: methods },
        path: { bsonType: "string", maxLength: 2000 },
        request: { bsonType: "object" },
        requestHash: { bsonType: "string" },
        summary: { bsonType: "string", maxLength: 2000 },
        status: { enum: actionStatuses },
        idempotencyKey: { bsonType: "string" },
        result: {},
        stepResults: { bsonType: "array" },
        executionOwner: { bsonType: "string" },
        executionLeaseUntil: { bsonType: "number" },
        error: { bsonType: "string", maxLength: 4000 },
        outcomeUnknown: { bsonType: "bool" },
        expiresAt: { bsonType: "number" },
        expiresAtDate: { bsonType: "date" },
        createdAt: { bsonType: "number" },
        updatedAt: { bsonType: "number" },
      },
      additionalProperties: false,
    },
  };
}

export const migration0032: Migration = {
  tag: "0032_assistant_reliability",
  why: `Expands the assistant validators for deterministic message ordering and
recoverable action execution, backfills existing threads/messages, and adds a
unique partial sequence index. The new fields stay optional at the schema level
so application instances from the previous deployment can finish in-flight
writes during the rolling upgrade; the new application always writes them.`,

  async up(db: Db): Promise<void> {
    await ensureCollection(db, COLLECTIONS.assistantThreads, threadsValidator());
    await ensureCollection(db, COLLECTIONS.assistantMessages, messagesValidator());
    await ensureCollection(db, COLLECTIONS.assistantActions, actionsValidator());

    const threads = db.collection<{ _id: string; messageSeq?: number }>(COLLECTIONS.assistantThreads);
    const messages = db.collection<{ _id: string; threadId: string; sequence?: number }>(COLLECTIONS.assistantMessages);
    const backfill = async (): Promise<void> => {
      await threads.updateMany({ messageSeq: { $exists: false } }, { $set: { messageSeq: 0 } });
      const counters = new Map<string, number>();
      for (const row of await messages.find({ sequence: { $exists: true } }, { projection: { threadId: 1, sequence: 1 } }).toArray()) {
        counters.set(row.threadId, Math.max(counters.get(row.threadId) ?? 0, row.sequence ?? 0));
      }
      const cursor = messages
        .find({ sequence: { $exists: false } }, { projection: { _id: 1, threadId: 1 } })
        .sort({ threadId: 1, createdAt: 1, _id: 1 })
        .batchSize(500);
      let batch: Array<{ updateOne: { filter: { _id: string }; update: { $set: { sequence: number } } } }> = [];
      for await (const row of cursor) {
        const sequence = (counters.get(row.threadId) ?? 0) + 1;
        counters.set(row.threadId, sequence);
        batch.push({ updateOne: { filter: { _id: row._id }, update: { $set: { sequence } } } });
        if (batch.length === 500) {
          await messages.bulkWrite(batch, { ordered: false });
          batch = [];
        }
      }
      if (batch.length > 0) await messages.bulkWrite(batch, { ordered: false });

      const threadUpdates = [...counters].map(([threadId, sequence]) => ({
        updateOne: { filter: { _id: threadId }, update: { $max: { messageSeq: sequence } } },
      }));
      for (let offset = 0; offset < threadUpdates.length; offset += 500) {
        await threads.bulkWrite(threadUpdates.slice(offset, offset + 500), { ordered: false });
      }
    };

    await backfill();
    await ensureIndex(
      db,
      COLLECTIONS.assistantMessages,
      { threadId: 1, sequence: 1 },
      { name: "assistant_messages_sequence_reliable", unique: true, partialFilterExpression: { sequence: { $type: "number" } } },
    );
    await backfill();
  },
};
