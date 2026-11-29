import { test } from "node:test";
import assert from "node:assert/strict";
import { MongoClient } from "mongodb";
import { getClient } from "./client";

test("request-scoped mode does not share Mongo clients across calls", async () => {
  const originalConnect = MongoClient.prototype.connect;
  const previous = process.env.MONGO_REQUEST_SCOPED;
  process.env.MONGO_REQUEST_SCOPED = "1";
  MongoClient.prototype.connect = async function () { return this; };
  try {
    const config = { uri: "mongodb://localhost:27017", dbName: "test" };
    const first = await getClient(config);
    const second = await getClient(config);
    assert.notEqual(first, second);
  } finally {
    MongoClient.prototype.connect = originalConnect;
    if (previous === undefined) delete process.env.MONGO_REQUEST_SCOPED;
    else process.env.MONGO_REQUEST_SCOPED = previous;
  }
});
