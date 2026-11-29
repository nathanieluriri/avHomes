import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { BadRequestError, requestOrigin, UnauthenticatedError, type AppEnv } from "@avhomes/core";
import { sessionCookieName } from "@avhomes/identity";
import type { AssistantRoute } from "@avhomes/contracts";
import { fillRoutePath, validateRouteInput, validateStoredActionStep } from "./policy";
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
  if (!path.startsWith("/api/") || path.startsWith("/api/assistant") || path.includes("?") || path.includes("#") || path.includes("\\") || /%(?:2f|5c)/i.test(path)) {
    throw new BadRequestError("unsafe assistant dispatch path");
  }
  const url = new URL(path, requestOrigin(c.req));
  if (url.pathname !== path) throw new BadRequestError("unsafe assistant dispatch path");
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url;
}

export class ActionDispatchError extends Error {
  constructor(message: string, readonly outcomeUnknown: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = "ActionDispatchError";
  }
}

const DISPATCH_TIMEOUT_MS = 90_000;

async function dispatchWithTimeout(request: Request, dispatchToApp: DispatchToApp): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      dispatchToApp(request),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("dispatch timeout")), DISPATCH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function dispatch(
  c: Context<AppEnv>,
  step: ActionStep,
  dispatchToApp: DispatchToApp,
): Promise<BrokerResult> {
  let request: Request;
  try {
    validateStoredActionStep(step);
    const token = getCookie(c, sessionCookieName());
    if (!token) throw new UnauthenticatedError("assistant requires a session");

    const headers = new Headers({ cookie: `${sessionCookieName()}=${token}` });
    if (step.idempotencyKey) headers.set("x-idempotency-key", step.idempotencyKey);
    let body: BodyInit | undefined;
    if (step.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(step.json);
    }
    request = new Request(requestUrl(c, step.path, step.query), {
      method: step.method,
      headers,
      body,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The action could not be prepared.";
    throw new ActionDispatchError(message, false, { cause: error });
  }

  let response: Response;
  try {
    response = await dispatchWithTimeout(request, dispatchToApp);
  } catch (error) {
    throw new ActionDispatchError(
      "The action outcome is unknown because the platform response could not be confirmed. Check the platform before retrying.",
      true,
      { cause: error },
    );
  }

  try {
    const targetRequestId = response.headers.get("x-request-id") ?? "";
    const contentType = response.headers.get("content-type") ?? "";
    const bounded = await readBounded(response);
    const mutation = step.method !== "GET" && step.method !== "HEAD";
    const legitimatelyEmpty = step.method === "HEAD" || response.status === 204;
    let data: unknown;
    if (bounded.truncated) {
      if (mutation) throw new ActionDispatchError(
        "The action outcome is unknown because the platform response was truncated. Check the platform before retrying.",
        true,
      );
      data = { truncated: true };
    } else if (contentType.includes("application/json")) {
      if (bounded.text === "") {
        if (mutation && !legitimatelyEmpty) throw new ActionDispatchError(
          "The action outcome is unknown because the platform returned an empty JSON response. Check the platform before retrying.",
          true,
        );
        data = null;
      } else {
        try {
          data = JSON.parse(bounded.text);
        } catch {
          if (mutation) throw new ActionDispatchError(
            "The action outcome is unknown because the platform response could not be parsed. Check the platform before retrying.",
            true,
          );
          data = { unparseable: true };
        }
      }
    } else if (mutation && !legitimatelyEmpty) {
      throw new ActionDispatchError(
        "The action outcome is unknown because the platform returned a non-JSON response. Check the platform before retrying.",
        true,
      );
    } else if (legitimatelyEmpty) {
      data = null;
    } else {
      data = { nonJson: true, length: bounded.text.length };
    }

    return {
      status: response.status,
      requestId: targetRequestId,
      contentType,
      data,
      truncated: bounded.truncated,
    };
  } catch (error) {
    if (error instanceof ActionDispatchError) throw error;
    throw new ActionDispatchError(
      "The action outcome is unknown because the platform response could not be read. Check the platform before retrying.",
      true,
      { cause: error },
    );
  }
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
