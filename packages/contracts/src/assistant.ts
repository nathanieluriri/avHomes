/** Shared wire contracts for the signed-in platform assistant. */

export type AssistantAgentId =
  | "general"
  | "listings"
  | "enquiries"
  | "content"
  | "analytics"
  | "marketing";

export type AssistantActionStatus =
  | "proposed"
  | "executing"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "expired";

export type AssistantRouteMethod = "GET" | "HEAD" | "POST" | "PATCH" | "PUT" | "DELETE";

export interface AssistantAgentSummary {
  id: AssistantAgentId;
  label: string;
  description: string;
}

export interface AssistantSkillSummary {
  id: string;
  label: string;
  description: string;
  userInvocable: boolean;
}

export interface AssistantRoute {
  id: string;
  method: AssistantRouteMethod;
  path: string;
  description: string;
  risk: "read" | "write";
}

export interface AssistantCapabilities {
  agents: AssistantAgentSummary[];
  skills: AssistantSkillSummary[];
  routes: AssistantRoute[];
  modelReady: boolean;
}

export interface AssistantThreadSummary {
  id: string;
  title: string;
  agentId: AssistantAgentId;
  updatedAt: number;
  active: boolean;
}

export interface AssistantStoredMessage {
  id: string;
  threadId: string;
  role: "user" | "assistant";
  parts: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  createdAt: number;
  sequence?: number;
}

export interface AssistantThreadDetail extends AssistantThreadSummary {
  messages: AssistantStoredMessage[];
}

export interface AssistantActionView {
  id: string;
  threadId: string;
  agentId: AssistantAgentId;
  toolId: string;
  method: AssistantRouteMethod;
  path: string;
  summary: string;
  details: string;
  status: AssistantActionStatus;
  expiresAt: number;
  createdAt: number;
  result?: unknown;
  error?: string;
  outcomeUnknown?: boolean;
}

export interface AssistantA2uiData {
  messages: Array<Record<string, unknown>>;
}

export interface AssistantUIMessageMetadata {
  createdAt?: number;
  agentId?: AssistantAgentId;
  totalUsage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

export interface AssistantChatRequest {
  id: string;
  trigger: "submit-message" | "regenerate-message";
  messageId?: string;
  message?: {
    id: string;
    role: "user";
    parts: Array<Record<string, unknown>>;
  };
  agentId?: AssistantAgentId;
}

export interface AssistantA2uiActionRequest {
  message: {
    version: "1.0";
    action: {
      name: string;
      surfaceId: string;
      sourceComponentId: string;
      timestamp: string;
      context: Record<string, unknown>;
    };
  };
  dataModel?: Record<string, unknown>;
  threadId: string;
}
