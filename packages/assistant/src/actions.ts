import { createHash, randomUUID } from "node:crypto";
import type { Context } from "hono";
import { COLLECTIONS, collection, type Db } from "@avhomes/db";
import { newId, NotFoundError, PreconditionFailedError, type AppEnv } from "@avhomes/core";
import type { AssistantActionStatus, AssistantActionView, AssistantAgentId, AssistantRouteMethod } from "@avhomes/contracts";
import { ActionDispatchError, brokerErrorMessage, dispatchStoredStep, type BrokerResult, type DispatchToApp } from "./broker";
import { redactAssistantValue, validateStoredActionStep } from "./policy";
import type { ActionDoc, ActionStep } from "./types";

const ACTION_TTL_MS = 15 * 60 * 1000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const EXECUTION_LEASE_MS = 2 * 60 * 1000;
const PREVIEW_MAX = 20_000;

function actions(db: Db) {
  return collection<ActionDoc>(db, COLLECTIONS.assistantActions);
}

function jsonPreview(value: unknown): string {
  if (value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "[unserializable]";
  }
}

export function actionPayloadPreview(action: Pick<ActionDoc, "request">): string {
  const parts = action.request.steps.map((step, index) => {
    const query = Object.keys(step.query ?? {}).length > 0 ? `\nQuery: ${jsonPreview(redactAssistantValue(step.query))}` : "";
    const body = step.json === undefined ? "" : `\nBody: ${jsonPreview(redactAssistantValue(step.json))}`;
    return `Step ${index + 1}: ${step.method} ${step.path}${query}${body}`;
  });
  return parts.join("\n\n").slice(0, PREVIEW_MAX);
}

function safeResult(result: BrokerResult): Record<string, unknown> {
  const data = redactAssistantValue(result.data);
  const encoded = jsonPreview(data);
  return {
    status: result.status,
    requestId: result.requestId,
    data: encoded.length > PREVIEW_MAX ? { truncated: true, value: encoded.slice(0, PREVIEW_MAX) } : data,
  };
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
    details: actionPayloadPreview(action),
    status: action.status,
    expiresAt: action.expiresAt,
    createdAt: action.createdAt,
    result: redactAssistantValue(action.result),
    error: action.error,
    outcomeUnknown: action.outcomeUnknown,
  };
}

async function reconcile(db: Db, action: ActionDoc): Promise<ActionDoc> {
  if (action.status !== "executing" || !action.executionLeaseUntil || action.executionLeaseUntil > Date.now()) return action;
  return (await actions(db).findOneAndUpdate(
    { _id: action._id, status: "executing", executionLeaseUntil: { $lte: Date.now() } },
    {
      $set: {
        status: "failed",
        error: "The action outcome is unknown because its execution lease expired. Check the platform before retrying.",
        outcomeUnknown: true,
        updatedAt: Date.now(),
      },
    },
    { returnDocument: "after" },
  )) ?? action;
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
  },
): Promise<ActionDoc> {
  if (input.steps.length === 0 || input.steps.length > 8) throw new PreconditionFailedError("assistant_action_steps");
  for (const step of input.steps) validateStoredActionStep(step);
  const now = Date.now();
  const expiresAt = now + ACTION_TTL_MS;
  const first = input.steps[0];
  if (!first) throw new PreconditionFailedError("assistant_action_steps");
  const idempotencyKey = newId("aact");
  const request = { steps: input.steps.map((step, index) => ({ ...step, idempotencyKey: `${idempotencyKey}:${index + 1}` })) };
  if (actionPayloadPreview({ request }).length >= PREVIEW_MAX) {
    throw new PreconditionFailedError("assistant_action_too_large_to_confirm");
  }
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
    summary: input.steps.map((step) => `${step.method} ${step.path}`).join(" → ").slice(0, 500),
    status: "proposed",
    idempotencyKey,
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
  return reconcile(db, action);
}

export async function listActions(db: Db, userId: string, threadId?: string): Promise<AssistantActionView[]> {
  const query = threadId ? { userId, threadId } : { userId };
  const rows = await actions(db).find(query).sort({ createdAt: -1 }).limit(100).toArray();
  const reconciled = await Promise.all(rows.map((row) => reconcile(db, row)));
  return reconciled.map(view);
}

