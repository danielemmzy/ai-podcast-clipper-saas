import test from "node:test";
import assert from "node:assert/strict";

import {
  canComplete,
  claimForScan,
  completeChunk,
  DEFAULT_STALE_MS,
  idempotencyKey,
  isFailed,
  isStuck,
  isTerminal,
  reconcile,
  retryDelayMs,
} from "../../src/lib/pipeline/chunk-state.ts";
import type { ChunkRecord, ChunkStatus } from "../../src/lib/pipeline/chunk-state.ts";

const NOW = 1_700_000_000_000;

function chunk(overrides: Partial<ChunkRecord> = {}): ChunkRecord {
  return {
    id: "chunk-1",
    status: "PENDING",
    attempts: 0,
    maxAttempts: 3,
    startedAt: null,
    audioKey: null,
    transcriptKey: null,
    transcriptHash: null,
    wordCount: null,
    audioDurationSec: null,
    expectedDurationSec: 630,
    verifiedAt: null,
    ...overrides,
  };
}

function complete(overrides: Partial<ChunkRecord> = {}): ChunkRecord {
  return chunk({
    status: "CANDIDATES",
    attempts: 1,
    startedAt: NOW - 60_000,
    audioKey: "audio/chunk-1.flac",
    transcriptKey: "transcript/chunk-1.json",
    transcriptHash: "sha256:abc",
    wordCount: 1_340,
    audioDurationSec: 630,
    verifiedAt: NOW - 30_000,
    ...overrides,
  });
}

test("a pending chunk can be claimed exactly once", () => {
  const first = claimForScan(chunk(), NOW);
  assert.equal(first.ok, true);
  assert.ok(first.ok);
  assert.equal(first.chunk.status, "FETCHING");
  assert.equal(first.chunk.attempts, 1);
  assert.equal(first.chunk.startedAt, NOW);

  const second = claimForScan(first.chunk, NOW + 1_000);
  assert.equal(second.ok, false);
  assert.ok(!second.ok);
  assert.equal(second.reason, "busy");
});

test("a failed chunk can be reclaimed until attempts run out", () => {
  const failed = chunk({ status: "FAILED", attempts: 1, startedAt: NOW - 5_000 });
  const retry = claimForScan(failed, NOW);
  assert.equal(retry.ok, true);
  assert.ok(retry.ok);
  assert.equal(retry.chunk.attempts, 2);

  const exhausted = chunk({
    status: "FAILED",
    attempts: 3,
    startedAt: NOW - 5_000,
  });
  const blocked = claimForScan(exhausted, NOW);
  assert.equal(blocked.ok, false);
  assert.ok(!blocked.ok);
  assert.equal(blocked.reason, "exhausted");
});

test("terminal chunks are never reclaimed", () => {
  for (const status of ["COMPLETED", "SKIPPED"] as ChunkStatus[]) {
    const result = claimForScan(chunk({ status }), NOW);
    assert.equal(result.ok, false);
    assert.ok(!result.ok);
    assert.equal(result.reason, "terminal");
  }
});

test("a stuck in-flight chunk is reclaimed after the stale window", () => {
  const inflight = chunk({
    status: "TRANSCRIBING",
    attempts: 1,
    startedAt: NOW - DEFAULT_STALE_MS - 1,
  });
  assert.equal(isStuck(inflight, NOW), true);

  const reclaimed = claimForScan(inflight, NOW);
  assert.equal(reclaimed.ok, true);
  assert.ok(reclaimed.ok);
  assert.equal(reclaimed.chunk.attempts, 2);
});

test("a fresh in-flight chunk is left alone", () => {
  const inflight = chunk({
    status: "ANALYSING",
    attempts: 1,
    startedAt: NOW - 1_000,
  });
  assert.equal(isStuck(inflight, NOW), false);
  const result = claimForScan(inflight, NOW);
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, "busy");
});

