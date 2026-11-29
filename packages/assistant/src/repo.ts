import { randomUUID } from "node:crypto";
import type { MongoClient } from "mongodb";
import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import { newId, NotFoundError, PreconditionFailedError } from "@avhomes/core";
import type { AssistantAgentId, AssistantStoredMessage, AssistantThreadDetail, AssistantThreadSummary } from "@avhomes/contracts";
import { redactAssistantValue } from "./policy";
import type { MessageDoc, ThreadDoc } from "./types";

const ACTIVE_TURN_MS = 5 * 60 * 1000;
const THREAD_HISTORY_BYTES = 250_000;
const THREAD_HISTORY_SELECT_BYTES = 200_000;
const MESSAGE_BYTES = 240_000;
const METADATA_BYTES = 8_000;
const encoder = new TextEncoder();

function byteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function persistedMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  const safe = redactAssistantValue(metadata) as Record<string, unknown>;
  if (byteLength(safe) <= METADATA_BYTES) return safe;
  return { truncated: true, preview: JSON.stringify(safe).slice(0, 4000) };
}

function persistedParts(parts: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const safe = parts.map((part) => redactAssistantValue(part) as Record<string, unknown>);
  if (byteLength(safe) <= MESSAGE_BYTES) return safe;
  return [{
    type: "text",
    text: "This assistant response was too large to retain. Recent proposed actions remain available in the action list.",
  }];
}

function threads(db: Db) {
  return collection<ThreadDoc>(db, COLLECTIONS.assistantThreads);
}

function messages(db: Db) {
  return collection<MessageDoc>(db, COLLECTIONS.assistantMessages);
}

function summary(thread: ThreadDoc, now = Date.now()): AssistantThreadSummary {
  return {
    id: thread._id,
    title: thread.title,
    agentId: thread.agentId,
    updatedAt: thread.updatedAt,
    active: thread.activeAt !== null && now - thread.activeAt < ACTIVE_TURN_MS,
  };
}

export async function createThread(
  db: Db,
  userId: string,
  agentId: AssistantAgentId,
  title = "New conversation",
): Promise<ThreadDoc> {
  const now = Date.now();
  const thread: ThreadDoc = {
    _id: newId("ath"),
    userId,
    agentId,
    title: title.slice(0, 300),
    createdAt: now,
    updatedAt: now,
    activeAt: null,
    archivedAt: null,
    messageSeq: 0,
  };
  await threads(db).insertOne(thread);
  return thread;
}

export async function getThread(db: Db, userId: string, threadId: string): Promise<ThreadDoc> {
  const thread = await threads(db).findOne({ _id: threadId, userId, archivedAt: null });
  if (!thread) throw new NotFoundError("assistant thread");
  return thread;
}

export async function listThreads(db: Db, userId: string, limit = 40): Promise<AssistantThreadSummary[]> {
  const rows = await threads(db)
    .find({ userId, archivedAt: null })
    .sort({ updatedAt: -1 })
    .limit(Math.max(1, Math.min(limit, 100)))
    .toArray();
  const now = Date.now();
  return rows.map((thread) => summary(thread, now));
}

const REPAIR_LEASE_MS = 30_000;

