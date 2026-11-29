import handler from "vinext/server/fetch-handler";
import { withWorkerBindings } from "@avhomes/api/worker-env";

export * from "vinext/server/fetch-handler";

type HandlerEnv = Parameters<typeof handler.fetch>[1];
type HandlerContext = Parameters<typeof handler.fetch>[2];

export default {
  async fetch(request: Request, env: HandlerEnv, ctx: HandlerContext): Promise<Response> {
    return withWorkerBindings(env, () => handler.fetch(request, env, ctx));
  },
};