test("completion is blocked until every artefact exists", () => {
  const missingAudio = canComplete(complete({ audioKey: null }));
  assert.equal(missingAudio.ok, false);
  assert.deepEqual(missingAudio.missing, ["audio"]);

  const missingTranscript = canComplete(complete({ transcriptKey: null }));
  assert.deepEqual(missingTranscript.missing, ["transcript"]);

  const missingHash = canComplete(complete({ transcriptHash: "" }));
  assert.deepEqual(missingHash.missing, ["transcriptHash"]);

  const emptyTranscript = canComplete(complete({ wordCount: 0 }));
  assert.deepEqual(emptyTranscript.missing, ["wordCount"]);

  const unverified = canComplete(complete({ verifiedAt: null }));
  assert.deepEqual(unverified.missing, ["verification"]);
});

test("a duration mismatch blocks completion", () => {
  const mismatch = canComplete(
    complete({ audioDurationSec: 600, expectedDurationSec: 630 }),
  );
  assert.equal(mismatch.ok, false);
  assert.deepEqual(mismatch.missing, ["audioDurationMismatch"]);

  const withinTolerance = canComplete(
    complete({ audioDurationSec: 629, expectedDurationSec: 630 }),
  );
  assert.equal(withinTolerance.ok, true);
});

test("completeChunk refuses partial work and accepts verified work", () => {
  const refused = completeChunk(complete({ transcriptKey: null }), NOW);
  assert.equal(refused.ok, false);
  assert.ok(!refused.ok);
  assert.deepEqual(refused.missing, ["transcript"]);

  const accepted = completeChunk(complete(), NOW);
  assert.equal(accepted.ok, true);
  assert.ok(accepted.ok);
  assert.equal(accepted.chunk.status, "COMPLETED");
});

test("replaying a completion is a no-op", () => {
  const done = complete({ status: "COMPLETED" });
  const replay = completeChunk(done, NOW);
  assert.equal(replay.ok, true);
  assert.ok(replay.ok);
  assert.equal(replay.chunk, done);
});

test("the idempotency key is stable per attempt and changes on retry", () => {
  assert.equal(idempotencyKey(chunk({ attempts: 1 })), "chunk-1:1");
  assert.equal(idempotencyKey(chunk({ attempts: 1 })), "chunk-1:1");
  assert.notEqual(
    idempotencyKey(chunk({ attempts: 1 })),
    idempotencyKey(chunk({ attempts: 2 })),
  );
});

test("retry backoff grows and is capped", () => {
  assert.equal(retryDelayMs(1), 30_000);
  assert.equal(retryDelayMs(2), 120_000);
  assert.equal(retryDelayMs(3), 480_000);
  assert.equal(retryDelayMs(10), 15 * 60 * 1_000);
});

test("reconcile separates requeue, exhausted and active work", () => {
  const chunks: ChunkRecord[] = [
    chunk({ id: "done", status: "COMPLETED" }),
    chunk({
      id: "stuck",
      status: "TRANSCRIBING",
      attempts: 1,
      startedAt: NOW - DEFAULT_STALE_MS - 1,
    }),
    chunk({
      id: "stuck-dry",
      status: "FETCHING",
      attempts: 3,
      startedAt: NOW - DEFAULT_STALE_MS - 1,
    }),
    chunk({ id: "active", status: "ANALYSING", attempts: 1, startedAt: NOW - 1_000 }),
    chunk({ id: "untouched", status: "PENDING" }),
  ];

  const result = reconcile(chunks, NOW);
  assert.deepEqual(result.requeue, ["stuck"]);
  assert.deepEqual(result.exhausted, ["stuck-dry"]);
  assert.deepEqual(result.active, ["active"]);
});

test("reconciling an empty set is safe", () => {
  assert.deepEqual(reconcile([], NOW), {
    requeue: [],
    exhausted: [],
    active: [],
  });
});

test("terminal detection matches the declared list", () => {
  assert.equal(isTerminal("COMPLETED"), true);
  assert.equal(isTerminal("SKIPPED"), true);
  assert.equal(isTerminal("FAILED"), false);
  assert.equal(isTerminal("PENDING"), false);
  assert.equal(isTerminal("TRANSCRIBING"), false);

  assert.equal(isFailed("FAILED"), true);
  assert.equal(isFailed("COMPLETED"), false);
});
