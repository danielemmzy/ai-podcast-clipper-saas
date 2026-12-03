import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_STALE_MS,
  EXHAUSTED_LAST_ERROR,
} from "../../src/lib/pipeline/chunk-state.ts";
import type { ChunkRecord } from "../../src/lib/pipeline/chunk-state.ts";
import { runReconcile } from "../../src/lib/pipeline/scan-run.ts";
import type { ReconcileReport } from "../../src/lib/pipeline/scan-run.ts";
import type { RunHandle } from "../../src/lib/contracts.ts";
import { MemoryChunkStore } from "../support/memory-chunk-store.ts";

const NOW = 1_700_000_000_000;
const MIN = 60_000;

function hot(overrides: Partial<ChunkRecord> = {}): {
  chunk: Partial<ChunkRecord>;
} {
  return {
    chunk: {
      id: "chunk-1",
      status: "TRANSCRIBING",
      attempts: 1,
      startedAt: NOW - 16 * MIN,
      ...overrides,
    },
  };
}

function recorder(): {
  ids: string[];
  attempts: number[];
  emit: (chunkId: string, attempts: number) => Promise<void>;
} {
  const ids: string[] = [];
  const attempts: number[] = [];
  return {
    ids,
    attempts,
    emit: async (chunkId: string, next: number) => {
      ids.push(chunkId);
      attempts.push(next);
    },
  };
}

function cancelRecorder(): {
  ids: string[];
  gateway: { cancelRun: (runId: string) => Promise<void> };
} {
  const ids: string[] = [];
  return {
    ids,
    gateway: {
      cancelRun: async (runId: string) => {
        ids.push(runId);
      },
    },
  };
}

function lookupGateway(value: RunHandle | null | Error): {
  cancelled: string[];
  gateway: {
    cancelRun: (runId: string) => Promise<void>;
    getRunByChunk: (chunkId: string) => Promise<RunHandle | null>;
  };
} {
  const cancelled: string[] = [];
  return {
    cancelled,
    gateway: {
      cancelRun: async (runId: string) => {
        cancelled.push(runId);
      },
      getRunByChunk: async () => {
        if (value instanceof Error) throw value;
        return value;
      },
    },
  };
}

