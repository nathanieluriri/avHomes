import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import { z } from "zod";
import { FEEDBACK_MAX, QUESTIONS_PER_CHAT, QUESTION_MAX, QUOTE_MAX, SCREEN_MAX, isConsoleRole, isScopedRole, type AssistantEvent, type Role, type SignatureBlock } from "@avhomes/contracts";
import { NotFoundError, currentDb, currentUser, pathParam, readJson, requestOrigin, str, type AppEnv } from "@avhomes/core";
import { limit, requireAuth, sessionCookieName } from "@avhomes/identity";
import { readMarketingSettings } from "@avhomes/marketing";
import { answer } from "./answer";
import { lessonsFor } from "./lessons";
import { askedPeriod } from "./period";
import { addUsage, deleteChat, findChat, listChats, listMessages, markRefused, rateMessage, readUsage, recentFeedback, saveMessage, startChat } from "./repo";
import { ReadError, type Read } from "./scope";

const TITLE_MAX = 60;
const RESERVED_NEURONS = 100;
const BASE = "/assistant";

const AskBody = z
  .object({
    chatId: str().max(100).nullish(),
    question: str().trim().min(1).max(QUESTION_MAX),
    quote: str().trim().max(QUOTE_MAX).nullish(),
    page: z.object({ path: str().max(200).optional(), screen: str().max(120).optional(), text: str().max(SCREEN_MAX).optional() }).strict().default({}),
  })
  .strict();

export interface AssistantRouteDeps {
  /** The whole app, so a read goes through the same checks a screen's own request does. */
  dispatchToApp: (request: Request) => Promise<Response>;
}

/** Marketers get him only once the owner turns him on for them. */
const isOn = async (c: Context<AppEnv>) =>
  Boolean(c.get("ai")) && (isConsoleRole(currentUser(c).role) || (await readMarketingSettings(await currentDb(c))).loopyForMarketers);

const usageFor = async (c: Context<AppEnv>, now: number) => {
  const { id: userId, role } = currentUser(c);
  return readUsage(await currentDb(c), { userId, role, now, enabled: await isOn(c) });
};

const isTeam = (role: Role) => isConsoleRole(role) && !isScopedRole(role);

/** GET only, with the person's own session, so Loopy can never see or do more than they can. */
const readerFor = (c: Context<AppEnv>, deps: AssistantRouteDeps): Read => {
  const cookie = `${sessionCookieName()}=${getCookie(c, sessionCookieName()) ?? ""}`;
  const origin = requestOrigin(c.req);
  return async <T>(path: string, query: Record<string, string | number | undefined> = {}) => {
    const url = new URL(`/api${path}`, origin);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
    const res = await deps.dispatchToApp(new Request(url, { headers: { cookie } }));
    if (!res.ok) throw new ReadError(res.status);
    return (await res.json()) as T;
  };
};

