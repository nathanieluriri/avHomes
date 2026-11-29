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
        error: { bsonType: "string", maxLength: 4000 },
        expiresAt: { bsonType: "number" },
        expiresAtDate: { bsonType: "date" },
        createdAt: { bsonType: "number" },
        updatedAt: { bsonType: "number" },
      },
      additionalProperties: false,
    },
  };
}

export const migration0031: Migration = {
  tag: "0031_assistant",
  why: `Adds user-scoped assistant threads, streamed messages, and single-use action
proposals. The assistant never writes domain records directly: it dispatches
through the existing API, so these collections hold conversation state and
confirmation metadata only.`,

  async up(db: Db): Promise<void> {
    await ensureCollection(db, COLLECTIONS.assistantThreads, threadsValidator());
    await ensureCollection(db, COLLECTIONS.assistantMessages, messagesValidator());
    await ensureCollection(db, COLLECTIONS.assistantActions, actionsValidator());

    await ensureIndex(
      db,
      COLLECTIONS.assistantThreads,
      { userId: 1, updatedAt: -1 },
      { name: "assistant_threads_recent" },
    );
    await ensureIndex(
      db,
      COLLECTIONS.assistantMessages,
      { threadId: 1, createdAt: 1 },
      { name: "assistant_messages_thread" },
    );
    await ensureIndex(
      db,
      COLLECTIONS.assistantActions,
      { userId: 1, status: 1, createdAt: -1 },
      { name: "assistant_actions_user" },
    );
    await ensureIndex(
      db,
      COLLECTIONS.assistantActions,
      { threadId: 1, createdAt: -1 },
      { name: "assistant_actions_thread" },
    );
    await ensureIndex(
      db,
      COLLECTIONS.assistantActions,
      { idempotencyKey: 1 },
      { name: "assistant_actions_idempotency", unique: true },
    );
    await ensureIndex(
      db,
      COLLECTIONS.assistantActions,
      { expiresAtDate: 1 },
      { name: "assistant_actions_expiry", expireAfterSeconds: 0 },
    );
  },
};
