import { AgentToRendererMessageSchema } from "@a2ui/web_core/v1_0";
import {
  ASSISTANT_A2UI_BASIC_CATALOG,
  ASSISTANT_A2UI_CATALOG,
  PROPERTY_TYPES,
  validateAssistantA2uiMessages,
} from "@avhomes/contracts";
import { actionPayloadPreview } from "./actions";
import type { ActionDoc } from "./types";

export const A2UI_BASIC_CATALOG_ID = ASSISTANT_A2UI_BASIC_CATALOG;
export const A2UI_AVHOMES_CATALOG_ID = ASSISTANT_A2UI_CATALOG;
export const A2UI_COMPONENTS = new Set(["ActionProposal", "MediaUploader", "ResultCard", "ListingCard"]);

export type A2uiMessage = Record<string, unknown>;

function validate(messages: A2uiMessage[]): A2uiMessage[] {
  const parsed = AgentToRendererMessageSchema.array().safeParse(messages);
  if (!parsed.success) throw new Error("Invalid A2UI surface");
  const checked = validateAssistantA2uiMessages(messages);
  if (!checked.ok) throw new Error(checked.error ?? "Unsafe A2UI surface");
  const components = messages.flatMap((message) => {
    const create = message.createSurface as { components?: Array<Record<string, unknown>> } | undefined;
    const update = message.updateComponents as { components?: Array<Record<string, unknown>> } | undefined;
    return create?.components ?? update?.components ?? [];
  });
  if (components.length > 80 || JSON.stringify(messages).length > 120_000) {
    throw new Error("A2UI surface exceeds safe limits");
  }
  for (const component of components) {
    const name = component.component;
    if (typeof name === "string" && A2UI_COMPONENTS.has(name) && component["@catalogId"] !== A2UI_AVHOMES_CATALOG_ID) {
      throw new Error("A2UI custom component is missing its catalog");
    }
  }
  return messages;
}

export function actionProposalSurface(action: ActionDoc): A2uiMessage[] {
  return validate([
    {
      version: "1.0",
      createSurface: {
        surfaceId: `action-${action._id}`,
        catalogId: A2UI_BASIC_CATALOG_ID,
        components: [
          {
            id: "root",
            component: "ActionProposal",
            "@catalogId": A2UI_AVHOMES_CATALOG_ID,
            title: "Review this action",
            summary: action.summary,
            details: actionPayloadPreview(action),
            method: action.method,
            path: action.path,
            actionId: action._id,
            onConfirm: {
              event: {
                name: "confirm_assistant_action",
                context: { actionId: action._id },
              },
            },
            onCancel: {
              event: {
                name: "cancel_assistant_action",
                context: { actionId: action._id },
              },
            },
          },
        ],
      },
    },
  ]);
}

export function resultSurface(title: string, status: "success" | "error" | "info", value?: unknown): A2uiMessage[] {
  const body = value === undefined ? "" : JSON.stringify(value, null, 2).slice(0, 4000);
  return validate([
    {
      version: "1.0",
      createSurface: {
        surfaceId: `result-${crypto.randomUUID()}`,
        catalogId: A2UI_BASIC_CATALOG_ID,
        components: [
          {
            id: "root",
            component: "ResultCard",
            "@catalogId": A2UI_AVHOMES_CATALOG_ID,
            title,
            status,
            body,
          },
        ],
      },
    },
  ]);
}

export interface ListingComposerDraft {
  listingId?: string;
  baseRevision?: number;
  title: string;
  description: string;
  city: string;
  address: string;
  priceMajor: string;
  type: string;
  images: string[];
  baseImages?: string[];
}

export function listingComposerSurface(draft: ListingComposerDraft): A2uiMessage[] {
  const surfaceId = `listing-${crypto.randomUUID()}`;
  return validate([
    {
      version: "1.0",
      createSurface: {
        surfaceId,
        catalogId: A2UI_BASIC_CATALOG_ID,
        sendDataModel: true,
        dataModel: { draft: { ...draft, types: [draft.type] } },
        components: [
          { id: "root", component: "Column", children: ["heading", "title", "description", "city", "address", "price", "type", "images", "review"] },
          { id: "heading", component: "Text", text: draft.listingId ? "Edit listing" : "Create a listing", weight: 600 },
          { id: "title", component: "TextField", label: "Title", value: { "@path": "/draft/title" } },
          { id: "description", component: "TextField", label: "Description", value: { "@path": "/draft/description" } },
          { id: "city", component: "TextField", label: "City", value: { "@path": "/draft/city" } },
          { id: "address", component: "TextField", label: "Address", value: { "@path": "/draft/address" } },
          { id: "price", component: "TextField", label: "Price (NGN)", value: { "@path": "/draft/priceMajor" } },
          {
            id: "type",
            component: "ChoicePicker",
            label: "Property type",
            variant: "mutuallyExclusive",
            value: { "@path": "/draft/types" },
            options: PROPERTY_TYPES.map((value) => ({ label: value, value })),
          },
          {
            id: "images",
            component: "MediaUploader",
            "@catalogId": A2UI_AVHOMES_CATALOG_ID,
            label: "Listing images",
            media: { "@path": "/draft/images" },
            maxFiles: 40,
            accept: "image/png,image/jpeg,image/webp,image/avif,image/gif",
          },
          {
            id: "review",
            component: "Button",
            variant: "primary",
            child: "review_text",
            action: {
              event: {
                name: "submit_listing_draft",
                context: { surfaceId, listingId: draft.listingId ?? "", baseRevision: draft.baseRevision ?? 0 },
              },
            },
          },
          { id: "review_text", component: "Text", text: "Review listing" },
        ],
      },
    },
  ]);
}
