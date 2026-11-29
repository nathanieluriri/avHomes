import { createHash } from "node:crypto";
import { hasDomain, isConsoleRole, type AssistantRoute, type AssistantRouteMethod, type AuthUser } from "@avhomes/contracts";
import { BadRequestError, ForbiddenError } from "@avhomes/core";
import { domainFor } from "@avhomes/identity";
import type { AppRoute, RouteInput } from "./types";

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
  "/api/admin/mail/watch",
] as const;

function denied(path: string): boolean {
  return DENIED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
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

export function validateRouteInput(route: AssistantRoute, input: RouteInput): RouteInput {
  const params = input.params ?? {};
  const query = input.query ?? {};
  if (Object.keys(params).length > 12 || Object.keys(query).length > 24) {
    throw new BadRequestError("assistant route input is too large");
  }
  for (const [key, value] of Object.entries(params)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key) || typeof value !== "string" || value.length > 300) {
      throw new BadRequestError("invalid assistant path parameter");
    }
  }
  for (const [key, value] of Object.entries(query)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key) || !scalar(value)) {
      throw new BadRequestError("invalid assistant query parameter");
    }
    if (typeof value === "string" && value.length > 2000) {
      throw new BadRequestError("assistant query parameter is too long");
    }
  }
  if (input.body !== undefined) {
    if (READ_METHODS.has(route.method)) throw new BadRequestError("read routes do not accept a body");
    const bytes = JSON.stringify(input.body)?.length ?? 0;
    if (bytes > 100_000) throw new BadRequestError("assistant action body is too large");
  }
  return { params, query, body: input.body };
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
  if (path.includes("?") || path.includes("#") || !path.startsWith("/api/")) {
    throw new BadRequestError("unsafe assistant route path");
  }
  return path;
}
