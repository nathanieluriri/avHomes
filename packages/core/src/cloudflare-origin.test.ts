import { test } from "node:test";
import assert from "node:assert/strict";
import { apiBase } from "../../../src/lib/api-config";

test("a configured site origin is used for server-side API reads", () => {
  const previous = process.env.AVHOMES_SITE_ORIGIN;
  process.env.AVHOMES_SITE_ORIGIN = "https://example.workers.dev";
  try {
    assert.equal(apiBase(), "https://example.workers.dev");
  } finally {
    if (previous === undefined) delete process.env.AVHOMES_SITE_ORIGIN;
    else process.env.AVHOMES_SITE_ORIGIN = previous;
  }
});
