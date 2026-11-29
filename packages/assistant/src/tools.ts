import type { Context } from "hono";
import { tool } from "ai";
import { z } from "zod";
import type { Db } from "@avhomes/db";
import { BadRequestError, type AppEnv } from "@avhomes/core";
import type { AssistantAgentId, AssistantRoute, AuthUser } from "@avhomes/contracts";
import { createPendingAction, view as actionView } from "./actions";
import { dispatchRoute, type DispatchToApp } from "./broker";
import { prepareListing } from "./listing";
import { assertRouteAllowed, fillRoutePath, findRoute, redactAssistantValue, validateRouteInput } from "./policy";
import { loadSkill } from "./skills";
import { actionProposalSurface } from "./surfaces";

export interface ToolContext {
  db: Db;
  user: AuthUser;
  sessionId: string;
  threadId: string;
  agentId: AssistantAgentId;
  routes: readonly AssistantRoute[];
  dispatchToApp: DispatchToApp;
}

const routeInput = {
  routeId: z.string().min(1).max(100),
  params: z.record(z.string(), z.string().max(300)).optional(),
  query: z.record(z.string(), z.union([z.string().max(2000), z.number(), z.boolean()])).optional(),
};

function boundedReadData(data: unknown): unknown {
  const safe = redactAssistantValue(data);
  const encoded = JSON.stringify(safe);
  if (encoded.length <= 24_000) return safe;
  return { truncated: true, preview: encoded.slice(0, 24_000) };
}

export function createTools(c: Context<AppEnv>, context: ToolContext) {
  return {
    api_catalog: tool({
      description: "Find fixed platform API route IDs available to the signed-in user.",
      inputSchema: z.object({
        query: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
      execute: async ({ query, limit }) => {
        const q = query?.trim().toLowerCase() ?? "";
        const routes = context.routes.filter((route) =>
          q === "" || `${route.method} ${route.path} ${route.description}`.toLowerCase().includes(q),
        );
        return { routes: routes.slice(0, limit ?? 40) };
      },
    }),

    platform_read: tool({
      description: "Read a platform endpoint using a route ID returned by api_catalog.",
      inputSchema: z.object(routeInput),
      execute: async ({ routeId, params, query }) => {
        const route = findRoute(context.routes, routeId);
        assertRouteAllowed(route, context.user);
        if (route.risk !== "read") throw new BadRequestError("use platform_write for mutations");
        const result = await dispatchRoute(c, route, { params, query }, context.dispatchToApp);
        return { ...result, data: boundedReadData(result.data) };
      },
    }),

    platform_write: tool({
      description: "Propose a platform mutation for explicit user confirmation. This tool never executes the write.",
      inputSchema: z.object({
        ...routeInput,
        body: z.unknown().optional(),
      }),
      execute: async ({ routeId, params, query, body }) => {
        const route = findRoute(context.routes, routeId);
        assertRouteAllowed(route, context.user);
        if (route.risk !== "write") throw new BadRequestError("use platform_read for reads");
        const checked = validateRouteInput(route, { params, query, body });
        const path = fillRoutePath(route.path, checked.params ?? {});
        const action = await createPendingAction(context.db, {
          userId: context.user.id,
          sessionId: context.sessionId,
          threadId: context.threadId,
          agentId: context.agentId,
          toolId: "platform_write",
          routeId: route.id,
          steps: [{ method: route.method, path, query: checked.query, json: checked.body }],
        });
        return { action: actionView(action), a2uiMessages: actionProposalSurface(action) };
      },
    }),

    load_skill: tool({
      description: "Load the full instructions for one or more AV Homes workflow skills.",
      inputSchema: z.object({ names: z.array(z.string().min(1).max(80)).min(1).max(4) }),
      execute: async ({ names }) =>
        names.map((name) => {
          const skill = loadSkill(name);
          return { id: skill.id, label: skill.label, instructions: skill.instructions };
        }),
    }),

    prepare_listing: tool({
      description: "Open an A2UI listing form with multi-image upload for creating or editing a listing.",
      inputSchema: z.object({
        listingId: z.string().max(100).optional(),
        title: z.string().max(300).optional(),
        description: z.string().max(20_000).optional(),
        city: z.string().max(200).optional(),
        address: z.string().max(500).optional(),
        priceMajor: z.string().max(40).optional(),
        type: z.string().max(80).optional(),
      }),
      execute: async (input) => prepareListing(c, context.routes, context.dispatchToApp, input),
    }),
  };
}
