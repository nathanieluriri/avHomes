import type { Db } from "mongodb";
import { COLLECTIONS } from "../collections";
import { ensureCollection, ensureIndex, type Migration } from "../migrate";

export const migration0033: Migration = {
  tag: "0033_loopy",
  why: `Keeps what each person's questions to Loopy cost each day, so the free AI
allowance cannot run out unseen, and what people said about his answers.`,
  async up(db: Db): Promise<void> {
    await ensureCollection(db, COLLECTIONS.assistantUsage, {
      $jsonSchema: {
        bsonType: "object",
        required: ["_id", "day", "userId", "neurons", "questions"],
        properties: {
          _id: { bsonType: "string" },
          day: { bsonType: "string" },
          userId: { bsonType: "string" },
          neurons: { bsonType: "number" },
          questions: { bsonType: "number" },
          refused: { bsonType: "bool" },
        },
        additionalProperties: false,
      },
    });
    await ensureIndex(db, COLLECTIONS.assistantUsage, { day: 1 });

    await ensureCollection(db, COLLECTIONS.assistantFeedback, {
      $jsonSchema: {
        bsonType: "object",
        required: ["_id", "threadId", "userId", "team", "rating", "reason", "question", "answer", "createdAt", "updatedAt"],
        properties: {
          _id: { bsonType: "string" },
          threadId: { bsonType: "string" },
          userId: { bsonType: "string" },
          team: { bsonType: "bool" },
          rating: { enum: ["up", "down"] },
          reason: { bsonType: ["string", "null"] },
          question: { bsonType: "string" },
          answer: { bsonType: "string" },
          createdAt: { bsonType: "number" },
          updatedAt: { bsonType: "number" },
        },
        additionalProperties: false,
      },
    });
    await ensureIndex(db, COLLECTIONS.assistantFeedback, { updatedAt: -1 });
  },
};
