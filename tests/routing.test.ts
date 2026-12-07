import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker/index.ts";
import type { Env } from "../src/worker/index.ts";

const env = {
  ASSETS: { fetch: () => Promise.resolve(new Response("Mini App")) },
} as unknown as Env;

test("reserved paths reach the Worker and other paths can use assets", async () => {
  for (const path of ["/api", "/api/unknown", "/telegram/webhook"]) {
    const result = await worker.fetch(new Request(new URL(path, "https://habit.test")), env);
    assert.equal(result.status, 404);
    assert.deepEqual(await result.json(), { error: "Not found" });
  }
  const asset = await worker.fetch(new Request("https://habit.test/history"), env);
  assert.equal(await asset.text(), "Mini App");
});
