import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import {
  MAX_RENDER_ERROR_CHARS,
  RenderCompletionError,
  assertCompletionProof,
  createPrismaRenderJobStore,
} from "../../src/server/render-job-store.ts";

const NOW = 1_700_000_000_000;

interface Call {
  where: Record<string, unknown>;
  data: Record<string, unknown>;
}

class FakeRenderJobTable {
  updates: Call[] = [];
  updateCount = 1;

  async updateMany(call: Call): Promise<{ count: number }> {
    this.updates.push(call);
    return { count: this.updateCount };
  }
}

function setup(): {
  table: FakeRenderJobTable;
  store: ReturnType<typeof createPrismaRenderJobStore>;
} {
  const table = new FakeRenderJobTable();
  const store = createPrismaRenderJobStore({
    renderJob: table,
  } as unknown as PrismaClient);
  return { table, store };
}

const PROOF = {
  outputKey: "clips/job-1.mp4",
  durationSec: 30.02,
  width: 1080,
  height: 1920,
};

/* ------------------------------------------------------------------ begin */

test("begin claims a queued or failed job and counts the attempt", async () => {
  const { table, store } = setup();

  assert.equal(await store.begin("job-1", NOW), true);

  const call = table.updates[0]!;
  assert.deepEqual(call.where, { id: "job-1", status: { in: ["QUEUED", "FAILED"] } });
  assert.equal(call.data.status, "RENDERING");
  assert.deepEqual(call.data.attempts, { increment: 1 });
  assert.deepEqual(call.data.startedAt, new Date(NOW));
  assert.equal(call.data.error, null, "a retry clears the previous message");
});

test("begin loses the race when another worker already moved the job", async () => {
  const { table, store } = setup();
  table.updateCount = 0;

  assert.equal(await store.begin("job-1", NOW), false);
});

/* --------------------------------------------------------------- complete */

test("a completion without a verified output key is refused before the database", async () => {
  const { table, store } = setup();

  await assert.rejects(
    () => store.complete("job-1", { ...PROOF, outputKey: "  " }, NOW),
    (error: unknown) =>
      error instanceof RenderCompletionError &&
      /outputKey is empty/.test(error.message),
  );

  assert.equal(table.updates.length, 0);
});

test("a completion with an impossible duration or size is refused", () => {
  assert.throws(() => assertCompletionProof({ ...PROOF, durationSec: 0 }), RenderCompletionError);
  assert.throws(
    () => assertCompletionProof({ ...PROOF, durationSec: Number.NaN }),
    RenderCompletionError,
  );
  assert.throws(() => assertCompletionProof({ ...PROOF, width: 0 }), RenderCompletionError);
  assert.throws(() => assertCompletionProof({ ...PROOF, height: 1919.5 }), RenderCompletionError);
  assert.doesNotThrow(() => assertCompletionProof(PROOF));
});

test("complete writes DONE and every verified field in one conditional update", async () => {
  const { table, store } = setup();

  assert.equal(await store.complete("job-1", PROOF, NOW), true);

  const call = table.updates[0]!;
  assert.deepEqual(call.where, { id: "job-1", status: "RENDERING" });
  assert.equal(call.data.status, "DONE");
  assert.equal(call.data.outputKey, PROOF.outputKey);
  assert.equal(call.data.durationSec, PROOF.durationSec);
  assert.equal(call.data.width, PROOF.width);
  assert.equal(call.data.height, PROOF.height);
  assert.deepEqual(call.data.completedAt, new Date(NOW));
  assert.equal(call.data.error, null);
});

test("a completion that arrives after the job moved is refused, not overwritten", async () => {
  const { table, store } = setup();
  table.updateCount = 0;

  assert.equal(await store.complete("job-1", PROOF, NOW), false);
});

/* ------------------------------------------------------------------- fail */

test("fail only reopens a job that is not already done, and keeps the message", async () => {
  const { table, store } = setup();

  assert.equal(await store.fail("job-1", "ffmpeg exited 1", NOW), true);

  const call = table.updates[0]!;
  assert.deepEqual(call.where, { id: "job-1", status: { in: ["QUEUED", "RENDERING"] } });
  assert.equal(call.data.status, "FAILED");
  assert.equal(call.data.error, "ffmpeg exited 1");
  assert.deepEqual(call.data.completedAt, new Date(NOW));
});

test("a hostile error is truncated before it reaches the column", async () => {
  const { table, store } = setup();

  await store.fail("job-1", "x".repeat(MAX_RENDER_ERROR_CHARS + 5_000), NOW);

  const stored = table.updates[0]!.data.error;
  assert.equal(typeof stored, "string");
  assert.ok((stored as string).length <= MAX_RENDER_ERROR_CHARS + 40);
  assert.match(stored as string, /truncated/);
});