async function acquireRepairLock(db: Db, userId: string, threadId: string): Promise<string> {
  const owner = randomUUID();
  for (let attempt = 0; attempt < 80; attempt++) {
    const now = Date.now();
    const locked = await threads(db).findOneAndUpdate(
      {
        _id: threadId,
        userId,
        $or: [
          { sequenceRepairLeaseUntil: { $exists: false } },
          { sequenceRepairLeaseUntil: { $lt: now } },
        ],
      },
      { $set: { sequenceRepairOwner: owner, sequenceRepairLeaseUntil: now + REPAIR_LEASE_MS } },
      { returnDocument: "after", projection: { sequenceRepairOwner: 1 } },
    );
    if (locked?.sequenceRepairOwner === owner) return owner;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new PreconditionFailedError("assistant_sequence_repair_busy");
}

async function releaseRepairLock(db: Db, userId: string, threadId: string, owner: string): Promise<void> {
  await threads(db).updateOne(
    { _id: threadId, userId, sequenceRepairOwner: owner },
    { $unset: { sequenceRepairOwner: "", sequenceRepairLeaseUntil: "" } },
  );
}

async function repairMessageSequences(db: Db, userId: string, threadId: string): Promise<void> {
  const owner = await acquireRepairLock(db, userId, threadId);
  const client = (db as unknown as { client: MongoClient }).client;
  try {
    await client.withSession(async (session) => {
      while (true) {
        const repaired = await session.withTransaction(async () => {
          const now = Date.now();
          const lock = await threads(db).findOne(
            { _id: threadId, userId, sequenceRepairOwner: owner, sequenceRepairLeaseUntil: { $gt: now } },
            { session, projection: { _id: 1 } },
          );
          if (!lock) throw new PreconditionFailedError("assistant_sequence_repair_lost");
          const renewed = await threads(db).updateOne(
            { _id: threadId, userId, sequenceRepairOwner: owner, sequenceRepairLeaseUntil: { $gt: now } },
            { $set: { sequenceRepairLeaseUntil: now + REPAIR_LEASE_MS } },
            { session },
          );
          if (renewed.matchedCount !== 1) throw new PreconditionFailedError("assistant_sequence_repair_lost");
          const missing = await messages(db)
            .find({ threadId, userId, sequence: { $exists: false } }, { projection: { _id: 1 }, session })
            .sort({ $natural: 1 })
            .limit(500)
            .toArray();
          if (missing.length === 0) return 0;
          const advanced = await threads(db).findOneAndUpdate(
            { _id: threadId, userId, sequenceRepairOwner: owner, sequenceRepairLeaseUntil: { $gt: Date.now() } },
            { $inc: { messageSeq: missing.length } },
            { session, returnDocument: "after", projection: { messageSeq: 1 } },
          );
          if (!advanced) throw new PreconditionFailedError("assistant_sequence_repair_lost");
          const firstSequence = advanced.messageSeq - missing.length + 1;
          await messages(db).bulkWrite(
            missing.map((row, index) => ({
              updateOne: { filter: { _id: row._id, threadId, userId, sequence: { $exists: false } }, update: { $set: { sequence: firstSequence + index } } },
            })),
            { session, ordered: false },
          );
          return missing.length;
        });
        if (repaired === 0) break;
      }
    });
  } finally {
    await releaseRepairLock(db, userId, threadId, owner);
  }
}

export async function readThread(db: Db, userId: string, threadId: string): Promise<AssistantThreadDetail> {
  const thread = await getThread(db, userId, threadId);
  await repairMessageSequences(db, userId, threadId);
  const sized = await messages(db).aggregate<{ _id: string; size: number }>([
    { $match: { threadId, userId, sequence: { $type: "number" } } },
    { $sort: { sequence: -1 } },
    { $limit: 500 },
    { $project: { _id: 1, size: { $bsonSize: "$$ROOT" } } },
  ]).toArray();
  const ids: string[] = [];
  let selectedBytes = 0;
  for (const row of sized) {
    if (selectedBytes + row.size > THREAD_HISTORY_SELECT_BYTES) continue;
    ids.push(row._id);
    selectedBytes += row.size;
  }
  const byId = new Map<string, MessageDoc>();
  for (let offset = 0; offset < ids.length; offset += 20) {
    const batch = await messages(db).find({ _id: { $in: ids.slice(offset, offset + 20) }, threadId, userId }).toArray();
    for (const row of batch) byId.set(row._id, row);
  }
  const rows: MessageDoc[] = [];
  let bytes = 0;
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) continue;
    const safeParts = row.parts.map((part) => redactAssistantValue(part) as Record<string, unknown>);
    const safeMetadata = persistedMetadata(row.metadata);
    const size = byteLength({ parts: safeParts, metadata: safeMetadata ?? null });
    if (bytes + size > THREAD_HISTORY_BYTES) continue;
    rows.push({ ...row, parts: safeParts, metadata: safeMetadata });
    bytes += size;
  }
  rows.reverse();
  return {
    ...summary(thread),
    messages: rows.map(
      (row): AssistantStoredMessage => ({
        id: row._id,
        threadId: row.threadId,
        role: row.role,
        parts: row.parts.map((part) => redactAssistantValue(part) as Record<string, unknown>),
        metadata: persistedMetadata(row.metadata),
        createdAt: row.createdAt,
        sequence: row.sequence,
      }),
    ),
  };
}

