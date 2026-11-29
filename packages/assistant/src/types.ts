import type { Db } from "@avhomes/db";
import type { AuthUser, AssistantActionStatus, AssistantAgentId, AssistantRouteMethod } from "@avhomes/contracts";

export interface AppRoute {
  method: string;
  path: string;
}

export interface RouteInput {
  params?: Record<string, string>;
  query?: Record<string, string | number | boolean>;
  body?: unknown;
}

export interface ActionStep {
  method: AssistantRouteMethod;
  path: string;
  query?: Record<string, string | number | boolean>;
  json?: unknown;
  idempotencyKey?: string;
}

export interface ThreadDoc {
  _id: string;
  userId: string;
  agentId: AssistantAgentId;
  title: string;
  createdAt: number;
  updatedAt: number;
  activeAt: number | null;
  archivedAt: number | null;
  messageSeq: number;
  sequenceRepairOwner?: string;
  sequenceRepairLeaseUntil?: number;
}

export interface MessageDoc {
  _id: string;
  threadId: string;
  userId: string;
  role: "user" | "assistant";
  parts: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  createdAt: number;
  sequence?: number;
}

export interface ActionDoc {
  _id: string;
  userId: string;
  sessionId: string;
  threadId: string;
  agentId: AssistantAgentId;
  skillId?: string;
  toolId: string;
  routeId?: string;
  method: AssistantRouteMethod;
  path: string;
  request: { steps: ActionStep[] };
  requestHash: string;
  summary: string;
  status: AssistantActionStatus;
  idempotencyKey: string;
  result?: unknown;
  stepResults?: unknown[];
  executionOwner?: string;
  executionLeaseUntil?: number;
  error?: string;
  outcomeUnknown?: boolean;
  expiresAt: number;
  expiresAtDate: Date;
  createdAt: number;
  updatedAt: number;
}

export interface AssistantContext {
  db: Db;
  user: AuthUser;
  sessionId: string;
  threadId: string;
  agentId: AssistantAgentId;
}
