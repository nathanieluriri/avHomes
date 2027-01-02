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

  async scheduled(_event: unknown, env: HandlerEnv, ctx: HandlerContext): Promise<void> {
    // The call never leaves this isolate, so a deployment that sets no CRON_SECRET can use a throwaway one.
    process.env.CRON_SECRET ||= crypto.randomUUID();
    const request = new Request(`${process.env.AVHOMES_SITE_ORIGIN ?? "https://avhomesltd.com"}/api/cron/mail-queue`, {
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    const res = await withWorkerBindings({ AI: env.AI, waitUntil: (work) => ctx.waitUntil(work) }, async () => app.fetch(request));
    if (!res.ok) throw new Error(`mail queue answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  },
};
