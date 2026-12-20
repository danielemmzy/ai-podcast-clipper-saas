import test from "node:test";
import assert from "node:assert/strict";

import type { QueueJob } from "../../src/lib/pipeline/render-queue.ts";
import {
  QueueSourceError,
  drainQueue,
  runQueueOnce,
} from "../../src/server/render-queue-runner.ts";
import type {
  QueueRunnerDeps,
  QueueRunnerStore,
} from "../../src/server/render-queue-runner.ts";

const ROOMY = 4 * 1024 * 1024 * 1024;
const NOW = 10_000;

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

interface Calls {
  recovered: { ids: readonly string[]; now: number }[];
  begun: string[];
  completed: { id: string; proof: unknown; now: number }[];
  failed: { id: string; message: string; now: number }[];
  resolved: string[];
  rendered: string[];
  uploaded: string[];
}

function harness(options: {
  jobs: QueueJob[];
  afterRecovery?: QueueJob[];
  begin?: boolean;
  sourceError?: Error;
  renderError?: Error;
  uploadError?: Error;
  complete?: boolean;
  completeError?: Error;
}) {
  const calls: Calls = {
    recovered: [],
    begun: [],
    completed: [],
    failed: [],
    resolved: [],
    rendered: [],
    uploaded: [],
  };

  let listed = 0;
  const store: QueueRunnerStore = {
    async list() {
      listed += 1;
      return listed === 1
        ? options.jobs
        : (options.afterRecovery ?? options.jobs);
    },
    async recoverStale(ids, now) {
      calls.recovered.push({ ids, now });
      return ids.length;
    },
    async nextJob() {
      return options.jobs[0] ?? null;
    },
    async begin(id) {
      calls.begun.push(id);
      return options.begin ?? true;
    },
    async complete(id, proof, now) {
      if (options.completeError) throw options.completeError;
      calls.completed.push({ id, proof, now });
      return options.complete ?? true;
    },
    async fail(id, message, now) {
      calls.failed.push({ id, message, now });
      return true;
    },
  };

  const deps: QueueRunnerDeps = {
    store,
    source: {
      async resolve(target) {
        calls.resolved.push(target.id);
        if (options.sourceError) throw options.sourceError;
        return { sourcePath: "https://example.test/source.mp4" };
      },
    },
    renderer: {
      async render(target) {
        calls.rendered.push(target.id);
        if (options.renderError) throw options.renderError;
        return {
          outputPath: "C:/tmp/render/clip.mp4",
          durationSec: 30,
          width: 1080,
          height: 1920,
          bytes: 1_000,
        };
      },
    },
    uploader: {
      async upload(target) {
        calls.uploaded.push(target.id);
        if (options.uploadError) throw options.uploadError;
        return {
          outputKey: "clips/candidate-1.mp4",
          durationSec: 30,
          width: 1080,
          height: 1920,
        };
      },
    },
    freeBytes: () => ROOMY,
    now: () => NOW,
  };

  return { deps, calls };
}

/* --------------------------------------------------------------- success */

test("a queued job renders, uploads and completes in order", async () => {
  const { deps, calls } = harness({ jobs: [job()] });

  const result = await runQueueOnce(deps);

  assert.deepEqual(result, { kind: "rendered", jobId: "job-1" });
  assert.deepEqual(calls.begun, ["job-1"]);
  assert.deepEqual(calls.resolved, ["job-1"]);
  assert.deepEqual(calls.rendered, ["job-1"]);
  assert.deepEqual(calls.uploaded, ["job-1"]);
  assert.equal(calls.completed.length, 1);
  assert.deepEqual(calls.completed[0]?.proof, {
    outputKey: "clips/candidate-1.mp4",
    durationSec: 30,
    width: 1080,
    height: 1920,
  });
  assert.equal(calls.failed.length, 0);
});

test("an empty queue is idle and touches nothing", async () => {
  const { deps, calls } = harness({ jobs: [] });

  assert.deepEqual(await runQueueOnce(deps), { kind: "idle" });
  assert.deepEqual(calls.begun, []);
});

test("a short disk pauses before claiming the job", async () => {
  const { deps, calls } = harness({ jobs: [job()] });
  deps.freeBytes = () => 0;

  const result = await runQueueOnce(deps);

  assert.equal(result.kind, "paused");
  assert.deepEqual(calls.begun, []);
  assert.deepEqual(calls.resolved, []);
});

test("a lost claim is skipped, not retried in the same tick", async () => {
  const { deps, calls } = harness({ jobs: [job()], begin: false });

  assert.deepEqual(await runQueueOnce(deps), {
    kind: "skipped",
    jobId: "job-1",
  });
  assert.deepEqual(calls.rendered, []);
});

/* --------------------------------------------------------------- failures */

