import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import { createPrismaChunkStore } from "../../src/server/chunk-store.ts";
import {
  DEFAULT_MAX_ATTEMPTS,
  EXHAUSTED_LAST_ERROR,
  retryDelayMs,
} from "../../src/lib/pipeline/chunk-state.ts";
import type { ChunkRecord } from "../../src/lib/pipeline/chunk-state.ts";
import { statusesUpTo } from "../../src/lib/pipeline/scan-run.ts";
import type { StoredChunk } from "../../src/lib/pipeline/scan-run.ts";

const NOW = 1_700_000_000_000;

interface Call {
  where: Record<string, unknown>;
  data: Record<string, unknown>;
}

/**
 * A recording stand-in for `db.chunk`. It does not execute SQL; it proves the
 * adapter's statements are the compare-and-set shapes the concurrency argument
 * depends on. The real database is covered by Prisma's own guarantees, not by
 * this test.
 */
class FakeChunkTable {
  updates: Call[] = [];
  updateCount = 1;
  unique: unknown = null;
  many: unknown[] = [];

  async findUnique(): Promise<unknown> {
    return this.unique;
  }

  async updateMany(call: Call): Promise<{ count: number }> {
    this.updates.push(call);
    return { count: this.updateCount };
  }

  async findMany(): Promise<unknown[]> {
    return this.many;
  }
}

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "chunk-1",
    sourceId: "source-1",
    sectionId: "section-1",
    startSec: 0,
    endSec: 630,
    status: "PENDING",
    attempts: 0,
    runId: null,
    lastError: null,
    audioKey: null,
    audioDurationSec: null,
    audioBytes: null,
    transcriptKey: null,
    transcriptHash: null,
    wordCount: null,
    sceneCount: null,
    rmsPeak: null,
    startedAt: null,
    verifiedAt: null,
    source: { kind: "UPLOAD", url: null },
    ...overrides,
  };
}

function setup(): {
  table: FakeChunkTable;
  store: ReturnType<typeof createPrismaChunkStore>;
} {
  const table = new FakeChunkTable();
  const store = createPrismaChunkStore({
    chunk: table,
  } as unknown as PrismaClient);
  return { table, store };
}

const COMPLETE: ChunkRecord = {
  id: "chunk-1",
  status: "COMPLETED",
  attempts: 1,
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
  startedAt: NOW - 60_000,
  audioKey: "audio/chunk-1.flac",
  audioDurationSec: 630,
  transcriptKey: "transcript/chunk-1.json",
  transcriptHash: "sha256:abc",
  wordCount: 1_200,
  expectedDurationSec: 630,
  verifiedAt: NOW,
};

/* ------------------------------------------------------------------- claim */

test("claim maps the row and writes a compare-and-set on status and attempts", async () => {
  const { table, store } = setup();
  table.unique = row({ startedAt: new Date(NOW - 10_000) });

  const result = await store.claim("chunk-1", NOW);

  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.equal(result.claimed.chunk.status, "FETCHING");
  assert.equal(result.claimed.chunk.attempts, 1);
  assert.equal(result.claimed.chunk.startedAt, NOW);
  assert.equal(result.claimed.chunk.maxAttempts, DEFAULT_MAX_ATTEMPTS);
  assert.equal(result.claimed.chunk.expectedDurationSec, 630);
  assert.deepEqual(result.claimed.slice, {
    sourceId: "source-1",
    sectionId: "section-1",
    startSec: 0,
    endSec: 630,
    sourceKind: "UPLOAD",
    sourceUrl: null,
  });

  assert.equal(table.updates.length, 1);
  const call = table.updates[0]!;
  assert.deepEqual(call.where, {
    id: "chunk-1",
    status: "PENDING",
    attempts: 0,
  });
  assert.equal(call.data.status, "FETCHING");
  assert.equal(call.data.attempts, 1);
  assert.equal(call.data.runId, null, "a new attempt drops the old run id");
});

test("claim loses the race when the conditional update matches nothing", async () => {
  const { table, store } = setup();
  table.unique = row();
  table.updateCount = 0;

  const result = await store.claim("chunk-1", NOW);

  assert.deepEqual(result, { ok: false, reason: "busy" });
});

