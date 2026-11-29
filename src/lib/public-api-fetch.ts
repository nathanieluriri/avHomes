/**
 * Workers cannot fetch their own workers.dev URL. Dispatch only public GETs
 * through the existing Hono router; other deployments retain Next's fetch.
 */
export async function publicApiFetch(url: string, init: RequestInit & { next?: { revalidate: number; tags?: string[] } }): Promise<Response> {
  if (process.env.AVHOMES_DIRECT_PUBLIC_API === "1") {
    const parsed = new URL(url);
    if (!parsed.pathname.startsWith("/api/public/") || (init.method && init.method !== "GET")) {
      throw new Error("Only public GET requests may use the local API");
    }
    const { app } = await import("@avhomes/api");
    return await app.fetch(new Request(url, { headers: init.headers, signal: init.signal }));
  }
  return fetch(url, init);
}
