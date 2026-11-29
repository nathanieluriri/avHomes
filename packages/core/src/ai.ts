/** Narrow structural type for the Workers AI binding. */
export interface AiBinding {
  run(model: string, input: unknown): Promise<unknown>;
}
