import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import { newId } from "@avhomes/core";
import { isAdminRole, type AssistantBlock, type AssistantChat, type AssistantMessage, type AssistantUsage, type Role } from "@avhomes/contracts";
import { DAY_MS } from "./period";

/** Workers AI gives 10,000 free neurons a day. This keeps well inside it. */
const DEFAULT_DAILY_NEURONS = 2_000;
const CHATS_LISTED = 50;
/** What a question costs until enough have been asked to know. */
const USUAL_COST = 100;
const ENOUGH_QUESTIONS = 5;
/** Enough for one good question a few times a day, however many marketers there are. */
const MARKETER_SHARE = 0.15;

interface UsageDoc {
  _id: string;
  day: string;
  userId: string;
  neurons: number;
  questions: number;
  refused?: boolean;
}

interface ThreadDoc {
  _id: string;
  userId: string;
  agentId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  activeAt: number | null;
  archivedAt: number | null;
}

interface MessageDoc {
  _id: string;
  threadId: string;
  userId: string;
  role: "user" | "assistant";
  parts: Record<string, unknown>[];
  metadata?: Record<string, unknown>;
  createdAt: number;
}

interface FeedbackDoc {
  _id: string;
  threadId: string;
  userId: string;
  /** Left by AV Homes staff, whose reasons are shared with each other. */
  team: boolean;
  rating: "up" | "down";
  reason: string | null;
  question: string;
  answer: string;
  createdAt: number;
  updatedAt: number;
}

const usage = (db: Db) => collection<UsageDoc>(db, COLLECTIONS.assistantUsage);
const threads = (db: Db) => collection<ThreadDoc>(db, COLLECTIONS.assistantThreads);
const messages = (db: Db) => collection<MessageDoc>(db, COLLECTIONS.assistantMessages);
const feedback = (db: Db) => collection<FeedbackDoc>(db, COLLECTIONS.assistantFeedback);

/** Workers AI counts its day in UTC, so this does too. */
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

const wholeAllowance = (): number => {
  const set = Number(process.env.ASSISTANT_DAILY_NEURONS);
  return set > 0 ? set : DEFAULT_DAILY_NEURONS;
};

/** Nobody but the owner and developers can use the whole day's allowance alone. */
const ownAllowance = (role: Role): number => wholeAllowance() * (isAdminRole(role) ? 1 : role === "marketer" ? MARKETER_SHARE : 0.5);

export async function readUsage(db: Db, a: { userId: string; role: Role; now: number; enabled: boolean }): Promise<AssistantUsage> {
  const today = utcDay(a.now);
  const rows = await usage(db).find({ day: { $gt: utcDay(a.now - 7 * DAY_MS) } }).toArray();
  const todays = rows.filter((r) => r.day === today);
  const sum = (list: UsageDoc[], key: "neurons" | "questions") => list.reduce((total, r) => total + r[key], 0);
  const everyone = sum(todays, "neurons");
  const you = sum(todays.filter((r) => r.userId === a.userId), "neurons");
  const refused = todays.some((r) => r.refused === true);
  const [mine, all] = [ownAllowance(a.role), wholeAllowance()];
  const spent = refused || you >= mine || everyone >= all;
  const share = (used: number, of: number) => (used >= of ? 100 : Math.max(0, Math.min(99, Math.ceil((used / of) * 100))));
  const asked = sum(rows, "questions");
  const each = asked >= ENOUGH_QUESTIONS ? Math.max(1, sum(rows, "neurons") / asked) : USUAL_COST;
  return {
    enabled: a.enabled,
    you: share(you, mine),
    everyone: refused ? 100 : share(everyone, all),
    spent,
    questionsLeft: spent ? 0 : Math.max(1, Math.floor(Math.min(mine - you, all - everyone) / each)),
    resetsAt: (Math.floor(a.now / DAY_MS) + 1) * DAY_MS,
  };
}

const usageId = (userId: string, now: number) => `${utcDay(now)}:${userId}`;

export async function addUsage(db: Db, a: { userId: string; now: number; neurons: number; questions: number }): Promise<void> {
  await usage(db).updateOne(
    { _id: usageId(a.userId, a.now) },
    { $inc: { neurons: a.neurons, questions: a.questions }, $setOnInsert: { day: utcDay(a.now), userId: a.userId } },
    { upsert: true },
  );
}

/** The AI service said the day's free allowance is gone, whatever our own count says. */
export async function markRefused(db: Db, userId: string, now: number): Promise<void> {
  await usage(db).updateOne({ _id: usageId(userId, now) }, { $set: { refused: true } });
}

const toChat = (doc: ThreadDoc): AssistantChat => ({ id: doc._id, title: doc.title, updatedAt: doc.updatedAt });