test("claim refuses terminal, exhausted and unknown chunks", async () => {
  const { table, store } = setup();

  table.unique = row({ status: "COMPLETED" });
  assert.deepEqual(await store.claim("chunk-1", NOW), {
    ok: false,
    reason: "terminal",
  });

  table.unique = row({ status: "FAILED", attempts: DEFAULT_MAX_ATTEMPTS });
  assert.deepEqual(await store.claim("chunk-1", NOW), {
    ok: false,
    reason: "exhausted",
  });

  table.unique = null;
  assert.deepEqual(await store.claim("chunk-1", NOW), {
    ok: false,
    reason: "missing",
  });
});

/* --------------------------------------------------------------- progress */

test("setStage only writes forward, for the owning run", async () => {
  const { table, store } = setup();

  assert.equal(await store.setStage("chunk-1", "run-1", "ANALYSING", NOW), true);

  const call = table.updates[0]!;
  assert.deepEqual(call.where, {
    id: "chunk-1",
    runId: "run-1",
    status: { in: statusesUpTo("ANALYSING") },
  });
  assert.deepEqual(call.data, { status: "ANALYSING" });

  table.updateCount = 0;
  assert.equal(await store.setStage("chunk-1", "run-2", "CANDIDATES", NOW), false);
});

test("setRun binds the run to the attempt that dispatched it", async () => {
  const { table, store } = setup();

  assert.equal(await store.setRun("chunk-1", "run-1", 2), true);
  assert.deepEqual(table.updates[0]!.where, {
    id: "chunk-1",
    attempts: 2,
    status: { notIn: ["COMPLETED", "SKIPPED"] },
  });
  assert.deepEqual(table.updates[0]!.data, { runId: "run-1" });
});

test("release returns a pre-dispatch claim to PENDING without consuming an attempt", async () => {
  const { table, store } = setup();

  assert.equal(await store.release("chunk-1", 1, NOW), true);

  const call = table.updates[0]!;
  assert.deepEqual(call.where, {
    id: "chunk-1",
    attempts: 1,
    // Only an attempt that never recorded a run may be undone.
    runId: null,
    status: { notIn: ["COMPLETED", "SKIPPED"] },
  });
  assert.equal(call.data.status, "PENDING");
  assert.equal(call.data.attempts, 0, "the attempt is refunded");
  assert.equal(call.data.startedAt, null);
  assert.equal(call.data.lastError, null);
});

test("release never undoes an attempt that already has a run", async () => {
  const { table, store } = setup();
  table.updateCount = 0;

  assert.equal(await store.release("chunk-1", 1, NOW), false);
});

/* --------------------------------------------------------------- complete */

test("commitCompleted refuses an incomplete record before touching the database", async () => {
  const { table, store } = setup();

  const result = await store.commitCompleted(
    "chunk-1",
    "run-1",
    { ...COMPLETE, transcriptKey: null },
    NOW,
  );

  assert.equal(result.ok, false);
  assert.ok(result.ok === false && result.reason === "incomplete");
  assert.equal(table.updates.length, 0, "nothing may be written");
});

test("commitCompleted writes every artefact in one conditional update", async () => {
  const { table, store } = setup();

  const result = await store.commitCompleted("chunk-1", "run-1", COMPLETE, NOW);

  assert.deepEqual(result, { ok: true });
  const call = table.updates[0]!;
  assert.deepEqual(call.where, {
    id: "chunk-1",
    runId: "run-1",
    attempts: 1,
    status: { notIn: ["COMPLETED", "SKIPPED"] },
  });
  assert.equal(call.data.status, "COMPLETED");
  assert.equal(call.data.audioKey, "audio/chunk-1.flac");
  assert.equal(call.data.transcriptKey, "transcript/chunk-1.json");
  assert.equal(call.data.transcriptHash, "sha256:abc");
  assert.equal(call.data.wordCount, 1_200);
  assert.equal(call.data.audioDurationSec, 630);
  assert.ok(call.data.completedAt instanceof Date);
  assert.ok(call.data.verifiedAt instanceof Date);
  assert.equal(call.data.lastError, null);
});

