import handler from "vinext/server/fetch-handler";
import { app } from "@avhomes/api";
import { withWorkerBindings } from "@avhomes/api/worker-env";
import { setPublicApiDispatcher } from "@/lib/public-api-fetch";

setPublicApiDispatcher(async (url, init) => app.fetch(new Request(url, { headers: init.headers, signal: init.signal })));

export * from "vinext/server/fetch-handler";

type HandlerEnv = Parameters<typeof handler.fetch>[1];
type HandlerContext = Parameters<typeof handler.fetch>[2];

export default {
  async fetch(request: Request, env: HandlerEnv, ctx: HandlerContext): Promise<Response> {
    return withWorkerBindings({ AI: env.AI, waitUntil: (work) => ctx.waitUntil(work) }, () => handler.fetch(request, env, ctx));
  },
};