export async function claimThread(db: Db, userId: string, threadId: string): Promise<boolean> {
  const now = Date.now();
  const result = await threads(db).updateOne(
    {
      _id: threadId,
      userId,
      archivedAt: null,
      $or: [{ activeAt: null }, { activeAt: { $lt: now - ACTIVE_TURN_MS } }],
    },
    { $set: { activeAt: now, updatedAt: now } },
  );
  return result.modifiedCount === 1;
}

export async function releaseThread(db: Db, userId: string, threadId: string): Promise<void> {
  await threads(db).updateOne({ _id: threadId, userId }, { $set: { activeAt: null, updatedAt: Date.now() } });
}

export async function setThreadAgent(db: Db, userId: string, threadId: string, agentId: AssistantAgentId): Promise<void> {
  await threads(db).updateOne({ _id: threadId, userId }, { $set: { agentId, updatedAt: Date.now() } });
}

export async function touchThread(db: Db, userId: string, threadId: string, title?: string): Promise<void> {
  const set: Record<string, unknown> = { updatedAt: Date.now() };
  if (title && title.trim()) set.title = title.trim().slice(0, 300);
  await threads(db).updateOne({ _id: threadId, userId }, { $set: set });
}

export async function deleteMessagesFrom(
  db: Db,
  userId: string,
  threadId: string,
  messageId: string,
): Promise<boolean> {
  const target = await messages(db).findOne({ _id: messageId, threadId, userId });
  if (!target) return false;
  await repairMessageSequences(db, userId, threadId);
  const ordered = await messages(db).aggregate<{ _id: string }>([
    { $match: { threadId, userId, sequence: { $type: "number" } } },
    { $sort: { sequence: 1 } },
    { $project: { _id: 1 } },
  ]).toArray();
  const targetIndex = ordered.findIndex((row) => row._id === messageId);
  if (targetIndex === -1) return false;
  const suffix = ordered.slice(target.role === "assistant" ? targetIndex : targetIndex + 1).map((row) => row._id);
  for (let offset = 0; offset < suffix.length; offset += 500) {
    await messages(db).deleteMany({ _id: { $in: suffix.slice(offset, offset + 500) }, threadId, userId });
  }
  await touchThread(db, userId, threadId);
  return true;
}

export async function appendMessage(
  db: Db,
  userId: string,
  threadId: string,
  role: "user" | "assistant",
  parts: Array<Record<string, unknown>>,
  metadata?: Record<string, unknown>,
  id?: string,
): Promise<MessageDoc> {
  await repairMessageSequences(db, userId, threadId);
  const now = Date.now();
  const advanced = await threads(db).findOneAndUpdate(
    { _id: threadId, userId },
    { $inc: { messageSeq: 1 }, $set: { updatedAt: now } },
    { returnDocument: "after", projection: { messageSeq: 1 } },
  );
  if (!advanced) throw new NotFoundError("assistant thread");
  const row: MessageDoc = {
    _id: id ?? newId("amsg"),
    threadId,
    userId,
    role,
    parts: persistedParts(parts),
    ...(metadata ? { metadata: persistedMetadata(metadata) } : {}),
    createdAt: now,
    sequence: advanced.messageSeq,
  };
  try {
    await messages(db).insertOne(row);
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const existing = await messages(db).findOne({ _id: row._id, userId, threadId });
    if (existing) return existing;
    throw error;
  }
  await touchThread(db, userId, threadId);
  return row;
}

export async function appendMessages(
  db: Db,
  userId: string,
  threadId: string,
  rows: Array<{ role: "user" | "assistant"; parts: Array<Record<string, unknown>>; metadata?: Record<string, unknown> }>,
): Promise<void> {
  if (rows.length === 0) return;
  await repairMessageSequences(db, userId, threadId);
  const now = Date.now();
  const advanced = await threads(db).findOneAndUpdate(
    { _id: threadId, userId },
    { $inc: { messageSeq: rows.length }, $set: { updatedAt: now } },
    { returnDocument: "after", projection: { messageSeq: 1 } },
  );
  if (!advanced) throw new NotFoundError("assistant thread");
  const firstSequence = advanced.messageSeq - rows.length + 1;
  await messages(db).insertMany(
    rows.map((row, index) => ({
      _id: newId("amsg"),
      threadId,
      userId,
      role: row.role,
      parts: persistedParts(row.parts),
      ...(row.metadata ? { metadata: persistedMetadata(row.metadata) } : {}),
      createdAt: now,
      sequence: firstSequence + index,
    })),
  );
  await touchThread(db, userId, threadId);
}
