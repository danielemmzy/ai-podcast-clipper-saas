import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planDraftRetry } from "../../src/lib/pipeline/draft-retry.ts";
import type { DraftRetryChunk } from "../../src/lib/pipeline/draft-retry.ts";

function chunk(overrides: Partial<DraftRetryChunk> = {}): DraftRetryChunk {
  return {
    id: "chunk-1",
    index: 0,
    status: "COMPLETED",
    verifiedAt: 1_700_000_000_000,
    draftedAt: null,
    ...overrides,
  };
}

describe("planDraftRetry", () => {
  it("owes a verified chunk that never finished drafting", () => {
    const plan = planDraftRetry([chunk()]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.deepEqual(plan.chunkIds, ["chunk-1"]);
  });

  it("is empty when every verified chunk is drafted", () => {
    const plan = planDraftRetry([chunk({ draftedAt: 1_700_000_100_000 })]);
    assert.equal(plan.ok, false);
    if (plan.ok) return;
    assert.equal(plan.code, "NOTHING_OWED");
  });

  it("treats an honest empty draft (draftedAt set) as finished", () => {
    const plan = planDraftRetry([
      chunk({ draftedAt: 1_700_000_100_000 }),
      chunk({ id: "chunk-2", index: 1, draftedAt: 1_700_000_200_000 }),
    ]);
    assert.equal(plan.ok, false);
  });

  it("ignores chunks that were never verified", () => {
    const plan = planDraftRetry([
      chunk({ id: "chunk-1", index: 0, verifiedAt: null }),
      chunk({ id: "chunk-2", index: 1, verifiedAt: 1_700_000_000_000 }),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.deepEqual(plan.chunkIds, ["chunk-2"]);
  });

  it("returns owed chunks in chunk order, not input order", () => {
    const plan = planDraftRetry([
      chunk({ id: "chunk-3", index: 2 }),
      chunk({ id: "chunk-1", index: 0 }),
      chunk({ id: "chunk-2", index: 1 }),
    ]);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.deepEqual(plan.chunkIds, ["chunk-1", "chunk-2", "chunk-3"]);
  });

  it("is empty for a source with no chunks", () => {
    const plan = planDraftRetry([]);
    assert.equal(plan.ok, false);
  });
});
