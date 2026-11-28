import test from "node:test";
import assert from "node:assert/strict";

import {
  nextQueued,
  planQueueStep,
  queueSummary,
  staleRenderingIds,
} from "../../src/lib/pipeline/render-queue.ts";
import type { QueueJob } from "../../src/lib/pipeline/render-queue.ts";
import { DISK_BUDGET } from "../../src/lib/pipeline/disk.ts";

const ROOMY = 4 * 1024 * 1024 * 1024;

function job(overrides: Partial<QueueJob> = {}): QueueJob {
  return {
    id: "job-1",
    status: "QUEUED",
    attempts: 0,
    createdAt: 1_000,
    startedAt: null,
    candidateId: "candidate-1",
    sourceId: "source-1",
    startSec: 100,
    endSec: 130,
    ...overrides,
  };
}

/* ---------------------------------------------------------------- ordering */

test("the oldest queued job goes first, with a stable id tie-break", () => {
  const jobs = [
    job({ id: "later", createdAt: 2_000 }),
    job({ id: "b", createdAt: 1_000 }),
    job({ id: "a", createdAt: 1_000 }),
  ];

  assert.equal(nextQueued(jobs)?.id, "a");
});

test("done and rendering jobs are not runnable", () => {
  const jobs = [
    job({ id: "done", status: "DONE" }),
    job({ id: "busy", status: "RENDERING" }),
  ];

  assert.equal(nextQueued(jobs), null);
});

test("a recovered job that already has an attempt is still runnable", () => {
  // `begin` increments attempts, so a crash leaves attempts=1 behind. Recovery
  // puts the row back to QUEUED; refusing it here would strand the clip.
  const recovered = job({ attempts: 1, startedAt: 5_000 });

  assert.equal(nextQueued([recovered])?.id, "job-1");
});

test("an inverted window is never queued for render", () => {
  assert.equal(nextQueued([job({ startSec: 200, endSec: 100 })]), null);
});

/* ------------------------------------------------------------------- step */

test("no jobs is idle, not an error", () => {
  assert.deepEqual(planQueueStep({ jobs: [], freeBytes: ROOMY, now: 5_000 }), {
    kind: "idle",
  });
});

test("a short disk pauses without claiming the job", () => {
  const step = planQueueStep({
    jobs: [job()],
    freeBytes: DISK_BUDGET.renderWorkingSet,
    now: 5_000,
  });

  assert.equal(step.kind, "pause");
  if (step.kind !== "pause") return;
  assert.equal(step.code, "DISK");
  assert.match(step.message, /stays queued/);
});

test("enough disk selects the job for render", () => {
  const step = planQueueStep({ jobs: [job()], freeBytes: ROOMY, now: 5_000 });

  assert.equal(step.kind, "render");
  if (step.kind !== "render") return;
  assert.equal(step.job.id, "job-1");
});

/* ------------------------------------------------------------------ stale */

test("a RENDERING row older than the stale window is recoverable", () => {
  const now = 60 * 60_000;
  const jobs = [
    job({ id: "old", status: "RENDERING", startedAt: now - 20 * 60_000 }),
    job({ id: "fresh", status: "RENDERING", startedAt: now - 60_000 }),
    job({ id: "unknown", status: "RENDERING", startedAt: null }),
  ];

  assert.deepEqual(staleRenderingIds(jobs, now), ["old", "unknown"]);
});

test("stale recovery refuses invalid clocks", () => {
  assert.throws(() => staleRenderingIds([], Number.NaN), RangeError);
  assert.throws(() => staleRenderingIds([], 1, -1), RangeError);
});

/* ---------------------------------------------------------------- summary */

test("the summary counts every state and reports runnability", () => {
  const summary = queueSummary([
    job({ id: "q1" }),
    job({ id: "q2" }),
    job({ id: "r", status: "RENDERING" }),
    job({ id: "d", status: "DONE" }),
    job({ id: "f", status: "FAILED" }),
  ]);

  assert.deepEqual(summary, {
    queued: 2,
    rendering: 1,
    done: 1,
    failed: 1,
    runnable: true,
  });
});
