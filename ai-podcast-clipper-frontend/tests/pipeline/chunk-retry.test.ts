import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planChunkRetry } from "../../src/lib/pipeline/chunk-retry.ts";
import type { RetryableChunk } from "../../src/lib/pipeline/chunk-retry.ts";

function chunk(overrides: Partial<RetryableChunk> = {}): RetryableChunk {
  return {
    id: "chunk-1",
    index: 0,
    status: "FAILED",
    attempts: 4,
    maxAttempts: 4,
    ...overrides,
  };
}

describe("planChunkRetry", () => {
  it("names a failed chunk and counts it as exhausted", () => {
    const plan = planChunkRetry([chunk()]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.deepEqual(plan.chunkIds, ["chunk-1"]);
    assert.equal(plan.exhausted, 1);
  });

  it("does not count a failed chunk with attempts left as exhausted", () => {
    const plan = planChunkRetry([chunk({ attempts: 2 })]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.exhausted, 0);
  });

  it("is empty when nothing has failed", () => {
    const plan = planChunkRetry([
      chunk({ id: "c1", status: "COMPLETED" }),
      chunk({ id: "c2", status: "PENDING" }),
      chunk({ id: "c3", status: "SKIPPED" }),
    ]);
    assert.equal(plan.ok, false);
    if (plan.ok) return;
    assert.equal(plan.code, "NOTHING_TO_RETRY");
  });

  it("refuses a cancelled (SKIPPED) chunk even though it is not COMPLETED", () => {
    const plan = planChunkRetry([chunk({ status: "SKIPPED" })]);
    assert.equal(plan.ok, false);
  });

  it("returns failed chunks in chunk order, not input order", () => {
    const plan = planChunkRetry([
      chunk({ id: "chunk-3", index: 2 }),
      chunk({ id: "chunk-1", index: 0 }),
      chunk({ id: "chunk-2", index: 1, attempts: 1 }),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.deepEqual(plan.chunkIds, ["chunk-1", "chunk-2", "chunk-3"]);
    assert.equal(plan.exhausted, 2);
  });
});