/** Answers from the assistant before Loopy kept other kinds of part, so only their words come across. */
const toMessage = (doc: MessageDoc, reason: string | null): AssistantMessage => {
  const text = doc.parts.flatMap((p) => (p.type === "text" && typeof p.text === "string" ? [p.text] : [])).join("\n").trim();
  const quote = doc.parts.find((p) => p.type === "quote")?.text;
  const { checked, rating } = doc.metadata ?? {};
  return {
    id: doc._id,
    role: doc.role,
    text: text || (doc.role === "assistant" ? "This older answer can no longer be shown." : ""),
    quote: typeof quote === "string" ? quote : null,
    blocks: doc.parts.flatMap((p) => (p.type === "block" ? [p.block as AssistantBlock] : [])),
    checked: doc.role === "user" || checked === true,
    rating: rating === "up" || rating === "down" ? rating : null,
    feedback: reason,
    createdAt: doc.createdAt,
  };
};

export async function listChats(db: Db, userId: string): Promise<AssistantChat[]> {
  const docs = await threads(db).find({ userId, archivedAt: null }).sort({ updatedAt: -1 }).limit(CHATS_LISTED).toArray();
  return docs.map(toChat);
}

export async function findChat(db: Db, userId: string, id: string): Promise<AssistantChat | null> {
  const doc = await threads(db).findOne({ _id: id, userId, archivedAt: null });
  return doc ? toChat(doc) : null;
}

export async function startChat(db: Db, userId: string, title: string, now: number): Promise<AssistantChat> {
  const doc: ThreadDoc = { _id: newId("ath"), userId, agentId: "general", title, createdAt: now, updatedAt: now, activeAt: null, archivedAt: null };
  await threads(db).insertOne(doc);
  return toChat(doc);
}

export async function deleteChat(db: Db, userId: string, id: string): Promise<boolean> {
  const { deletedCount } = await threads(db).deleteOne({ _id: id, userId });
  if (deletedCount === 0) return false;
  await Promise.all([messages(db).deleteMany({ threadId: id, userId }), feedback(db).deleteMany({ threadId: id, userId })]);
  return true;
}

export async function listMessages(db: Db, userId: string, chatId: string): Promise<AssistantMessage[]> {
  const [docs, notes] = await Promise.all([
    messages(db).find({ threadId: chatId, userId }).sort({ createdAt: 1, role: -1 }).toArray(),
    feedback(db).find({ threadId: chatId, userId }).toArray(),
  ]);
  const reasons = new Map(notes.map((n) => [n._id, n.reason]));
  return docs.map((doc) => toMessage(doc, reasons.get(doc._id) ?? null));
}

export async function saveMessage(db: Db, userId: string, chatId: string, m: Omit<AssistantMessage, "id" | "rating" | "feedback">): Promise<AssistantMessage> {
  const doc: MessageDoc = {
    _id: newId("amsg"),
    threadId: chatId,
    userId,
    role: m.role,
    parts: [...(m.quote ? [{ type: "quote", text: m.quote }] : []), { type: "text", text: m.text }, ...m.blocks.map((block) => ({ type: "block", block }))],
    metadata: { checked: m.checked },
    createdAt: m.createdAt,
  };
  await messages(db).insertOne(doc);
  await threads(db).updateOne({ _id: chatId, userId }, { $set: { updatedAt: m.createdAt } });
  return { id: doc._id, rating: null, feedback: null, ...m };
}

export async function rateMessage(db: Db, a: { userId: string; team: boolean; id: string; rating: AssistantMessage["rating"]; reason?: string | null; now: number }): Promise<boolean> {
  const doc = await messages(db).findOne({ _id: a.id, userId: a.userId, role: "assistant" });
  if (!doc) return false;
  if (a.rating === null) {
    await Promise.all([messages(db).updateOne({ _id: a.id }, { $unset: { "metadata.rating": "" } }), feedback(db).deleteOne({ _id: a.id })]);
    return true;
  }
  const [question, before] = await Promise.all([
    messages(db).findOne({ threadId: doc.threadId, userId: a.userId, role: "user", createdAt: { $lte: doc.createdAt } }, { sort: { createdAt: -1 } }),
    feedback(db).findOne({ _id: a.id }),
  ]);
  /* A reason belongs to the vote it was given with, so switching from up to down starts it again. */
  const reason = a.reason !== undefined ? a.reason : before?.rating === a.rating ? before.reason : null;
  await messages(db).updateOne({ _id: a.id }, { $set: { "metadata.rating": a.rating } });
  await feedback(db).updateOne(
    { _id: a.id },
    {
      $set: { rating: a.rating, reason, updatedAt: a.now },
      $setOnInsert: { threadId: doc.threadId, userId: a.userId, team: a.team, question: question ? toMessage(question, null).text : "", answer: toMessage(doc, null).text, createdAt: a.now },
    },
    { upsert: true },
  );
  return true;
}

export interface Lesson {
  rating: "up" | "down";
  reason: string | null;
  mine: boolean;
  question: string;
  answer: string;
}

/** The latest feedback. Other people's questions and answers stay with them: staff share only their reasons, and only with staff. */
export async function recentFeedback(db: Db, userId: string, team: boolean): Promise<Lesson[]> {
  const docs = await feedback(db).find(team ? { $or: [{ team: true, reason: { $ne: null } }, { userId }] } : { userId }).sort({ updatedAt: -1 }).limit(60).toArray();
  return docs.map((d) => {
    const mine = d.userId === userId;
    return { rating: d.rating, reason: d.reason, mine, question: mine ? d.question : "", answer: mine ? d.answer : "" };
  });
}
