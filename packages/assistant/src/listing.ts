import type { Context } from "hono";
import { z } from "zod";
import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import { BadRequestError, zodDetail, type AppEnv } from "@avhomes/core";
import {
  parseMajor,
  plainMajor,
  type AssistantRoute,
  type Property,
} from "@avhomes/contracts";
import { CreateBody, SaveBody } from "@avhomes/listings";
import { createPendingAction } from "./actions";
import { dispatchRoute, type DispatchToApp } from "./broker";
import { actionProposalSurface, listingComposerSurface, resultSurface, type ListingComposerDraft } from "./surfaces";
import type { ActionDoc, ActionStep } from "./types";

const draftSchema = z.object({
  listingId: z.string().max(100).optional(),
  baseRevision: z.number().int().positive().optional(),
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(20_000),
  city: z.string().trim().max(120),
  address: z.string().trim().max(300),
  priceMajor: z.string().trim().min(1).max(40),
  types: z.array(z.string().min(1).max(80)).min(1).max(1),
  images: z.array(z.string().min(1).max(2000)).max(40),
  baseImages: z.array(z.string().min(1).max(2000)).max(40).optional(),
}).superRefine((draft, ctx) => {
  if (draft.listingId && !draft.baseRevision) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["baseRevision"], message: "baseRevision is required for an existing listing" });
  }
  if (draft.listingId && draft.baseImages === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["baseImages"], message: "baseImages is required for an existing listing" });
  }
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

function draftFromProperty(property: Property, images = property.images): ListingComposerDraft {
  return {
    listingId: property.id,
    baseRevision: property.revision,
    title: property.title,
    description: property.description,
    city: property.city,
    address: property.address,
    priceMajor: plainMajor(property.priceMinor, property.currency),
    type: property.type,
    images,
    baseImages: property.images,
  };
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

  const draft: ListingComposerDraft = property
    ? { ...draftFromProperty(property), title: input.title ?? property.title, description: input.description ?? property.description, city: input.city ?? property.city, address: input.address ?? property.address, priceMajor: input.priceMajor ?? plainMajor(property.priceMinor, property.currency), type: input.type ?? property.type }
    : {
        title: input.title ?? "",
        description: input.description ?? "",
        city: input.city ?? "",
        address: input.address ?? "",
        priceMajor: input.priceMajor ?? "",
        type: input.type ?? "Apartment",
        images: [],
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
  if (!parsed.success) throw new BadRequestError("listing form data is invalid", zodDetail(parsed.error));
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
): Promise<{ action: ActionDoc | null; messages: Array<Record<string, unknown>>; stale?: Property }> {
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
    if (draft.baseRevision !== current.revision) {
      const currentImages = new Set(current.images);
      const baselineImages = new Set(draft.baseImages ?? []);
      const pendingUploads = draft.images.filter((url) => !baselineImages.has(url) && !currentImages.has(url));
      const room = Math.max(0, 40 - current.images.length);
      const carriedUploads = pendingUploads.slice(0, room);
      const images = [...new Set([...current.images, ...carriedUploads])];
      return {
        action: null,
        stale: current,
        messages: [
          ...resultSurface("Listing changed", "error", {
            expected: draft.baseRevision,
            actual: current.revision,
            currentImagesPreserved: current.images.length,
            uploadsCarriedForward: carriedUploads.length,
            uploadsStillInMediaLibrary: pendingUploads.length - carriedUploads.length,
            notice: "Current server images were kept. Review image removals and save again; new uploads remain in your media library if the 40-image limit leaves no room.",
          }),
          ...listingComposerSurface(draftFromProperty(current, images)),
        ],
      };
    }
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

  if (current) {
    const parsed = SaveBody.safeParse({ patch, baseRevision: current.revision });
    if (!parsed.success) throw new BadRequestError("listing form data is invalid", zodDetail(parsed.error));
    steps.push({ method: "PATCH", path: `/api/admin/properties/${encodeURIComponent(current.id)}`, json: parsed.data });
  } else {
    const create = CreateBody.safeParse({ title: draft.title, type: propertyType });
    if (!create.success) throw new BadRequestError("listing form data is invalid", zodDetail(create.error));
    const save = SaveBody.safeParse({ patch, baseRevision: 1 });
    if (!save.success) throw new BadRequestError("listing form data is invalid", zodDetail(save.error));
    const createRoute = routeFor(routes, "POST", "/api/admin/properties");
    steps.push({ method: "POST", path: createRoute.path, json: create.data });
    steps.push({ method: "PATCH", path: "/api/admin/properties/:id", json: save.data });
  }

  const action = await createPendingAction(db, {
    userId: user.id,
    sessionId,
    threadId: input.threadId,
    agentId: input.agentId,
    toolId: "prepare_listing",
    steps,
  });
  return { action, messages: [...actionProposalSurface(action), ...resultSurface("Listing ready for review", "info", { summary: action.summary })] };
}
