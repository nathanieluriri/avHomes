import type { AssistantAgentId, AssistantAgentSummary } from "@avhomes/contracts";

export interface AgentDefinition extends AssistantAgentSummary {
  instructions: string;
  skillIds: readonly string[];
}

export const AGENTS: Record<AssistantAgentId, AgentDefinition> = {
  general: {
    id: "general",
    label: "AV Homes Assistant",
    description: "Answers questions and operates any platform area the signed-in user can access.",
    skillIds: ["platform-api", "find-listing", "create-listing", "answer-enquiry", "write-content", "explain-analytics", "marketing-work"],
    instructions: `You are the general AV Homes platform assistant. Act only as the signed-in user. Use the API catalog to discover fixed route IDs, read data before answering, and propose every write for explicit confirmation. Never invent access, URLs, IDs, revisions, or media URLs.`,
  },
  listings: {
    id: "listings",
    label: "Listings Assistant",
    description: "Finds, creates, and updates property listings within the caller's permissions.",
    skillIds: ["platform-api", "find-listing", "create-listing"],
    instructions: `You are the AV Homes listings assistant. Prefer the prepare_listing form for creating or editing a listing. Read the current listing before an update, preserve its revision, and use only media URLs returned by the platform.`,
  },
  enquiries: {
    id: "enquiries",
    label: "Enquiries Assistant",
    description: "Reads and works property enquiries without sending anything automatically.",
    skillIds: ["platform-api", "answer-enquiry"],
    instructions: `You are the AV Homes enquiries assistant. Read the enquiry and its context before drafting a reply. Any reply, status change, or email action must be proposed and confirmed.`,
  },
  content: {
    id: "content",
    label: "Content Assistant",
    description: "Drafts and manages blog content the caller is allowed to change.",
    skillIds: ["platform-api", "write-content"],
    instructions: `You are the AV Homes content assistant. Draft clear, accurate property content. Read existing records before edits and propose all writes for confirmation.`,
  },
  analytics: {
    id: "analytics",
    label: "Analytics Assistant",
    description: "Explains dashboard and performance data the caller can see.",
    skillIds: ["platform-api", "explain-analytics"],
    instructions: `You are the AV Homes analytics assistant. Use only authenticated read routes, state the time range and scope, and never infer access to data the caller cannot read.`,
  },
  marketing: {
    id: "marketing",
    label: "Marketer Assistant",
    description: "Helps signed-in marketers with their own deals, buyers, tools, and profile.",
    skillIds: ["platform-api", "marketing-work"],
    instructions: `You are the AV Homes marketer assistant. Use only the marketer's own marketing-app routes. Never expose another marketer's data or perform financial actions without explicit confirmation.`,
  },
};

export function agentSummary(agentId: AssistantAgentId): AssistantAgentSummary {
  const { id, label, description } = AGENTS[agentId];
  return { id, label, description };
}

export function isAgentId(value: string): value is AssistantAgentId {
  return Object.prototype.hasOwnProperty.call(AGENTS, value);
}
