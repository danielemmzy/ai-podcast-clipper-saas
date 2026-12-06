/**
 * The source trim gate. It exists to stop two specific mistakes: trimming a
 * source mid-scan, and trimming before every verified chunk has been drafted
 * (which would drop a proposal a later chunk could outrank).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  FINALIZE_READY_STATUSES,
  gateFinalize,
  undraftedChunks,
} from "../../src/lib/pipeline/finalize.ts";
import type {
  FinalizeChunk,
  FinalizeSource,
} from "../../src/lib/pipeline/finalize.ts";

function source(overrides: Partial<FinalizeSource> = {}): FinalizeSource {
  return {
    id: "source-1",
    status: "REVIEW",
    durationSec: 3600,
    targetClips: 5,
    minClipSec: 20,
    maxClipSec: 45,
    maxPerChunk: 3,
    maxCandidates: 40,
    ...overrides,
  };
}

function chunk(overrides: Partial<FinalizeChunk> = {}): FinalizeChunk {
  return {
    id: "chunk-1",
    index: 0,
    status: "COMPLETED",
    verifiedAt: 1_700_000_000_000,
    draftedAt: 1_700_000_100_000,
    ...overrides,
  };
}

describe("undraftedChunks", () => {
  it("counts a verified chunk with no draftedAt", () => {
    const pending = undraftedChunks([
      chunk(),
      chunk({ id: "chunk-2", draftedAt: null }),
    ]);
    assert.deepEqual(
      pending.map((entry) => entry.id),
      ["chunk-2"],
    );
  });

  it("does not wait for a chunk that never verified", () => {
    assert.deepEqual(
      undraftedChunks([
        chunk({ id: "chunk-2", verifiedAt: null, draftedAt: null }),
      ]),
      [],
    );
  });
});

describe("gateFinalize", () => {
  it("allows a fully drafted source in review", () => {
    const result = gateFinalize({
      source: source(),
      chunks: [chunk(), chunk({ id: "chunk-2", index: 1 })],
      evidenceCount: 4,
    });
    assert.equal(result.ok, true);
    assert.equal(result.ok === true && result.chunks, 2);
  });

  it("refuses a source that is still scanning", () => {
    const result = gateFinalize({
      source: source({ status: "SCANNING" }),
      chunks: [chunk()],
      evidenceCount: 4,
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "SOURCE_BUSY");
  });

  it("refuses a source with no verified duration", () => {
    const result = gateFinalize({
      source: source({ durationSec: null }),
      chunks: [chunk()],
      evidenceCount: 4,
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "SOURCE_DURATION_UNKNOWN");
  });

  it("refuses an invalid clip window", () => {
    const result = gateFinalize({
      source: source({ minClipSec: 60, maxClipSec: 30 }),
      chunks: [chunk()],
      evidenceCount: 4,
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "INVALID_SOURCE");
  });

  it("refuses a per-chunk cap above the product ceiling", () => {
    const result = gateFinalize({
      source: source({ maxPerChunk: 4 }),
      chunks: [chunk()],
      evidenceCount: 4,
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "INVALID_SOURCE");
  });

  it("refuses a source with no chunks", () => {
    const result = gateFinalize({
      source: source(),
      chunks: [],
      evidenceCount: 0,
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "NO_CHUNKS");
  });

  it("refuses while a verified chunk still owes a draft, and names it", () => {
    const result = gateFinalize({
      source: source(),
      chunks: [chunk(), chunk({ id: "chunk-2", index: 1, draftedAt: null })],
      evidenceCount: 4,
    });
    assert.equal(result.ok, false);
    if (result.ok === false) {
      assert.equal(result.code, "CHUNKS_PENDING");
      assert.deepEqual(result.pendingChunkIds, ["chunk-2"]);
    }
  });

  it("refuses an empty evidence set", () => {
    const result = gateFinalize({
      source: source(),
      chunks: [chunk()],
      evidenceCount: 0,
    });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.code, "NO_EVIDENCE");
  });

  it("accepts every status whose completed work is stable", () => {
    for (const status of FINALIZE_READY_STATUSES) {
      const result = gateFinalize({
        source: source({ status }),
        chunks: [chunk()],
        evidenceCount: 2,
      });
      assert.equal(result.ok, true, `expected ${status} to be finalizable`);
    }
  });
});
