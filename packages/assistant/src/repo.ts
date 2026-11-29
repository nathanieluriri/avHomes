import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import { newId, NotFoundError } from "@avhomes/core";
import type { AssistantAgentId, AssistantStoredMessage, AssistantThreadDetail, AssistantThreadSummary } from "@avhomes/contracts";
import type { MessageDoc, ThreadDoc } from "./types";

const ACTIVE_TURN_MS = 2 * 60 * 1000;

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

export async function readThread(db: Db, userId: string, threadId: string): Promise<AssistantThreadDetail> {
  const thread = await getThread(db, userId, threadId);
  const rows = await messages(db).find({ threadId, userId }).sort({ createdAt: 1 }).limit(500).toArray();
  return {
    ...summary(thread),
    messages: rows.map(
      (row): AssistantStoredMessage => ({
        id: row._id,
        threadId: row.threadId,
        role: row.role,
        parts: row.parts,
        metadata: row.metadata,
        createdAt: row.createdAt,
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

export async function appendMessage(
  db: Db,
  userId: string,
  threadId: string,
  role: "user" | "assistant",
  parts: Array<Record<string, unknown>>,
  metadata?: Record<string, unknown>,
  id?: string,
): Promise<MessageDoc> {
  const row: MessageDoc = {
    _id: id ?? newId("amsg"),
    threadId,
    userId,
    role,
    parts,
    metadata,
    createdAt: Date.now(),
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
  const now = Date.now();
  await messages(db).insertMany(
    rows.map((row) => ({
      _id: newId("amsg"),
      threadId,
      userId,
      role: row.role,
      parts: row.parts,
      metadata: row.metadata,
      createdAt: now,
    })),
  );
  await touchThread(db, userId, threadId);
}
