/**
 * Browser-safe public API fetch. Cloudflare's Worker entry registers a direct
 * dispatcher so server rendering does not fetch its own Worker over HTTP.
 */
type PublicApiDispatcher = (url: string, init: RequestInit) => Promise<Response>;

const DISPATCH_KEY = Symbol.for("avhomes.public-api-dispatcher");
const globals = globalThis as typeof globalThis & { [DISPATCH_KEY]?: PublicApiDispatcher };

export function setPublicApiDispatcher(dispatcher: PublicApiDispatcher): void {
  globals[DISPATCH_KEY] = dispatcher;
}

export function clearPublicApiDispatcher(): void {
  delete globals[DISPATCH_KEY];
}

export async function publicApiFetch(
  url: string,
  init: RequestInit & { next?: { revalidate: number; tags?: string[] } },
): Promise<Response> {
  const dispatcher = globals[DISPATCH_KEY];
  if (process.env.AVHOMES_DIRECT_PUBLIC_API === "1" && dispatcher) {
    const parsed = new URL(url);
    if (!parsed.pathname.startsWith("/api/public/") || (init.method && init.method !== "GET")) {
      throw new Error("Only public GET requests may use the local API");
    }
    return dispatcher(url, init);
  }
  return fetch(url, init);
}
