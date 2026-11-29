import { createHash } from "node:crypto";
import { hasDomain, isConsoleRole, type AssistantRoute, type AssistantRouteMethod, type AuthUser } from "@avhomes/contracts";
import { BadRequestError, ForbiddenError } from "@avhomes/core";
import { domainFor } from "@avhomes/identity";
import type { ActionStep, AppRoute, RouteInput } from "./types";

const READ_METHODS = new Set<AssistantRouteMethod>(["GET", "HEAD"]);
const ALLOWED_METHODS = new Set<AssistantRouteMethod>(["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"]);

const DENIED_PREFIXES = [
  "/api/assistant",
  "/api/auth",
  "/api/clerk",
  "/api/password",
  "/api/hooks",
  "/api/cron",
  "/api/public",
  "/api/push",
  "/api/admin/push",
  "/api/admin/settings",
  "/api/admin/mail",
  "/api/admin/invites",
  "/api/admin/users",
  "/api/admin/company",
  "/api/admin/marketing/settings",
] as const;

function denied(path: string): boolean {
  if (DENIED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) return true;
  return /\/(password|secrets?|api-keys?|bank|credentials?|invite-code)(\/|$)/i.test(path);
}

function routeId(method: string, path: string): string {
  return createHash("sha256").update(`${method}:${path}`).digest("hex").slice(0, 20);
}

function describeRoute(method: string, path: string): string {
  const known: Record<string, string> = {
    "GET /api/admin/properties": "List property listings the caller can access.",
    "GET /api/admin/properties/:id": "Read one property listing.",
    "POST /api/admin/properties": "Create a property listing draft.",
    "PATCH /api/admin/properties/:id": "Update a property listing with its current revision.",
    "GET /api/admin/images": "List images the caller can access.",
    "GET /api/admin/enquiries": "List enquiries the caller can access.",
    "GET /api/admin/analytics/overview": "Read the dashboard overview.",
    "GET /api/marketing/me": "Read the signed-in marketer profile.",
  };
  return known[`${method} ${path}`] ?? `${method} ${path}`;
}

/** Build the fixed, opaque route registry visible to this user. */
export function buildRouteCatalog(appRoutes: readonly AppRoute[], user: AuthUser): AssistantRoute[] {
  const consoleUser = isConsoleRole(user.role);
  const marketerUser = user.role === "marketer";
  const seen = new Set<string>();
  const routes: AssistantRoute[] = [];

  for (const route of appRoutes) {
    const method = route.method.toUpperCase() as AssistantRouteMethod;
    if (!ALLOWED_METHODS.has(method)) continue;
    const path = route.path;
    if (denied(path)) continue;

    const admin = path.startsWith("/api/admin/");
    const marketing = path.startsWith("/api/marketing/");
    if (admin && !consoleUser) continue;
    if (marketing && !marketerUser) continue;
    if (!admin && !marketing) continue;

    if (admin) {
      const domain = domainFor(path, method);
      if (domain && !hasDomain(user.role, domain)) continue;
    }

    const id = routeId(method, path);
    if (seen.has(id)) continue;
    seen.add(id);
    routes.push({
      id,
      method,
      path,
      description: describeRoute(method, path),
      risk: READ_METHODS.has(method) ? "read" : "write",
    });
  }

  return routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method)).slice(0, 500);
}

export function findRoute(routes: readonly AssistantRoute[], id: string): AssistantRoute {
  const route = routes.find((item) => item.id === id);
  if (!route) throw new BadRequestError("unknown assistant route");
  return route;
}

export function assertRouteAllowed(route: AssistantRoute, user: AuthUser): void {
  if (denied(route.path)) throw new ForbiddenError("assistant route");
  if (route.path.startsWith("/api/admin/") && !isConsoleRole(user.role)) {
    throw new ForbiddenError("assistant admin route");
  }
  if (route.path.startsWith("/api/marketing/") && user.role !== "marketer") {
    throw new ForbiddenError("assistant marketing route");
  }
  if (route.path.startsWith("/api/admin/")) {
    const domain = domainFor(route.path, route.method);
    if (domain && !hasDomain(user.role, domain)) throw new ForbiddenError("assistant domain");
  }
}

function scalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function safePathParam(value: string): boolean {
  if (value.includes("\\") || /%(?:2f|5c)/i.test(value)) return false;
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return false;
  }
  return decoded !== "." && decoded !== ".." && !decoded.includes("/") && !decoded.includes("\\");
}

