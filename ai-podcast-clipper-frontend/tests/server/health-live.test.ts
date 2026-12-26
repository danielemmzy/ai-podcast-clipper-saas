import assert from "node:assert/strict";
import test from "node:test";

import { GET } from "../../src/app/api/health/live/route.ts";

test("liveness route answers 200 with only status and timestamp", async () => {
  const response = await GET();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.status, "ok");
  assert.equal(typeof body.checkedAt, "string");
  assert.match(String(body.checkedAt), /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(Object.keys(body).sort(), ["checkedAt", "status"]);
});
