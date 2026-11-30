import { Hono } from "hono";
import { z } from "zod";
import { ActionMessageSchema } from "@a2ui/web_core/v1_0";
import { createUIMessageStreamResponse, type UIMessage } from "ai";
import {
  BadRequestError,
  NotImplementedError,
  PreconditionFailedError,
  readJson,
  type AppEnv,
} from "@avhomes/core";
import { limit, requireAuth } from "@avhomes/identity";
import type { AssistantAgentId } from "@avhomes/contracts";
import { AGENTS, agentSummary, isAgentId } from "./agents";
import { cancelAction, confirmAction, listActions } from "./actions";
import { streamAssistantTurn } from "./chat";
import { submitListingDraft } from "./listing";
import { buildRouteCatalog, redactAssistantValue } from "./policy";
import {
  appendMessage,
  claimThread,
  createThread,
  deleteMessagesFrom,
  getThread,
  listThreads,
  readThread,
  releaseThread,
  setThreadAgent,
  touchThread,
} from "./repo";
import { SKILLS, skillCatalog } from "./skills";
import { resultSurface } from "./surfaces";
import type { DispatchToApp } from "./broker";
import type { AppRoute } from "./types";

export interface AssistantRouteDeps {
  dispatchToApp: DispatchToApp;
  appRoutes: () => readonly AppRoute[];
}

const userPartSchema = z.object({
  type: z.literal("text"),
  text: z.string().min(1).max(8000),
}).strict();

const chatSchema = z.object({
  id: z.string().min(1).max(100),
  trigger: z.enum(["submit-message", "regenerate-message"]),
  messageId: z.string().max(100).optional(),
  message: z.object({
    id: z.string().min(1).max(100),
    role: z.literal("user"),
    parts: z.array(userPartSchema).min(1).max(20),
  }).optional(),
  agentId: z.string().optional(),
}).strict();

const threadSchema = z.object({ agentId: z.string().optional() }).strict();

const a2uiActionSchema = z.object({
  message: ActionMessageSchema,
  dataModel: z.record(z.string(), z.unknown()).optional(),
  threadId: z.string().min(1).max(100),
}).strict();

function replaceSurface(surfaceId: string, messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return [{ version: "1.0", deleteSurface: { surfaceId } }, ...messages];
}

function textOf(parts: Array<Record<string, unknown>>): string {
  return parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n")
    .trim();
}

function availableAgents(role: string): AssistantAgentId[] {
  return role === "marketer" ? ["general", "marketing"] : (Object.keys(AGENTS) as AssistantAgentId[]);
}

function selectedAgent(value: string | undefined, role: string, fallback: AssistantAgentId): AssistantAgentId {
  const candidate = value ?? fallback;
  if (!isAgentId(candidate) || !availableAgents(role).includes(candidate)) {
    throw new BadRequestError("unknown assistant agent");
  }
  return candidate;
}

function storedToUi(messages: Awaited<ReturnType<typeof readThread>>["messages"]): UIMessage[] {
  const bounded: typeof messages = [];
  let bytes = 0;
  for (const message of [...messages].reverse()) {
    const size = new TextEncoder().encode(JSON.stringify(message.parts)).byteLength;
    if (bytes + size > 200_000) continue;
    bytes += size;
    bounded.unshift(message);
  }
  return bounded.map((message) => ({
    id: message.id,
    role: message.role,
    parts: message.parts,
  })) as UIMessage[];
}

