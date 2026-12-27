import type { AssistantBlock, AuthUser, Domain, SignatureBlock } from "@avhomes/contracts";
import type { z } from "zod";
import type { PeriodArgs } from "./period";

/** Reads one of the platform's own routes as the person asking, so every permission is checked where it always is. */
export type Read = <T>(path: string, query?: Record<string, string | number | undefined>) => Promise<T>;

export class ReadError extends Error {
  constructor(readonly status: number) {
    super(`read failed with ${status}`);
  }
}

/** Something to ask the person back, or to tell them as it is. */
export class Unclear extends Error {}

export interface ToolScope {
  now: number;
  user: AuthUser;
  /** The marketer app, where everyone reads only their own record. */
  app: boolean;
  /** The screen the question came from. */
  path: string;
  /** The one period the question names in plain words, which wins over what the model passes. */
  asked: PeriodArgs | null;
  read: Read;
  /** Signatures drawn earlier in this chat, oldest first. */
  drafts?: SignatureBlock[];
}

export interface ToolResult {
  /** What the model reads. */
  data: unknown;
  /** What the person sees. */
  block?: AssistantBlock;
}

export interface AssistantTool {
  description: string;
  /** Holding any one of these opens the tool. Null is open to everyone it is offered to. */
  domains: readonly Domain[] | null;
  status: string;
  properties: Record<string, unknown>;
  run: (scope: ToolScope, args: unknown) => Promise<ToolResult>;
}

export function define<S extends z.ZodType>(tool: Omit<AssistantTool, "run"> & { input: S; run: (scope: ToolScope, args: z.infer<S>) => Promise<ToolResult> }): AssistantTool {
  const { input, run, ...rest } = tool;
  return { ...rest, run: (scope, args) => run(scope, input.parse(args)) };
}

