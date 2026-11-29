import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { BadRequestError, requestOrigin, UnauthenticatedError, type AppEnv } from "@avhomes/core";
import { sessionCookieName } from "@avhomes/identity";
import type { AssistantRoute } from "@avhomes/contracts";
import { fillRoutePath, validateRouteInput } from "./policy";
import type { ActionStep, RouteInput } from "./types";

export type DispatchToApp = (request: Request) => Promise<Response>;

export interface BrokerResult {
  status: number;
  requestId: string;
  contentType: string;
  data: unknown;
  truncated: boolean;
}

const MAX_RESPONSE_BYTES = 64 * 1024;

async function readBounded(response: Response): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        text += decoder.decode(value.slice(0, Math.max(0, MAX_RESPONSE_BYTES - (bytes - value.byteLength))), {
          stream: true,
        });
        truncated = true;
        await reader.cancel();
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return { text, truncated };
}

function requestUrl(c: Context<AppEnv>, path: string, query?: Record<string, string | number | boolean>): URL {
  if (!path.startsWith("/api/") || path.startsWith("/api/assistant") || path.includes("?") || path.includes("#")) {
    throw new BadRequestError("unsafe assistant dispatch path");
  }
  const url = new URL(path, requestOrigin(c.req));
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url;
}

async function dispatch(
  c: Context<AppEnv>,
  step: ActionStep,
  dispatchToApp: DispatchToApp,
): Promise<BrokerResult> {
  const token = getCookie(c, sessionCookieName());
  if (!token) throw new UnauthenticatedError("assistant requires a session");

  const headers = new Headers({ cookie: `${sessionCookieName()}=${token}` });
  let body: BodyInit | undefined;
  if (step.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(step.json);
  }

  const response = await dispatchToApp(
    new Request(requestUrl(c, step.path, step.query), {
      method: step.method,
      headers,
      body,
    }),
  );

  const targetRequestId = response.headers.get("x-request-id") ?? "";
  const contentType = response.headers.get("content-type") ?? "";
  const bounded = await readBounded(response);
  let data: unknown = bounded.text;
  if (contentType.includes("application/json") && bounded.text !== "") {
    try {
      data = JSON.parse(bounded.text);
    } catch {
      data = { raw: bounded.text };
    }
  }
  if (bounded.truncated) data = { truncated: true, value: data };

  return {
    status: response.status,
    requestId: targetRequestId,
    contentType,
    data,
    truncated: bounded.truncated,
  };
}

export function dispatchRoute(
  c: Context<AppEnv>,
  route: AssistantRoute,
  input: RouteInput,
  dispatchToApp: DispatchToApp,
): Promise<BrokerResult> {
  const checked = validateRouteInput(route, input);
  return dispatch(
    c,
    {
      method: route.method,
      path: fillRoutePath(route.path, checked.params ?? {}),
      query: checked.query,
      json: checked.body,
    },
    dispatchToApp,
  );
}

export function dispatchStoredStep(
  c: Context<AppEnv>,
  step: ActionStep,
  dispatchToApp: DispatchToApp,
): Promise<BrokerResult> {
  return dispatch(c, step, dispatchToApp);
}

export function brokerErrorMessage(result: BrokerResult): string {
  if (result.data && typeof result.data === "object") {
    const body = result.data as Record<string, unknown>;
    if (typeof body.detail === "string") return body.detail.slice(0, 1000);
    if (typeof body.error === "string") return body.error.slice(0, 1000);
  }
  return `The platform request failed with status ${result.status}.`;
}
