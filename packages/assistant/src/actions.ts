import { createHash } from "node:crypto";
import type { Context } from "hono";
import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import {
  newId,
  NotFoundError,
  PreconditionFailedError,
  type AppEnv,
} from "@avhomes/core";
import type { AssistantActionStatus, AssistantActionView, AssistantAgentId, AssistantRouteMethod } from "@avhomes/contracts";
import { brokerErrorMessage, dispatchStoredStep, type BrokerResult, type DispatchToApp } from "./broker";
import type { ActionDoc, ActionStep } from "./types";

const ACTION_TTL_MS = 15 * 60 * 1000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function actions(db: Db) {
  return collection<ActionDoc>(db, COLLECTIONS.assistantActions);
}

export function view(action: ActionDoc): AssistantActionView {
  return {
    id: action._id,
    threadId: action.threadId,
    agentId: action.agentId,
    toolId: action.toolId,
    method: action.method,
    path: action.path,
    summary: action.summary,
    status: action.status,
    expiresAt: action.expiresAt,
    createdAt: action.createdAt,
    result: action.result,
    error: action.error,
  };
}

export async function createPendingAction(
  db: Db,
  input: {
    userId: string;
    sessionId: string;
    threadId: string;
    agentId: AssistantAgentId;
    skillId?: string;
    toolId: string;
    routeId?: string;
    steps: ActionStep[];
    summary: string;
  },
): Promise<ActionDoc> {
  if (input.steps.length === 0 || input.steps.length > 8) {
    throw new PreconditionFailedError("assistant_action_steps");
  }
  const now = Date.now();
  const expiresAt = now + ACTION_TTL_MS;
  const first = input.steps[0];
  if (!first) throw new PreconditionFailedError("assistant_action_steps");
  const request = { steps: input.steps };
  const action: ActionDoc = {
    _id: newId("aact"),
    userId: input.userId,
    sessionId: input.sessionId,
    threadId: input.threadId,
    agentId: input.agentId,
    skillId: input.skillId,
    toolId: input.toolId,
    routeId: input.routeId,
    method: first.method as AssistantRouteMethod,
    path: first.path,
    request,
    requestHash: createHash("sha256").update(JSON.stringify(request)).digest("hex"),
    summary: input.summary.slice(0, 2000),
    status: "proposed",
    idempotencyKey: newId("aact"),
    expiresAt,
    expiresAtDate: new Date(expiresAt + RETENTION_MS),
    createdAt: now,
    updatedAt: now,
  };
  await actions(db).insertOne(action);
  return action;
}

export async function getAction(db: Db, userId: string, actionId: string): Promise<ActionDoc> {
  const action = await actions(db).findOne({ _id: actionId, userId });
  if (!action) throw new NotFoundError("assistant action");
  return action;
}

export async function listActions(db: Db, userId: string, threadId?: string): Promise<AssistantActionView[]> {
  const query = threadId ? { userId, threadId } : { userId };
  const rows = await actions(db).find(query).sort({ createdAt: -1 }).limit(100).toArray();
  return rows.map(view);
}

export async function cancelAction(db: Db, userId: string, actionId: string): Promise<AssistantActionView> {
  const now = Date.now();
  const action = await actions(db).findOneAndUpdate(
    { _id: actionId, userId, status: "proposed" },
    { $set: { status: "cancelled", updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!action) throw new PreconditionFailedError("assistant_action_already_decided");
  return view(action);
}

export async function confirmAction(
  db: Db,
  c: Context<AppEnv>,
  actionId: string,
  dispatchToApp: DispatchToApp,
): Promise<{ action: AssistantActionView; results: BrokerResult[] }> {
  const userId = c.get("user")?.id;
  const sessionId = c.get("sessionId");
  if (!userId || !sessionId) throw new PreconditionFailedError("assistant_session_required");

  const existing = await actions(db).findOne({ _id: actionId, userId, sessionId });
  if (!existing) throw new NotFoundError("assistant action");
  const now = Date.now();
  if (existing.status !== "proposed") {
    throw new PreconditionFailedError("assistant_action_already_decided");
  }
  if (existing.expiresAt <= now) {
    await actions(db).updateOne({ _id: actionId }, { $set: { status: "expired", updatedAt: now } });
    throw new PreconditionFailedError("assistant_action_expired");
  }

  const claimed = await actions(db).findOneAndUpdate(
    { _id: actionId, userId, sessionId, status: "proposed", expiresAt: { $gt: now } },
    { $set: { status: "executing", updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!claimed) throw new PreconditionFailedError("assistant_action_already_decided");

  const results: BrokerResult[] = [];
  try {
    for (const step of claimed.request.steps) {
      let resolvedStep = step;
      if (step.path.includes(":id")) {
        const previous = results.at(-1)?.data;
        const id =
          previous && typeof previous === "object"
            ? (previous as { property?: { id?: string }; id?: string }).property?.id ??
              (previous as { id?: string }).id
            : undefined;
        if (id) resolvedStep = { ...step, path: step.path.replace(":id", encodeURIComponent(id)) };
        else throw new Error("The prior action did not return the id needed for the next step.");
      }
      const result = await dispatchStoredStep(c, resolvedStep, dispatchToApp);
      results.push(result);
      if (result.status < 200 || result.status >= 300) {
        const error = brokerErrorMessage(result);
        const failed = await actions(db).findOneAndUpdate(
          { _id: actionId, status: "executing" },
          {
            $set: {
              status: "failed",
              error,
              result: results.map((item) => ({ status: item.status, requestId: item.requestId, data: item.data })),
              updatedAt: Date.now(),
            },
          },
          { returnDocument: "after" },
        );
        return { action: view(failed ?? claimed), results };
      }
    }
    const finished = await actions(db).findOneAndUpdate(
      { _id: actionId, status: "executing" },
      {
        $set: {
          status: "succeeded",
          result: results.map((item) => ({ status: item.status, requestId: item.requestId, data: item.data })),
          updatedAt: Date.now(),
        },
      },
      { returnDocument: "after" },
    );
    return { action: view(finished ?? claimed), results };
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 1000) : "The action failed.";
    const failed = await actions(db).findOneAndUpdate(
      { _id: actionId, status: "executing" },
      { $set: { status: "failed", error: message, result: results, updatedAt: Date.now() } },
      { returnDocument: "after" },
    );
    return { action: view(failed ?? claimed), results };
  }
}

export function actionStatusLabel(status: AssistantActionStatus): string {
  return status === "proposed"
    ? "Waiting for confirmation"
    : status === "executing"
      ? "Running"
      : status === "succeeded"
        ? "Completed"
        : status === "failed"
          ? "Failed"
          : status === "cancelled"
            ? "Cancelled"
            : "Expired";
}