export function assistantRoutes(deps: AssistantRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("/assistant/*", async (c, next) => {
    c.header("cache-control", "no-store, private");
    await next();
  });
  app.use("/assistant/*", requireAuth());

  app.get("/assistant/capabilities", async (c) => {
    const user = c.get("user");
    if (!user) throw new BadRequestError("assistant session is required");
    const routes = buildRouteCatalog(deps.appRoutes(), user);
    return c.json({
      agents: availableAgents(user.role).map(agentSummary),
      skills: skillCatalog(Object.keys(SKILLS)),
      routes,
      modelReady: Boolean(c.get("ai")),
    });
  });

  app.get("/assistant/threads", async (c) => {
    const user = c.get("user");
    if (!user) throw new BadRequestError("assistant session is required");
    return c.json({ threads: await listThreads(await c.get("dbFactory")(), user.id) });
  });

  app.post("/assistant/threads", async (c) => {
    const user = c.get("user");
    const sessionId = c.get("sessionId");
    if (!user || !sessionId) throw new BadRequestError("assistant session is required");
    const body = await readJson(c, threadSchema, 16_000);
    const agentId = selectedAgent(body.agentId, user.role, "general");
    const thread = await createThread(await c.get("dbFactory")(), user.id, agentId);
    return c.json({ thread }, 201);
  });

  app.get("/assistant/threads/:id", async (c) => {
    const user = c.get("user");
    if (!user) throw new BadRequestError("assistant session is required");
    const id = c.req.param("id");
    return c.json({ thread: await readThread(await c.get("dbFactory")(), user.id, id) });
  });

  app.post("/assistant/chat", async (c) => {
    const user = c.get("user");
    const sessionId = c.get("sessionId");
    const ai = c.get("ai");
    if (!user || !sessionId) throw new BadRequestError("assistant session is required");
    if (!ai) throw new NotImplementedError("assistant", "the Cloudflare Workers AI binding is not configured");
    const db = await c.get("dbFactory")();
    await limit(db, `assistant:user:${user.id}`, 30, 60_000);
    await limit(db, `assistant:day:${user.id}`, 200, 86_400_000);
    await limit(db, "assistant:global", 300, 60_000);
    const contentLength = Number(c.req.header("content-length") ?? "0");
    if (contentLength > 64_000) throw new BadRequestError("assistant request is too large");

    const body = await readJson(c, chatSchema, 64_000);
    if (JSON.stringify(body).length > 64_000) throw new BadRequestError("assistant request is too large");
    const thread = await getThread(db, user.id, body.id);
    const agentId = selectedAgent(body.agentId, user.role, thread.agentId);
    if (agentId !== thread.agentId) await setThreadAgent(db, user.id, thread._id, agentId);
    if (!(await claimThread(db, user.id, thread._id))) {
      throw new PreconditionFailedError("assistant_thread_busy");
    }

    try {
      let regenerateTargetFound = true;
      if (body.trigger === "regenerate-message") {
        if (!body.messageId) throw new BadRequestError("regenerate requires a messageId");
        regenerateTargetFound = await deleteMessagesFrom(db, user.id, thread._id, body.messageId);
      }
      if (body.message && (body.trigger === "submit-message" || !regenerateTargetFound)) {
        await appendMessage(db, user.id, thread._id, "user", body.message.parts, { agentId }, body.message.id);
        const text = textOf(body.message.parts);
        if (thread.title === "New conversation" && text) await touchThread(db, user.id, thread._id, text.slice(0, 80));
      }
      const detail = await readThread(db, user.id, thread._id);
      const messages = storedToUi(detail.messages);
      const routes = buildRouteCatalog(deps.appRoutes(), user);
      const stream = await streamAssistantTurn(
        c,
        {
          db,
          user,
          sessionId,
          threadId: thread._id,
          agentId,
          routes,
          dispatchToApp: deps.dispatchToApp,
        },
        messages,
        async (event) => {
          await appendMessage(
            db,
            user.id,
            thread._id,
            "assistant",
            event.responseMessage.parts.map((part) => redactAssistantValue(part) as Record<string, unknown>),
            event.responseMessage.metadata as Record<string, unknown> | undefined,
            event.responseMessage.id,
          );
          await releaseThread(db, user.id, thread._id);
        },
      );
      return createUIMessageStreamResponse({ stream });
    } catch (error) {
      await releaseThread(db, user.id, thread._id);
      throw error;
    }
  });

  app.get("/assistant/actions", async (c) => {
    const user = c.get("user");
    if (!user) throw new BadRequestError("assistant session is required");
    const threadId = c.req.query("threadId");
    return c.json({ actions: await listActions(await c.get("dbFactory")(), user.id, threadId) });
  });

  app.post("/assistant/actions/:id/confirm", async (c) => {
    const user = c.get("user");
    if (!user) throw new BadRequestError("assistant session is required");
    const result = await confirmAction(await c.get("dbFactory")(), c, c.req.param("id"), deps.dispatchToApp);
    const messages = resultSurface(
      result.action.status === "succeeded" ? "Action completed" : "Action needs attention",
      result.action.status === "succeeded" ? "success" : "error",
      { action: result.action },
    );
    return c.json({ action: result.action, a2uiMessages: messages });
  });

  app.post("/assistant/actions/:id/cancel", async (c) => {
    const user = c.get("user");
    if (!user) throw new BadRequestError("assistant session is required");
    const action = await cancelAction(await c.get("dbFactory")(), user.id, c.get("sessionId") ?? "", c.req.param("id"));
    return c.json({ action, a2uiMessages: resultSurface("Action cancelled", "info", { summary: action.summary }) });
  });

  app.post("/assistant/a2ui/action", async (c) => {
    const user = c.get("user");
    const sessionId = c.get("sessionId");
    if (!user || !sessionId) throw new BadRequestError("assistant session is required");
    const db = await c.get("dbFactory")();
    await limit(db, `assistant:action:${user.id}`, 60, 60_000);
    if (Number(c.req.header("content-length") ?? "0") > 128_000) throw new BadRequestError("assistant action is too large");
    const body = await readJson(c, a2uiActionSchema, 128_000);
    if (JSON.stringify(body).length > 128_000) throw new BadRequestError("assistant action is too large");
    const thread = await getThread(db, user.id, body.threadId);
    const routes = buildRouteCatalog(deps.appRoutes(), user);
    const action = (body.message as {
      action: {
        name: string;
        surfaceId: string;
        sourceComponentId: string;
        timestamp: string;
        context: Record<string, unknown>;
      };
    }).action;
    let messages: Array<Record<string, unknown>>;
    let text = "";

    if (action.name === "confirm_assistant_action") {
      const actionId = typeof action.context.actionId === "string" ? action.context.actionId : "";
      const result = await confirmAction(db, c, actionId, deps.dispatchToApp);
      messages = replaceSurface(
        action.surfaceId,
        resultSurface(
          result.action.status === "succeeded" ? "Action completed" : "Action needs attention",
          result.action.status === "succeeded" ? "success" : "error",
          { action: result.action },
        ),
      );
      text = result.action.status === "succeeded"
        ? "The action completed successfully."
        : result.action.outcomeUnknown
          ? "The action outcome is unknown. Check the platform before retrying."
          : "The action did not complete.";
    } else if (action.name === "cancel_assistant_action") {
      const actionId = typeof action.context.actionId === "string" ? action.context.actionId : "";
      const cancelled = await cancelAction(db, user.id, sessionId, actionId);
      messages = replaceSurface(action.surfaceId, resultSurface("Action cancelled", "info", { summary: cancelled.summary }));
      text = "The action was cancelled.";
    } else if (action.name === "submit_listing_draft") {
      const surfaceId = typeof action.context.surfaceId === "string" ? action.context.surfaceId : action.surfaceId;
      const result = await submitListingDraft(c, db, routes, deps.dispatchToApp, {
        surfaceId,
        dataModel: body.dataModel,
        threadId: thread._id,
        agentId: thread.agentId,
      });
      messages = replaceSurface(surfaceId, result.messages);
      text = result.action
        ? "Review the listing details and confirm when you are ready."
        : "The listing changed while you were editing. Review the refreshed form before saving.";
    } else {
      throw new BadRequestError("unknown A2UI action");
    }

    const message = await appendMessage(db, user.id, thread._id, "assistant", [
      { type: "text", text },
      { type: "data-a2ui", data: { messages } },
    ]);
    return c.json({
      message: { id: message._id, threadId: thread._id, role: message.role, parts: message.parts, createdAt: message.createdAt },
      a2uiMessages: messages,
    });
  });

  return app;
}