/** Loopy. Open to everyone signed in: every read asks what this person may see. */
export function assistantRoutes(deps: AssistantRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const auth = requireAuth();
  app.use(`${BASE}/*`, async (c, next) => {
    await next();
    c.res.headers.set("cache-control", "no-store, private, no-transform");
  });

  const ownChat = async (c: Context<AppEnv>, id: string) => {
    const chat = await findChat(await currentDb(c), currentUser(c).id, id);
    if (!chat) throw new NotFoundError(`chat ${id}`);
    return chat;
  };

  app.get(`${BASE}/usage`, auth, async (c) => c.json({ usage: await usageFor(c, Date.now()), role: currentUser(c).role }));

  app.get(`${BASE}/chats`, auth, async (c) => c.json({ chats: await listChats(await currentDb(c), currentUser(c).id) }));

  app.get(`${BASE}/chats/:id`, auth, async (c) => {
    const chat = await ownChat(c, pathParam(c, "id"));
    return c.json({ chat, messages: await listMessages(await currentDb(c), currentUser(c).id, chat.id) });
  });

  app.delete(`${BASE}/chats/:id`, auth, async (c) => {
    const id = pathParam(c, "id");
    if (!(await deleteChat(await currentDb(c), currentUser(c).id, id))) throw new NotFoundError(`chat ${id}`);
    return c.json({ ok: true });
  });

  app.put(`${BASE}/messages/:id/rating`, auth, async (c) => {
    const id = pathParam(c, "id");
    const { rating, reason } = await readJson(c, z.object({ rating: z.enum(["up", "down"]).nullable(), reason: str().trim().max(FEEDBACK_MAX).optional() }).strict());
    const saved = await rateMessage(await currentDb(c), { userId: currentUser(c).id, team: isTeam(currentUser(c).role), id, rating, reason: reason === undefined ? undefined : reason || null, now: Date.now() });
    if (!saved) throw new NotFoundError(`answer ${id}`);
    return c.json({ ok: true });
  });

  app.post(`${BASE}/ask`, auth, async (c) => {
    const body = await readJson(c, AskBody);
    const db = await currentDb(c);
    const user = currentUser(c);
    const now = Date.now();
    const ai = c.get("ai");
    if (!ai || !(await isOn(c))) return c.json({ error: "assistant_off" }, 503);
    await limit(db, `assistant:${user.id}`, 10, 60_000);

    const before = await usageFor(c, now);
    if (before.spent) return c.json({ error: "assistant_limit", usage: before }, 409);
    const known = body.chatId ? await ownChat(c, body.chatId) : null;
    const history = known ? await listMessages(db, user.id, known.id) : [];
    if (history.filter((m) => m.role === "user").length >= QUESTIONS_PER_CHAT) return c.json({ error: "chat_full" }, 409);

    const title = body.question.length > TITLE_MAX ? `${body.question.slice(0, TITLE_MAX - 3).trimEnd()}...` : body.question;
    const chat = known ?? (await startChat(db, user.id, title, now));
    const question = await saveMessage(db, user.id, chat.id, { role: "user", text: body.question, quote: body.quote || null, blocks: [], checked: true, createdAt: now });
    /* Counted before the work, so asking twice at once cannot slip past the limit. The real cost replaces it below. */
    await addUsage(db, { userId: user.id, now, neurons: RESERVED_NEURONS, questions: 1 });
    const path = body.page.path ?? "";
    const inApp = !isConsoleRole(user.role) || /^\/m(\/|$)/.test(path);
    const read = readerFor(c, deps);

    let send: (event: AssistantEvent) => void = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        send = (event) => {
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            send = () => {};
          }
        };
        const work = (async () => {
          let neurons = 0;
          send({ type: "start", chat, question });
          send({ type: "status", text: "Thinking" });
          let settled = false;
          const settle = async () => {
            if (settled) return;
            settled = true;
            await addUsage(db, { userId: user.id, now, neurons: neurons - RESERVED_NEURONS, questions: 0 });
          };
          try {
            const found = await answer({
              ai,
              scope: { now, user, app: inApp, path, asked: askedPeriod(body.question, now), read, drafts: history.flatMap((m) => m.blocks).filter((b): b is SignatureBlock => b.kind === "signature") },
              page: body.page,
              history,
              chatId: chat.id,
              question,
              lessons: lessonsFor(question.text, await recentFeedback(db, user.id, isTeam(user.role))),
              onStatus: (text) => send({ type: "status", text }),
              onNeurons: (n) => void (neurons += n),
            });
            await settle();
            const message = await saveMessage(db, user.id, chat.id, { role: "assistant", quote: null, createdAt: Date.now(), ...found });
            send({ type: "answer", message, usage: await usageFor(c, now) });
          } catch (cause) {
            const said = cause instanceof Error ? cause.message : "";
            console.error("[assistant] no answer", cause instanceof Error ? cause.name : "unknown", said.slice(0, 200));
            await settle().catch(() => {});
            const refused = /neuron|allocation|4006/i.test(said);
            if (refused) await markRefused(db, user.id, now).catch(() => {});
            send({
              type: "error",
              message: refused ? "Today's free AI allowance is used up. It starts again at 1 am." : "I could not finish that answer. Please try again.",
              usage: await usageFor(c, now).catch(() => undefined),
            });
          }
          try {
            controller.close();
          } catch {
            /* the reader left first */
          }
        })();
        /* Someone who leaves mid-answer still finds it under Recents. */
        c.get("waitUntil")?.(work);
      },
      cancel() {
        send = () => {};
      },
    });
    return c.body(stream, 200, { "content-type": "application/x-ndjson; charset=utf-8", "x-accel-buffering": "no" });
  });

  return app;
}