function reconcile(
  store: MemoryChunkStore,
  options: {
    now?: () => number;
    emit?: (chunkId: string, attempts: number) => Promise<void>;
    gateway?: {
      cancelRun: (runId: string) => Promise<void>;
      getRunByChunk?: (chunkId: string) => Promise<RunHandle | null>;
    };
    limit?: number;
  } = {},
): Promise<ReconcileReport> {
  return runReconcile({
    store,
    now: options.now ?? (() => NOW),
    emit: options.emit ?? (async () => {}),
    ...(options.gateway === undefined ? {} : { gateway: options.gateway }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  });
}

/* --------------------------------------------------------------- adoption */

test("a stale chunk with a live run is adopted, not cancelled or requeued", async () => {
  const store = new MemoryChunkStore([{ ...hot(), runId: "run-live" }]);
  const emitted = recorder();
  const { gateway, cancelled } = lookupGateway({
    runId: "run-live",
    state: "running",
    progress: 0.4,
    stage: "transcribing",
  });

  const report = await reconcile(store, { emit: emitted.emit, gateway });

  assert.equal(report.requeued.length, 0);
  assert.deepEqual(report.adopted, [
    { chunkId: "chunk-1", runId: "run-live", state: "running" },
  ]);
  assert.deepEqual(cancelled, []);
  // Re-enqueued for polling, with no state change on the row.
  assert.deepEqual(emitted.ids, ["chunk-1"]);
  assert.deepEqual(emitted.attempts, [2]);

  const chunk = store.get("chunk-1")!;
  assert.equal(chunk.chunk.status, "TRANSCRIBING");
  assert.equal(chunk.chunk.startedAt, NOW - 16 * MIN);
  assert.equal(chunk.runId, "run-live");
});

test("a stale chunk whose run is dead is cancelled then requeued", async () => {
  const store = new MemoryChunkStore([{ ...hot(), runId: "run-dead" }]);
  const emitted = recorder();
  const { gateway, cancelled } = lookupGateway(null);

  const report = await reconcile(store, { emit: emitted.emit, gateway });

  assert.deepEqual(cancelled, ["run-dead"]);
  assert.equal(report.adopted.length, 0);
  assert.equal(report.requeued.length, 1);
  assert.equal(store.get("chunk-1")!.runId, null);
});

test("a completed run is adopted for polling, never cancelled", async () => {
  const store = new MemoryChunkStore([{ ...hot(), runId: "run-done" }]);
  const emitted = recorder();
  const { gateway, cancelled } = lookupGateway({
    runId: "run-done",
    state: "done",
    progress: 1,
  });

  const report = await reconcile(store, { emit: emitted.emit, gateway });

  assert.equal(report.adopted.length, 1);
  assert.deepEqual(cancelled, []);
  assert.equal(report.requeued.length, 0);
});

test("a lookup failure requeues without cancelling unproven work", async () => {
  const store = new MemoryChunkStore([{ ...hot(), runId: "run-maybe" }]);
  const emitted = recorder();
  const { gateway, cancelled } = lookupGateway(new Error("worker offline"));

  const report = await reconcile(store, { emit: emitted.emit, gateway });

  assert.equal(report.lookupFailures.length, 1);
  assert.match(report.lookupFailures[0]?.error ?? "", /worker offline/);
  assert.deepEqual(cancelled, []);
  // The chunk is made claimable again; the workflow does its own lookup before
  // dispatching, so a late result from the old run still cannot be written.
  assert.equal(report.requeued.length, 1);
});

/* --------------------------------------------------------------- requeue */

test("a stuck chunk is requeued exactly once and its old run is cancelled", async () => {
  const store = new MemoryChunkStore([
    {
      chunk: {
        id: "chunk-1",
        status: "TRANSCRIBING",
        attempts: 1,
        startedAt: NOW - 16 * MIN,
      },
      runId: "run-old",
    },
  ]);

  const emitted = recorder();
  const cancels = cancelRecorder();

  const report = await reconcile(store, {
    emit: emitted.emit,
    gateway: cancels.gateway,
  });

  assert.deepEqual(report.requeued, [{ chunkId: "chunk-1", attempts: 1 }]);
  assert.deepEqual(emitted.ids, ["chunk-1"]);
  // The event carries the attempt the next claim will produce.
  assert.deepEqual(emitted.attempts, [2]);
  assert.deepEqual(cancels.ids, ["run-old"]);
  assert.deepEqual(report.lostRaces, []);

  const chunk = store.get("chunk-1")!;
  assert.equal(chunk.chunk.status, "PENDING");
  assert.equal(chunk.chunk.attempts, 1, "requeue does not consume an attempt");
  assert.equal(chunk.chunk.startedAt, NOW, "the retry is timestamped for re-detection");
  assert.equal(chunk.runId, null);
  assert.match(chunk.lastError ?? "", /requeued after 16 min/);
});

test("a fresh in-flight chunk is left alone", async () => {
  const store = new MemoryChunkStore([
    hot({ status: "ANALYSING", attempts: 1, startedAt: NOW - MIN }),
  ]);
  const emitted = recorder();

  const report = await reconcile(store, { emit: emitted.emit });

  assert.equal(report.requeued.length, 0);
  assert.equal(report.active, 1);
  assert.deepEqual(emitted.ids, []);
  assert.equal(store.get("chunk-1")!.chunk.status, "ANALYSING");
});

test("a pending chunk that never started belongs to the scheduler, not to reconcile", async () => {
  const store = new MemoryChunkStore([
    hot({ status: "PENDING", attempts: 0, startedAt: null }),
  ]);
  const emitted = recorder();

  const report = await reconcile(store, { emit: emitted.emit });

  assert.equal(report.requeued.length, 0);
  assert.equal(report.active, 0);
  assert.deepEqual(emitted.ids, []);
});

test("completed and skipped chunks are never even scanned", async () => {
  const store = new MemoryChunkStore([
    hot({ id: "done", status: "COMPLETED" }),
    hot({ id: "skipped", status: "SKIPPED" }),
  ]);
  const emitted = recorder();
  const cancels = cancelRecorder();

  const report = await reconcile(store, {
    emit: emitted.emit,
    gateway: cancels.gateway,
  });

  assert.equal(report.scanned, 0);
  assert.deepEqual(report.requeued, []);
  assert.deepEqual(emitted.ids, []);
  assert.deepEqual(cancels.ids, []);
});

test("a chunk past its max attempts is reported, never discarded", async () => {
  const store = new MemoryChunkStore([
    hot({ status: "TRANSCRIBING", attempts: DEFAULT_MAX_ATTEMPTS }),
  ]);
  const emitted = recorder();

  const first = await reconcile(store, { emit: emitted.emit });
  const second = await reconcile(store, { emit: emitted.emit });

  assert.deepEqual(first.exhausted, ["chunk-1"]);
  assert.deepEqual(first.exhaustedUpdates, ["chunk-1"]);
  // The row is marked once; a later tick reports the same state without a write.
  assert.deepEqual(second.exhausted, ["chunk-1"]);
  assert.deepEqual(second.exhaustedUpdates, []);
  assert.equal(store.ops("markExhausted").length, 1);

  const chunk = store.get("chunk-1")!;
  assert.equal(chunk.chunk.status, "FAILED");
  assert.equal(chunk.chunk.attempts, DEFAULT_MAX_ATTEMPTS);
  assert.equal(chunk.lastError, EXHAUSTED_LAST_ERROR);
  assert.deepEqual(emitted.ids, []);
});

test("packets of work are bounded by the limit", async () => {
  const store = new MemoryChunkStore([
    hot({ id: "a" }),
    hot({ id: "b" }),
    hot({ id: "c" }),
  ]);

  const report = await reconcile(store, { limit: 2 });

  assert.equal(report.scanned, 2);
  assert.equal(report.requeued.length, 2);
});

/* -------------------------------------------------------------- backoff */

test("a failed chunk inside its backoff is waiting, not requeued", async () => {
  const store = new MemoryChunkStore([
    hot({ status: "FAILED", attempts: 1, startedAt: NOW - 29_999 }),
  ]);
  const emitted = recorder();

  const report = await reconcile(store, { emit: emitted.emit });

  assert.equal(report.requeued.length, 0);
  assert.equal(report.waiting, 1);
  assert.deepEqual(emitted.ids, []);
  assert.equal(store.get("chunk-1")!.chunk.status, "FAILED");
});

test("the backoff schedule is 30 s, 120 s, 480 s", async () => {
  const cases: Array<{ attempts: number; readyAt: number }> = [
    { attempts: 1, readyAt: 30_000 },
    { attempts: 2, readyAt: 120_000 },
    { attempts: 3, readyAt: 480_000 },
  ];

  for (const { attempts, readyAt } of cases) {
    const early = new MemoryChunkStore([
      hot({ status: "FAILED", attempts, startedAt: NOW - readyAt + 1 }),
    ]);
    const earlyReport = await reconcile(early);
    assert.equal(earlyReport.waiting, 1, `attempt ${attempts} waited early`);

    const due = new MemoryChunkStore([
      hot({ status: "FAILED", attempts, startedAt: NOW - readyAt }),
    ]);
    const dueReport = await reconcile(due);
    assert.equal(dueReport.requeued.length, 1, `attempt ${attempts} was due`);
  }
});

test("the stale window is fifteen minutes, exclusive", async () => {
  const boundary = new MemoryChunkStore([
    hot({ startedAt: NOW - DEFAULT_STALE_MS }),
  ]);
  const boundaryReport = await reconcile(boundary);
  assert.equal(boundaryReport.active, 1);
  assert.equal(boundaryReport.requeued.length, 0);

  const past = new MemoryChunkStore([
    hot({ startedAt: NOW - DEFAULT_STALE_MS - 1 }),
  ]);
  const pastReport = await reconcile(past);
  assert.equal(pastReport.requeued.length, 1);
});

/* ---------------------------------------------------------- concurrency */

test("two simultaneous ticks produce exactly one requeue and one event", async () => {
  const store = new MemoryChunkStore([hot()]);
  const emitted = recorder();

  let release: () => void = () => {};
  store.listGate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const first = reconcile(store, { emit: emitted.emit });
  const second = reconcile(store, { emit: emitted.emit });

  // Both ticks have read the same stale snapshot before either can write.
  release();
  const [a, b] = await Promise.all([first, second]);

  assert.equal(a.requeued.length + b.requeued.length, 1);
  assert.equal(a.lostRaces.length + b.lostRaces.length, 1);
  assert.equal(store.ops("requeue").length, 1);
  assert.deepEqual(emitted.ids, ["chunk-1"]);
});

test("a chunk claimed between listing and requeueing is a lost race, not an event", async () => {
  const store = new MemoryChunkStore([hot()]);
  const emitted = recorder();
  store.requeue = async () => false;

  const report = await reconcile(store, { emit: emitted.emit });

  assert.deepEqual(report.requeued, []);
  assert.deepEqual(report.lostRaces, ["chunk-1"]);
  assert.deepEqual(emitted.ids, []);
});

test("a second tick immediately after a requeue does nothing", async () => {
  const store = new MemoryChunkStore([hot()]);
  const emitted = recorder();

  const first = await reconcile(store, { emit: emitted.emit });
  const second = await reconcile(store, { emit: emitted.emit });

  assert.equal(first.requeued.length, 1);
  assert.equal(second.requeued.length, 0);
  assert.deepEqual(emitted.ids, ["chunk-1"]);
});

/* -------------------------------------------------------- failure paths */

test("a lost event is self-healing: the next stale tick requeues again", async () => {
  let clock = NOW;
  const store = new MemoryChunkStore([hot()]);
  const emitted = recorder();

  const first = await reconcile(store, {
    now: () => clock,
    emit: async () => {
      throw new Error("inngest is unreachable");
    },
  });

  assert.equal(first.requeued.length, 1);
  assert.equal(first.emitFailures.length, 1);
  assert.equal(store.get("chunk-1")!.chunk.status, "PENDING");

  clock = NOW + DEFAULT_STALE_MS + 1;
  const second = await reconcile(store, { now: () => clock, emit: emitted.emit });

  assert.equal(second.requeued.length, 1);
  assert.deepEqual(emitted.ids, ["chunk-1"]);
});

test("a failed cancel still requeues, and says so", async () => {
  const store = new MemoryChunkStore([{ ...hot(), runId: "run-old" }]);
  const emitted = recorder();

  const report = await reconcile(store, {
    emit: emitted.emit,
    gateway: {
      cancelRun: async () => {
        throw new Error("worker offline");
      },
    },
  });

  assert.equal(report.requeued.length, 1);
  assert.equal(report.cancelFailures.length, 1);
  assert.match(report.cancelFailures[0]?.error ?? "", /worker offline/);
  assert.deepEqual(emitted.ids, ["chunk-1"]);
});

test("reconciliation works without a gateway", async () => {
  const store = new MemoryChunkStore([hot()]);
  const emitted = recorder();

  const report = await reconcile(store, { emit: emitted.emit });

  assert.equal(report.requeued.length, 1);
  assert.equal(report.cancelFailures.length, 0);
  assert.deepEqual(emitted.ids, ["chunk-1"]);
});

test("completed work is never reprocessed", async () => {
  const store = new MemoryChunkStore([
    {
      chunk: { id: "done", status: "COMPLETED", attempts: 1 },
      runId: "run-finished",
    },
  ]);
  const emitted = recorder();
  const cancels = cancelRecorder();

  const report = await reconcile(store, {
    emit: emitted.emit,
    gateway: cancels.gateway,
  });

  assert.deepEqual(report.requeued, []);
  assert.deepEqual(report.exhausted, []);
  assert.deepEqual(emitted.ids, []);
  assert.deepEqual(cancels.ids, []);
  assert.equal(store.get("done")!.chunk.status, "COMPLETED");
});