test("a completion that lost its run is refused, not overwritten", async () => {
  const { table, store } = setup();
  table.updateCount = 0;

  const result = await store.commitCompleted("chunk-1", "run-old", COMPLETE, NOW);

  assert.deepEqual(result, { ok: false, reason: "superseded" });
});

/* -------------------------------------------------------------- failures */

test("fail keeps startedAt for the backoff clock and never reopens terminal work", async () => {
  const { table, store } = setup();

  assert.equal(await store.fail("chunk-1", "run-1", "worker died", NOW), true);

  const call = table.updates[0]!;
  assert.deepEqual(call.where, {
    id: "chunk-1",
    status: { notIn: ["COMPLETED", "SKIPPED"] },
    runId: "run-1",
  });
  assert.deepEqual(call.data, { status: "FAILED", lastError: "worker died" });
  assert.equal("startedAt" in call.data, false);
});

test("a hostile error message is truncated", async () => {
  const { table, store } = setup();

  await store.fail("chunk-1", null, "x".repeat(5_000), NOW);

  const stored = table.updates[0]!.data.lastError;
  assert.equal(typeof stored, "string");
  assert.ok((stored as string).length <= 1_000);
});

/* -------------------------------------------------------------- reconcile */

test("listNonTerminal maps dates to epoch milliseconds", async () => {
  const { table, store } = setup();
  table.many = [
    row({
      status: "TRANSCRIBING",
      attempts: 1,
      runId: "run-1",
      lastError: "slow",
      startedAt: new Date(NOW - 60_000),
      verifiedAt: new Date(NOW - 30_000),
    }),
  ];

  const stored = await store.listNonTerminal(50);

  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.chunk.startedAt, NOW - 60_000);
  assert.equal(stored[0]!.chunk.verifiedAt, NOW - 30_000);
  assert.equal(stored[0]!.runId, "run-1");
  assert.equal(stored[0]!.lastError, "slow");
});

test("requeue is a compare-and-set on the exact snapshot", async () => {
  const { table, store } = setup();

  const stale: StoredChunk = {
    chunk: {
      ...COMPLETE,
      status: "TRANSCRIBING",
      attempts: 1,
      startedAt: NOW - 16 * 60_000,
      verifiedAt: null,
    },
    runId: "run-old",
    lastError: null,
  };

  const moved = await store.requeue(stale, NOW, "stale");

  assert.equal(moved, true);
  const call = table.updates[0]!;
  assert.deepEqual(call.where, {
    id: "chunk-1",
    status: "TRANSCRIBING",
    attempts: 1,
    startedAt: new Date(NOW - 16 * 60_000),
  });
  assert.equal(call.data.status, "PENDING");
  assert.equal(call.data.runId, null);
  assert.deepEqual(call.data.startedAt, new Date(NOW));
  assert.equal(call.data.lastError, "stale");
});

test("markExhausted writes its marker once and does not repeat", async () => {
  const { table, store } = setup();

  const target: StoredChunk = {
    chunk: {
      ...COMPLETE,
      status: "FAILED",
      attempts: DEFAULT_MAX_ATTEMPTS,
      verifiedAt: null,
    },
    runId: "run-1",
    lastError: "still failing",
  };

  assert.equal(await store.markExhausted(target), true);
  assert.deepEqual(table.updates[0]!.where, {
    id: "chunk-1",
    status: "FAILED",
    attempts: DEFAULT_MAX_ATTEMPTS,
    NOT: { lastError: EXHAUSTED_LAST_ERROR },
  });
  assert.deepEqual(table.updates[0]!.data, {
    status: "FAILED",
    lastError: EXHAUSTED_LAST_ERROR,
  });

  table.updateCount = 0;
  assert.equal(await store.markExhausted(target), false);
});

test("the retry ladder used by the adapter matches the documented backoff", () => {
  assert.equal(retryDelayMs(1), 30_000);
  assert.equal(retryDelayMs(2), 120_000);
  assert.equal(retryDelayMs(3), 480_000);
});
