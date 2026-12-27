/** Narrow structural type for the Workers AI binding. */
export interface AiBinding {
  run(model: string, input: unknown, options?: { headers?: Record<string, string> }): Promise<unknown>;
}