export async function cancelAction(db: Db, userId: string, sessionId: string, actionId: string): Promise<AssistantActionView> {
  const now = Date.now();
  const action = await actions(db).findOneAndUpdate(
    { _id: actionId, userId, sessionId, status: "proposed" },
    { $set: { status: "cancelled", updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!action) throw new PreconditionFailedError("assistant_action_already_decided");
  return view(action);
}

async function failProposed(db: Db, action: ActionDoc, error: string): Promise<AssistantActionView> {
  await actions(db).updateOne(
    { _id: action._id, status: "proposed" },
    { $set: { status: "failed", error, outcomeUnknown: false, updatedAt: Date.now() } },
  );
  return view((await actions(db).findOne({ _id: action._id })) ?? action);
}

async function renewExecutionLease(db: Db, actionId: string, executionOwner: string): Promise<void> {
  const now = Date.now();
  const result = await actions(db).updateOne(
    { _id: actionId, status: "executing", executionOwner, executionLeaseUntil: { $gt: now } },
    { $set: { executionLeaseUntil: now + EXECUTION_LEASE_MS, updatedAt: now } },
  );
  if (result.matchedCount !== 1) {
    throw new ActionDispatchError(
      "The action outcome is unknown because its execution lease was lost. Check the platform before retrying.",
      true,
    );
  }
}

async function persistStep(db: Db, actionId: string, executionOwner: string, results: BrokerResult[]): Promise<void> {
  const result = await actions(db).updateOne(
    { _id: actionId, status: "executing", executionOwner },
    {
      $set: {
        result: results.map(safeResult),
        stepResults: results.map(safeResult),
        updatedAt: Date.now(),
      },
    },
  );
  if (result.matchedCount !== 1) {
    throw new ActionDispatchError(
      "The action outcome is unknown because its execution lease was lost. Check the platform before retrying.",
      true,
    );
  }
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
  const current = await reconcile(db, existing);
  const now = Date.now();
  if (current.status !== "proposed") throw new PreconditionFailedError("assistant_action_already_decided");
  if (current.expiresAt <= now) {
    await actions(db).updateOne({ _id: actionId }, { $set: { status: "expired", updatedAt: now } });
    throw new PreconditionFailedError("assistant_action_expired");
  }

  let rejection: string | null = null;
  try {
    const hash = createHash("sha256").update(JSON.stringify(current.request)).digest("hex");
    if (hash !== current.requestHash) rejection = "The stored action no longer matches its confirmed request.";
    else for (const step of current.request.steps) validateStoredActionStep(step);
  } catch (error) {
    rejection = error instanceof Error ? error.message.slice(0, 1000) : "The stored action is no longer allowed.";
  }
  if (rejection) return { action: await failProposed(db, current, rejection), results: [] };

  const executionOwner = randomUUID();
  const claimed = await actions(db).findOneAndUpdate(
    { _id: actionId, userId, sessionId, status: "proposed", expiresAt: { $gt: now } },
    { $set: { status: "executing", executionOwner, executionLeaseUntil: now + EXECUTION_LEASE_MS, updatedAt: now } },
    { returnDocument: "after" },
  );
  if (!claimed) throw new PreconditionFailedError("assistant_action_already_decided");

  const results: BrokerResult[] = [];
  let committedStep = false;
  try {
    for (const step of claimed.request.steps) {
      await renewExecutionLease(db, actionId, executionOwner);
      let resolvedStep = step;
      if (step.path.includes(":id")) {
        const previous = results.at(-1)?.data;
        const id =
          previous && typeof previous === "object"
            ? (previous as { property?: { id?: string }; id?: string }).property?.id ?? (previous as { id?: string }).id
            : undefined;
        if (id) resolvedStep = { ...step, path: step.path.replace(":id", encodeURIComponent(id)) };
        else throw new Error("The prior action did not return the id needed for the next step.");
      }
      const result = await dispatchStoredStep(c, resolvedStep, dispatchToApp);
      results.push(result);
      if (result.status >= 200 && result.status < 300) committedStep = true;
      await persistStep(db, actionId, executionOwner, results);
      if (result.status < 200 || result.status >= 300) {
        const error = brokerErrorMessage(result);
        const failed = await actions(db).findOneAndUpdate(
          { _id: actionId, status: "executing", executionOwner },
          { $set: { status: "failed", error, result: results.map(safeResult), outcomeUnknown: committedStep, updatedAt: Date.now() } },
          { returnDocument: "after" },
        );
        return { action: view(failed ?? (await actions(db).findOne({ _id: actionId })) ?? claimed), results };
      }
    }
    const finished = await actions(db).findOneAndUpdate(
      { _id: actionId, status: "executing", executionOwner },
      { $set: { status: "succeeded", result: results.map(safeResult), updatedAt: Date.now() } },
      { returnDocument: "after" },
    );
    return { action: view(finished ?? (await actions(db).findOne({ _id: actionId })) ?? claimed), results };
  } catch (error) {
    const dispatchUnknown = error instanceof ActionDispatchError && error.outcomeUnknown;
    const outcomeUnknown = committedStep || dispatchUnknown;
    const message = outcomeUnknown
      ? dispatchUnknown && error instanceof Error
        ? error.message.slice(0, 1000)
        : "One or more steps completed before the action stopped. Check the platform before retrying."
      : error instanceof Error
        ? error.message.slice(0, 1000)
        : "The action failed.";
    const failed = await actions(db).findOneAndUpdate(
      { _id: actionId, status: "executing", executionOwner },
      { $set: { status: "failed", error: message, result: results.map(safeResult), outcomeUnknown, updatedAt: Date.now() } },
      { returnDocument: "after" },
    );
    return { action: view(failed ?? (await actions(db).findOne({ _id: actionId })) ?? claimed), results };
  }
}

export function actionStatusLabel(status: AssistantActionStatus): string {
  return status === "proposed" ? "Waiting for confirmation" : status === "executing" ? "Running" : status === "succeeded" ? "Completed" : status === "failed" ? "Failed" : status === "cancelled" ? "Cancelled" : "Expired";
}