function canonicalPath(path: string): boolean {
  if (path.includes("\\") || /%(?:2f|5c)/i.test(path)) return false;
  try {
    return new URL(path, "https://assistant.invalid").pathname === path;
  } catch {
    return false;
  }
}

export function isSensitiveAssistantKey(key: string): boolean {
  const normalized = key.replace(/[_-]/g, "").toLowerCase();
  if (normalized === "totaltokens") return false;
  return normalized.includes("password") ||
    normalized.includes("passwd") ||
    normalized.endsWith("token") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("secretkey") ||
    normalized === "authorization" ||
    normalized === "cookie" ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("paystackkey") ||
    normalized.endsWith("privatekey") ||
    normalized.endsWith("accesskey") ||
    normalized.endsWith("sessionkey") ||
    normalized.endsWith("signingkey") ||
    normalized.endsWith("encryptionkey") ||
    normalized === "code" ||
    normalized.endsWith("invitecode") ||
    normalized.endsWith("verificationcode") ||
    normalized.endsWith("resetcode") ||
    normalized.endsWith("authcode");
}

export function redactAssistantValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => redactAssistantValue(item, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveAssistantKey(key) ? "[redacted]" : redactAssistantValue(item, depth + 1);
    }
    return out;
  }
  return value;
}

function assertNoSensitiveFields(value: unknown, depth = 0): void {
  if (depth > 8) throw new BadRequestError("assistant action is too deeply nested");
  if (Array.isArray(value)) {
    for (const item of value) assertNoSensitiveFields(item, depth + 1);
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveAssistantKey(key)) throw new BadRequestError("assistant actions cannot contain credentials");
      assertNoSensitiveFields(item, depth + 1);
    }
  }
}

export function validateRouteInput(route: AssistantRoute, input: RouteInput): RouteInput {
  const params = input.params ?? {};
  const query = input.query ?? {};
  if (Object.keys(params).length > 12 || Object.keys(query).length > 24) {
    throw new BadRequestError("assistant route input is too large");
  }
  for (const [key, value] of Object.entries(params)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key) || typeof value !== "string" || value.length > 300 || !safePathParam(value)) {
      throw new BadRequestError("invalid assistant path parameter");
    }
  }
  let queryBytes = 0;
  for (const [key, value] of Object.entries(query)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key) || !scalar(value)) {
      throw new BadRequestError("invalid assistant query parameter");
    }
    if (isSensitiveAssistantKey(key)) throw new BadRequestError("assistant actions cannot contain credentials");
    if (typeof value === "string" && value.length > 2000) {
      throw new BadRequestError("assistant query parameter is too long");
    }
    queryBytes += key.length + String(value).length;
  }
  if (queryBytes > 4000) throw new BadRequestError("assistant query is too large");
  if (input.body !== undefined) {
    if (READ_METHODS.has(route.method)) throw new BadRequestError("read routes do not accept a body");
    const bytes = JSON.stringify(input.body)?.length ?? 0;
    if (bytes > 16_000) throw new BadRequestError("assistant action body is too large");
    assertNoSensitiveFields(input.body);
  }
  return { params, query, body: input.body };
}

export function validateStoredActionStep(step: ActionStep): void {
  if (!ALLOWED_METHODS.has(step.method) || step.path.length > 2000 || !step.path.startsWith("/api/") || step.path.includes("?") || step.path.includes("#") || !canonicalPath(step.path) || denied(step.path)) {
    throw new BadRequestError("assistant action route is not allowed");
  }
  validateRouteInput({
    id: "stored-action",
    method: step.method,
    path: step.path,
    description: "Stored assistant action",
    risk: READ_METHODS.has(step.method) ? "read" : "write",
  }, { query: step.query, body: step.json });
}

export function fillRoutePath(template: string, params: Record<string, string>): string {
  const names = [...template.matchAll(/:([A-Za-z][A-Za-z0-9_]{0,39})/g)].map((match) => match[1]);
  const unknown = Object.keys(params).filter((key) => !names.includes(key));
  if (unknown.length > 0) throw new BadRequestError("unknown assistant path parameter");
  let path = template;
  for (const name of names) {
    const value = params[name];
    if (!value) throw new BadRequestError(`missing assistant path parameter ${name}`);
    path = path.replace(`:${name}`, encodeURIComponent(value));
  }
  if (path.includes("?") || path.includes("#") || !path.startsWith("/api/") || !canonicalPath(path)) {
    throw new BadRequestError("unsafe assistant route path");
  }
  return path;
}
