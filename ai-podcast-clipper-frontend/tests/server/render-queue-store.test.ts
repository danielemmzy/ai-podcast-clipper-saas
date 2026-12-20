import test from "node:test";
import assert from "node:assert/strict";

import type { PrismaClient } from "@prisma/client";

import {
  createPrismaRenderQueueStore,
  queuedAtFromId,
} from "../../src/server/render-queue-store.ts";
import { RenderCompletionError } from "../../src/server/render-job-store.ts";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

function candidateRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-1",
    status: "APPROVED",
    startSec: 100,
    endSec: 130,
    userStartSec: null,
    userEndSec: null,
    sourceId: "source-1",
    ...overrides,
  };
}

function queueDb(options: {
  candidate?: Record<string, unknown> | null;
  claimed?: number;
  jobId?: string;
  /** The status a competing writer left behind when the claim lost. */
  afterClaimStatus?: string;
}) {
  const calls = {
    updates: [] as unknown[],
    created: [] as unknown[],
    jobUpdates: [] as unknown[],
  };
  const candidate =
    options.candidate === undefined ? candidateRow() : options.candidate;
  const db = {
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(this);
    },
    candidate: {
      async findFirst() {
        return candidate;
      },
      async updateMany(call: unknown) {
        calls.updates.push(call);
        return { count: options.claimed ?? 1 };
      },
      async findUnique() {
        // Only reached when the claim lost; it reports what the winner wrote.
        return { status: options.afterClaimStatus ?? "RENDERED" };
      },
    },
    renderJob: {
      async create(call: unknown) {
        calls.created.push(call);
        return { id: options.jobId ?? "job-1" };
      },
      async updateMany(call: unknown) {
        calls.jobUpdates.push(call);
        return { count: 1 };
      },
      async findUnique() {
        return { candidateId: "candidate-1" };
      },
    },
  } as unknown as PrismaClient;
  return { db, calls };
}

/* ---------------------------------------------------------------- enqueue */

