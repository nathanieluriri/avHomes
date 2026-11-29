import { test } from "node:test";
import assert from "node:assert/strict";
import { clearPublicApiDispatcher, publicApiFetch, setPublicApiDispatcher } from "../../../src/lib/public-api-fetch";

test("Cloudflare public API reads do not make an external self-request", async () => {
  const original = globalThis.fetch;
  const previous = process.env.AVHOMES_DIRECT_PUBLIC_API;
  process.env.AVHOMES_DIRECT_PUBLIC_API = "1";
  setPublicApiDispatcher(async () => new Response("{}"));
  globalThis.fetch = async () => { throw new Error("external fetch used"); };
  try {
    const response = await publicApiFetch("https://example.com/api/public/properties", {});
    assert.ok(response instanceof Response);
  } finally {
    globalThis.fetch = original;
    clearPublicApiDispatcher();
    if (previous === undefined) delete process.env.AVHOMES_DIRECT_PUBLIC_API;
    else process.env.AVHOMES_DIRECT_PUBLIC_API = previous;
  }
});
