import type { Context } from "hono";
import { z } from "zod";
import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import { BadRequestError, type AppEnv } from "@avhomes/core";
import { parseMajor, plainMajor, type AssistantRoute, type Property } from "@avhomes/contracts";
import { createPendingAction } from "./actions";
import { dispatchRoute, type DispatchToApp } from "./broker";
import { actionProposalSurface, listingComposerSurface, resultSurface, type ListingComposerDraft } from "./surfaces";
import type { ActionDoc, ActionStep } from "./types";

const draftSchema = z.object({
  listingId: z.string().max(100).optional(),
  baseRevision: z.number().int().positive().optional(),
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(20_000),
  city: z.string().trim().max(200),
  address: z.string().trim().max(500),
  priceMajor: z.string().trim().min(1).max(40),
  types: z.array(z.string().min(1).max(80)).min(1).max(1),
  images: z.array(z.string().min(1).max(2000)).max(40),
});

function routeFor(routes: readonly AssistantRoute[], method: string, path: string): AssistantRoute {
  const route = routes.find((item) => item.method === method && item.path === path);
  if (!route) throw new BadRequestError("listing route is not available to this user");
  return route;
}

function propertyFrom(result: { status: number; data: unknown }): Property {
  if (result.status < 200 || result.status >= 300 || !result.data || typeof result.data !== "object") {
    throw new BadRequestError("listing could not be read");
  }
  const property = (result.data as { property?: Property }).property;
  if (!property) throw new BadRequestError("listing response did not include a property");
  return property;
}

export async function prepareListing(
  c: Context<AppEnv>,
  routes: readonly AssistantRoute[],
  dispatchToApp: DispatchToApp,
  input: { listingId?: string; title?: string; description?: string; city?: string; address?: string; priceMajor?: string; type?: string },
): Promise<{ messages: Array<Record<string, unknown>>; draft: ListingComposerDraft }> {
  let property: Property | undefined;
  if (input.listingId) {
    const route = routeFor(routes, "GET", "/api/admin/properties/:id");
    property = propertyFrom(await dispatchRoute(c, route, { params: { id: input.listingId } }, dispatchToApp));
  }

  const draft: ListingComposerDraft = {
    listingId: property?.id,
    baseRevision: property?.revision,
    title: input.title ?? property?.title ?? "",
    description: input.description ?? property?.description ?? "",
    city: input.city ?? property?.city ?? "",
    address: input.address ?? property?.address ?? "",
    priceMajor: input.priceMajor ?? (property ? plainMajor(property.priceMinor, property.currency) : ""),
    type: input.type ?? property?.type ?? "Apartment",
    images: property?.images ?? [],
  };
  return { messages: listingComposerSurface(draft), draft };
}

function surfaceDraft(dataModel: Record<string, unknown> | undefined, surfaceId: string): z.infer<typeof draftSchema> {
  const surfaces = dataModel?.surfaces;
  if (!surfaces || typeof surfaces !== "object") throw new BadRequestError("listing form data is missing");
  const surface = (surfaces as Record<string, unknown>)[surfaceId];
  if (!surface || typeof surface !== "object") throw new BadRequestError("listing form surface is missing");
  const draft = (surface as { draft?: unknown }).draft;
  const parsed = draftSchema.safeParse(draft);
  if (!parsed.success) throw new BadRequestError("listing form data is invalid");
  return parsed.data;
}

async function allowedMediaUrls(db: Db, partnerId: string | null, urls: string[]): Promise<Set<string>> {
  if (urls.length === 0) return new Set();
  const filter = partnerId ? { url: { $in: urls }, partnerId } : { url: { $in: urls } };
  const rows = await collection<{ url: string }>(db, COLLECTIONS.images).find(filter, { projection: { url: 1 } }).toArray();
  return new Set(rows.map((row) => row.url));
}

export async function submitListingDraft(
  c: Context<AppEnv>,
  db: Db,
  routes: readonly AssistantRoute[],
  dispatchToApp: DispatchToApp,
  input: { surfaceId: string; dataModel?: Record<string, unknown>; threadId: string; agentId: ActionDoc["agentId"] },
): Promise<{ action: ActionDoc; messages: Array<Record<string, unknown>> }> {
  const user = c.get("user");
  const sessionId = c.get("sessionId");
  if (!user || !sessionId) throw new BadRequestError("assistant session is required");
  const draft = surfaceDraft(input.dataModel, input.surfaceId);
  const price = parseMajor(draft.priceMajor, "NGN");
  if (!price.ok) throw new BadRequestError("listing price is invalid");
  const propertyType = draft.types[0];
  if (!propertyType) throw new BadRequestError("listing type is required");

  let current: Property | undefined;
  if (draft.listingId) {
    const route = routeFor(routes, "GET", "/api/admin/properties/:id");
    current = propertyFrom(await dispatchRoute(c, route, { params: { id: draft.listingId } }, dispatchToApp));
  }

  const verified = await allowedMediaUrls(db, user.partnerId, draft.images);
  const existing = new Set(current?.images ?? []);
  const unsafe = draft.images.filter((url) => !existing.has(url) && !verified.has(url));
  if (unsafe.length > 0) throw new BadRequestError("listing images must come from the signed-in user's media library");

  const patch = {
    title: draft.title,
    description: draft.description,
    city: draft.city,
    address: draft.address,
    priceMinor: price.minor,
    type: propertyType,
    images: draft.images,
  };
  const steps: ActionStep[] = [];
  let summary = "";

  if (current) {
    const baseRevision = draft.baseRevision ?? current.revision;
    if (baseRevision !== current.revision) {
      throw new BadRequestError("listing changed while the form was open; reload it before saving");
    }
    steps.push({
      method: "PATCH",
      path: `/api/admin/properties/${encodeURIComponent(current.id)}`,
      json: { patch, baseRevision },
    });
    summary = `Update listing “${current.title}” (revision ${current.revision}).`;
  } else {
    const createRoute = routeFor(routes, "POST", "/api/admin/properties");
    const createBody = { title: draft.title, type: propertyType };
    steps.push({ method: "POST", path: createRoute.path, json: createBody });
    steps.push({
      method: "PATCH",
      path: "/api/admin/properties/:id",
      json: { patch, baseRevision: 1 },
    });
    summary = `Create a draft listing “${draft.title}” with ${draft.images.length} image${draft.images.length === 1 ? "" : "s"}.`;
  }

  const action = await createPendingAction(db, {
    userId: user.id,
    sessionId,
    threadId: input.threadId,
    agentId: input.agentId,
    toolId: "prepare_listing",
    steps,
    summary,
  });

  if (!current) {
    // The create response supplies the id. Bind it into the second step at execution time.
    action.request.steps[1] = {
      ...action.request.steps[1],
      path: "/api/admin/properties/:id",
    };
  }

  return { action, messages: [...actionProposalSurface(action), ...resultSurface("Listing ready for review", "info", { summary })] };
}