test("enqueueing an approved candidate consumes approval and creates one job", async () => {
  const { db, calls } = queueDb({});
  const store = createPrismaRenderQueueStore(db);

  const result = await store.enqueueApproved({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.jobId, "job-1");
  assert.equal(result.startSec, 100);
  assert.deepEqual(calls.updates[0], {
    where: { id: "candidate-1", status: "APPROVED" },
    data: { status: "RENDERED" },
  });
  assert.deepEqual(calls.created[0], {
    data: { candidateId: "candidate-1", status: "QUEUED" },
    select: { id: true },
  });
});

test("a proposed candidate is refused before a job exists", async () => {
  const { db, calls } = queueDb({
    candidate: candidateRow({ status: "PROPOSED" }),
  });
  const store = createPrismaRenderQueueStore(db);

  const result = await store.enqueueApproved({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "NOT_APPROVED");
  assert.equal(calls.updates.length, 0);
  assert.equal(calls.created.length, 0);
});

test("a consumed approval cannot be queued again", async () => {
  const { db, calls } = queueDb({ claimed: 0 });
  const store = createPrismaRenderQueueStore(db);

  const result = await store.enqueueApproved({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "ALREADY_CONSUMED");
  assert.equal(calls.created.length, 0);
});

test("an approval invalidated by an edit before the claim is not queued", async () => {
  // An edit reset the approved row to proposed between the read and the claim.
  // The refusal names the real cause instead of blaming another render.
  const { db, calls } = queueDb({ claimed: 0, afterClaimStatus: "PROPOSED" });
  const store = createPrismaRenderQueueStore(db);

  const result = await store.enqueueApproved({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "NOT_APPROVED");
  assert.match(result.message, /invalidated/);
  assert.equal(calls.created.length, 0);
});

test("an already rendered candidate reports the spent approval", async () => {
  const { db } = queueDb({
    candidate: candidateRow({ status: "RENDERED" }),
  });
  const store = createPrismaRenderQueueStore(db);

  const result = await store.enqueueApproved({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "ALREADY_CONSUMED");
});

test("a missing candidate is not queued", async () => {
  const { db } = queueDb({ candidate: null });
  const store = createPrismaRenderQueueStore(db);

  const result = await store.enqueueApproved({
    candidateId: "candidate-1",
    userId: "user-1",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "CANDIDATE_NOT_FOUND");
});

/* ------------------------------------------------------------------- list */

/** A cuid v1 whose first eight base-36 chars are `NOW`. */
const QUEUED_ID = `c${NOW.toString(36).padStart(8, "0")}job0001`;

test("queue rows expose effective bounds and derive FIFO time from the cuid", async () => {
  const queries: unknown[] = [];
  const db = {
    renderJob: {
      async findMany(call: unknown) {
        queries.push(call);
        return [
          {
            id: QUEUED_ID,
            status: "QUEUED",
            attempts: 0,
            startedAt: null,
            candidateId: "candidate-1",
            candidate: {
              sourceId: "source-1",
              startSec: 100,
              endSec: 130,
              userStartSec: 99.8,
              userEndSec: 130.4,
            },
          },
        ];
      },
    },
  } as unknown as PrismaClient;
  const store = createPrismaRenderQueueStore(db);

  const jobs = await store.list(10);

  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.startSec, 99.8);
  assert.equal(jobs[0]?.endSec, 130.4);
  assert.equal(jobs[0]?.createdAt, NOW);
  assert.equal(jobs[0]?.sourceId, "source-1");
  assert.deepEqual((queries[0] as { orderBy: unknown }).orderBy, {
    id: "asc",
  });
});

test("a user-scoped list filters by the candidate owner", async () => {
  const queries: unknown[] = [];
  const db = {
    renderJob: {
      async findMany(call: unknown) {
        queries.push(call);
        return [];
      },
    },
  } as unknown as PrismaClient;
  const store = createPrismaRenderQueueStore(db);

  await store.list(10, "user-owner");

  assert.deepEqual((queries[0] as { where: unknown }).where, {
    status: { in: ["QUEUED", "RENDERING"] },
    candidate: { source: { userId: "user-owner" } },
  });
});

test("a non-cuid id falls back to epoch zero for the planner tie-break", async () => {
  const db = {
    renderJob: {
      async findMany() {
        return [
          {
            id: "job-1",
            status: "QUEUED",
            attempts: 0,
            startedAt: null,
            candidateId: "candidate-1",
            candidate: {
              sourceId: "source-1",
              startSec: 0,
              endSec: 30,
              userStartSec: null,
              userEndSec: null,
            },
          },
        ];
      },
    },
  } as unknown as PrismaClient;
  const store = createPrismaRenderQueueStore(db);

  const jobs = await store.list(10);

  assert.equal(jobs[0]?.createdAt, 0);
  assert.equal(queuedAtFromId("job-1"), 0);
  assert.equal(queuedAtFromId(QUEUED_ID), NOW);
});

/* -------------------------------------------------------------- transitions */

test("begin only claims a queued job and increments attempts", async () => {
  const { db, calls } = queueDb({});
  const store = createPrismaRenderQueueStore(db);

  assert.equal(await store.begin("job-1", NOW), true);
  assert.deepEqual(calls.jobUpdates[0], {
    where: { id: "job-1", status: "QUEUED" },
    data: {
      status: "RENDERING",
      attempts: { increment: 1 },
      startedAt: new Date(NOW),
      error: null,
    },
  });
});

test("complete refuses an unverified proof before writing DONE", async () => {
  const { db, calls } = queueDb({});
  const store = createPrismaRenderQueueStore(db);

  await assert.rejects(
    () =>
      store.complete(
        "job-1",
        { outputKey: "", durationSec: 0, width: 1080, height: 1920 },
        NOW,
      ),
    RenderCompletionError,
  );
  assert.equal(calls.jobUpdates.length, 0);
});

test("complete records the verified facts", async () => {
  const { db, calls } = queueDb({});
  const store = createPrismaRenderQueueStore(db);

  assert.equal(
    await store.complete(
      "job-1",
      {
        outputKey: "clips/candidate-1.mp4",
        durationSec: 30,
        width: 1080,
        height: 1920,
      },
      NOW,
    ),
    true,
  );
  const call = calls.jobUpdates[0] as { data: Record<string, unknown> };
  assert.equal(call.data.status, "DONE");
  assert.equal(call.data.outputKey, "clips/candidate-1.mp4");
});

test("fail marks the job and the candidate, so a retry needs re-approval", async () => {
  const { db, calls } = queueDb({});
  const store = createPrismaRenderQueueStore(db);

  assert.equal(await store.fail("job-1", "font missing", NOW), true);

  const jobCall = calls.jobUpdates[0] as {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  };
  assert.deepEqual(jobCall.where, {
    id: "job-1",
    status: { in: ["QUEUED", "RENDERING"] },
  });
  assert.equal(jobCall.data.status, "FAILED");
  assert.equal(jobCall.data.error, "font missing");
});

test("recoverStale requeues only the supplied ids", async () => {
  const updates: unknown[] = [];
  const db = {
    renderJob: {
      async updateMany(call: unknown) {
        updates.push(call);
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;
  const store = createPrismaRenderQueueStore(db);

  assert.equal(await store.recoverStale(["job-1"], NOW), 1);
  assert.deepEqual(updates[0], {
    where: { id: { in: ["job-1"] }, status: "RENDERING" },
    data: {
      status: "QUEUED",
      error: "Recovered: the previous render process stopped mid-job.",
    },
  });
});
