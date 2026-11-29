export const ASSISTANT_A2UI_BASIC_CATALOG = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
export const ASSISTANT_A2UI_CATALOG = "https://avhomesltd.com/a2ui/catalog/v1.json";

const BASIC_COMPONENTS = new Set([
  "Row", "Column", "Card", "Divider", "Text", "Button", "TextField", "ChoicePicker",
]);

const CUSTOM_COMPONENTS = new Set(["ActionProposal", "MediaUploader", "ResultCard", "ListingCard"]);
const MAX_BYTES = 120_000;
const MAX_SURFACES = 8;
const MAX_COMPONENTS = 200;

export interface AssistantA2uiValidation {
  ok: boolean;
  messages: Array<Record<string, unknown>>;
  error?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

const SITE_ORIGIN = "https://avhomesltd.com";

function canonicalUrl(value: string): URL | null {
  if (!value || value.length > 2000 || value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, SITE_ORIGIN);
    if (url.username || url.password || url.port) return null;
    return url;
  } catch {
    return null;
  }
}

function safeImageUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const url = canonicalUrl(value);
  if (!url || url.protocol !== "https:") return false;
  if (value.startsWith("/") && !value.startsWith("//")) return url.origin === SITE_ORIGIN;
  return url.hostname === "res.cloudinary.com" || url.hostname.endsWith(".public.blob.vercel-storage.com");
}

function safeLink(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const url = canonicalUrl(value);
  return Boolean(url && url.protocol === "https:" && url.origin === SITE_ORIGIN);
}

function validCustom(name: string, component: Record<string, unknown>): boolean {
  if (name === "ActionProposal") {
    return boundedString(component.title, 300) &&
      boundedString(component.summary, 2000) &&
      boundedString(component.details, 20_000) &&
      boundedString(component.method, 10) &&
      boundedString(component.path, 2000) &&
      boundedString(component.actionId, 100) &&
      record(component.onConfirm) && record(component.onCancel);
  }
  if (name === "MediaUploader") {
    return boundedString(component.label, 300) &&
      typeof component.maxFiles === "number" && component.maxFiles >= 1 && component.maxFiles <= 40 &&
      boundedString(component.accept, 300) &&
      ((Array.isArray(component.media) && component.media.length <= 40 && component.media.every(safeImageUrl)) ||
        (record(component.media) && boundedString(component.media["@path"], 200)));
  }
  if (name === "ResultCard") {
    return boundedString(component.title, 300) &&
      ["success", "error", "info"].includes(String(component.status)) &&
      boundedString(component.body, 8000);
  }
  if (name === "ListingCard") {
    return boundedString(component.title, 300) &&
      boundedString(component.subtitle, 500) &&
      boundedString(component.price, 300) &&
      (component.imageUrl === undefined || safeImageUrl(component.imageUrl)) &&
      (component.href === undefined || safeLink(component.href));
  }
  return false;
}

function validComponent(component: unknown): boolean {
  if (!record(component) || !boundedString(component.id, 100) || typeof component.component !== "string") return false;
  const name = component.component;
  if (CUSTOM_COMPONENTS.has(name)) {
    return component["@catalogId"] === ASSISTANT_A2UI_CATALOG && validCustom(name, component);
  }
  if (!BASIC_COMPONENTS.has(name)) return false;
  if (name === "Image" && !safeImageUrl(component.src)) return false;
  if (name === "Video" && !safeImageUrl(component.src)) return false;
  return true;
}

function validDataModelUrls(value: unknown, hint = ""): boolean {
  const key = hint.toLowerCase();
  if (Array.isArray(value)) {
    if (key.includes("image") || key === "media") return value.every((item) => typeof item === "string" && safeImageUrl(item));
    return value.every((item) => validDataModelUrls(item));
  }
  if (!record(value)) return true;
  return Object.entries(value).every(([childKey, child]) => {
    const normalized = childKey.toLowerCase();
    if (normalized === "href") return typeof child === "string" && safeLink(child);
    if (normalized === "imageurl") return typeof child === "string" && safeImageUrl(child);
    return validDataModelUrls(child, childKey);
  });
}

export function validateAssistantA2uiMessages(input: unknown): AssistantA2uiValidation {
  if (!Array.isArray(input)) return { ok: false, messages: [], error: "A2UI payload must be an array" };
  if (JSON.stringify(input).length > MAX_BYTES) return { ok: false, messages: [], error: "A2UI payload is too large" };
  const messages = input as Array<Record<string, unknown>>;
  const surfaces = new Set<string>();
  let components = 0;

  for (const message of messages) {
    if (!record(message) || message.version !== "1.0") return { ok: false, messages: [], error: "Unsupported A2UI message" };
    const keys = Object.keys(message).filter((key) => key !== "version");
    if (keys.length !== 1) return { ok: false, messages: [], error: "Invalid A2UI envelope" };
    const key = keys[0];
    if (key === "createSurface") {
      const create = message.createSurface;
      if (!record(create) || !boundedString(create.surfaceId, 100) || !Array.isArray(create.components)) {
        return { ok: false, messages: [], error: "Invalid A2UI surface" };
      }
      if (surfaces.has(create.surfaceId) || surfaces.size >= MAX_SURFACES) return { ok: false, messages: [], error: "Too many A2UI surfaces" };
      surfaces.add(create.surfaceId);
      components += create.components.length;
      if (components > MAX_COMPONENTS || !create.components.every(validComponent)) return { ok: false, messages: [], error: "Unsafe A2UI component" };
      if (create.dataModel !== undefined && !validDataModelUrls(create.dataModel)) return { ok: false, messages: [], error: "Unsafe A2UI data model URL" };
    } else if (key === "updateComponents") {
      const update = message.updateComponents;
      if (!record(update) || !boundedString(update.surfaceId, 100) || !Array.isArray(update.components)) {
        return { ok: false, messages: [], error: "Invalid A2UI update" };
      }
      components += update.components.length;
      if (components > MAX_COMPONENTS || !update.components.every(validComponent)) return { ok: false, messages: [], error: "Unsafe A2UI component" };
    } else if (key === "deleteSurface") {
      const deleted = message.deleteSurface;
      if (!record(deleted) || !boundedString(deleted.surfaceId, 100)) return { ok: false, messages: [], error: "Invalid A2UI deletion" };
    } else if (key === "updateDataModel") {
      const update = message.updateDataModel;
      if (!record(update) || !boundedString(update.surfaceId, 100) ||
        (update.path !== undefined && (!boundedString(update.path, 500) || !update.path.startsWith("/"))) ||
        !("value" in update) || !validDataModelUrls(update.value, update.path?.split("/").at(-1) ?? "")) {
        return { ok: false, messages: [], error: "Unsafe A2UI data model update" };
      }
    } else {
      return { ok: false, messages: [], error: "Unsupported A2UI operation" };
    }
  }
  return { ok: true, messages };
}
