import type { Context } from "hono";
import { createAI } from "agents/models/ai-sdk";
import {
  convertToModelMessages,
  isStepCount,
  streamText,
  toUIMessageStream,
  type UIMessage,
} from "ai";
import { NotImplementedError, type AppEnv } from "@avhomes/core";
import { AGENTS } from "./agents";
import { BASE_INSTRUCTIONS, skillCatalog } from "./skills";
import { createTools, type ToolContext } from "./tools";

export const ASSISTANT_MODEL = "@cf/zai-org/glm-4.7-flash";

function instructions(context: ToolContext): string {
  const agent = AGENTS[context.agentId];
  const skills = skillCatalog(agent.skillIds)
    .map((skill) => `- ${skill.id}: ${skill.description}`)
    .join("\n");
  return [
    BASE_INSTRUCTIONS,
    agent.instructions,
    `Current user: ${context.user.displayName} (${context.user.email}), role ${context.user.role}.`,
    `Current date: ${new Date().toISOString().slice(0, 10)}.`,
    `Available skills:\n${skills}`,
    `Use load_skill before following a specialized procedure. Use api_catalog before calling an endpoint you do not know. Every mutation must go through platform_write or prepare_listing and wait for confirmation.`,
  ].join("\n\n");
}

export async function streamAssistantTurn(
  c: Context<AppEnv>,
  context: ToolContext,
  messages: UIMessage[],
  onEnd: Parameters<typeof toUIMessageStream>[0]["onEnd"],
) {
  const binding = c.get("ai");
  if (!binding) {
    throw new NotImplementedError("assistant", "the Cloudflare Workers AI binding is not configured");
  }
  const ai = createAI({ binding: binding as never });
  const timeout = AbortSignal.timeout(90_000);
  const abortSignal =
    typeof AbortSignal.any === "function"
      ? AbortSignal.any([c.req.raw.signal, timeout])
      : c.req.raw.signal;
  const result = streamText({
    model: ai(ASSISTANT_MODEL),
    instructions: instructions(context),
    messages: await convertToModelMessages(messages),
    tools: createTools(c, context),
    stopWhen: isStepCount(8),
    toolCallConcurrency: 1,
    maxOutputTokens: 4000,
    abortSignal,
  });

  return toUIMessageStream({
    stream: result.stream,
    originalMessages: messages,
    sendReasoning: false,
    onError: (error) => {
      console.error("[assistant]", error instanceof Error ? error.message : String(error));
      return "The assistant could not complete that request. Please try again.";
    },
    onEnd,
  });
}