test("a source refusal fails the job with its code", async () => {
  const { deps, calls } = harness({
    jobs: [job()],
    sourceError: new QueueSourceError(
      "UNSUPPORTED_SOURCE",
      "URL sources need yt-dlp approval (O-05).",
    ),
  });

  const result = await runQueueOnce(deps);

  assert.equal(result.kind, "failed");
  if (result.kind !== "failed") return;
  assert.match(result.message, /UNSUPPORTED_SOURCE/);
  assert.equal(calls.failed.length, 1);
  assert.equal(calls.rendered.length, 0);
  assert.equal(calls.uploaded.length, 0);
});

test("a render failure is recorded and the output is not uploaded", async () => {
  const { deps, calls } = harness({
    jobs: [job()],
    renderError: new Error("font missing"),
  });

  const result = await runQueueOnce(deps);

  assert.equal(result.kind, "failed");
  assert.match(calls.failed[0]?.message ?? "", /font missing/);
  assert.equal(calls.uploaded.length, 0);
  assert.equal(calls.completed.length, 0);
});

test("an upload failure leaves the job failed rather than done", async () => {
  const { deps, calls } = harness({
    jobs: [job()],
    uploadError: new Error("B2 unavailable"),
  });

  const result = await runQueueOnce(deps);

  assert.equal(result.kind, "failed");
  assert.equal(calls.completed.length, 0);
  assert.match(calls.failed[0]?.message ?? "", /B2 unavailable/);
});

test("a storage error with a signed URL is redacted before it is stored or returned", async () => {
  const { deps, calls } = harness({
    jobs: [job()],
    uploadError: new Error(
      "PUT https://bucket.example/key?X-Amz-Signature=topsecret failed with Bearer secret-token",
    ),
  });

  const result = await runQueueOnce(deps);

  assert.equal(result.kind, "failed");
  if (result.kind !== "failed") return;
  assert.doesNotMatch(result.message, /topsecret|secret-token/);
  assert.doesNotMatch(calls.failed[0]?.message ?? "", /topsecret|secret-token/);
  assert.match(result.message, /\[redacted\]/);
});

test("a thrown completion error fails the job and never reports rendered", async () => {
  const { deps, calls } = harness({
    jobs: [job()],
    completeError: new Error("database connection lost after upload"),
  });

  const result = await runQueueOnce(deps);

  assert.equal(result.kind, "failed");
  assert.equal(calls.uploaded.length, 1);
  assert.equal(calls.completed.length, 0);
  assert.equal(calls.failed.length, 1);
});

test("a completion that loses its race is reported, not counted as success", async () => {
  const { deps } = harness({ jobs: [job()], complete: false });

  const result = await runQueueOnce(deps);

  assert.equal(result.kind, "failed");
  if (result.kind !== "failed") return;
  assert.match(result.message, /no longer RENDERING/);
});

/* ---------------------------------------------------------------- recovery */

test("a stale RENDERING row is requeued and then rendered", async () => {
  const stale = job({ status: "RENDERING", startedAt: NOW - 60 * 60_000 });
  const { deps, calls } = harness({
    jobs: [stale],
    // The crash already incremented attempts; recovery must not refuse it.
    afterRecovery: [job({ id: "job-1", attempts: 1, startedAt: NOW })],
  });

  const result = await runQueueOnce(deps);

  assert.equal(result.kind, "rendered");
  assert.deepEqual(calls.recovered[0]?.ids, ["job-1"]);
  assert.deepEqual(calls.begun, ["job-1"]);
});

/* ------------------------------------------------------------------ drain */

test("drain stops at the first failure instead of burning every approval", async () => {
  const { deps, calls } = harness({
    jobs: [job({ id: "job-1" }), job({ id: "job-2", createdAt: 2_000 })],
    renderError: new Error("tools missing"),
  });

  const results = await drainQueue(deps, 10);

  assert.equal(results.length, 1);
  assert.equal(results[0]?.kind, "failed");
  assert.deepEqual(calls.begun, ["job-1"]);
});

test("drain processes jobs until the queue is empty", async () => {
  const jobs = [job({ id: "job-1" }), job({ id: "job-2", createdAt: 2_000 })];
  const { deps } = harness({ jobs });

  deps.store.list = async () => jobs.map((entry) => ({ ...entry }));
  deps.store.begin = async (id) => {
    const target = jobs.find((entry) => entry.id === id);
    if (target === undefined || target.status !== "QUEUED") return false;
    target.status = "RENDERING";
    return true;
  };
  deps.store.complete = async (id) => {
    const target = jobs.find((entry) => entry.id === id);
    if (target === undefined || target.status !== "RENDERING") return false;
    target.status = "DONE";
    return true;
  };

  const results = await drainQueue(deps, 5);

  assert.equal(
    results.filter((result) => result.kind === "rendered").length,
    2,
  );
  assert.deepEqual(
    jobs.map((entry) => entry.status),
    ["DONE", "DONE"],
  );
});

test("drain refuses a nonsensical bound", async () => {
  const { deps } = harness({ jobs: [] });
  await assert.rejects(() => drainQueue(deps, 0), RangeError);
});
